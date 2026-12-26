/**
 * Deterministic offline document structure and verified locator layer.
 *
 * This module is pure and zero-model:
 *
 *  - {@link extractStructuredDocument} turns text, Markdown, HTML or a
 *    PDF-layout JSON object into reading-order blocks, hierarchical heading
 *    paths, structured tables with per-cell coordinates and attributed
 *    figures/charts with labels and captions. Multi-column PDF-layout pages
 *    are ordered spatially by x/y so left-column prose is read before the
 *    right column while full-width headings still bracket both columns.
 *  - {@link buildStructuredLocator} emits composite `table_cell` and
 *    `figure_bbox` locators. A table cell locator preserves BOTH its `page`
 *    and the exact cell tuple `(tableIndex, row, col, header, value, bbox)`,
 *    so page metadata never shadows the cell coordinate.
 *  - {@link verifyStructuredLocator} independently re-extracts or reads the
 *    source document and checks the actual cell text value (not merely its
 *    numeric bounds), header path, page, coordinates and bbox, plus figure
 *    caption/labels/bbox. A tampered value or geometry fails closed with
 *    stable reason codes.
 *  - {@link scoreStructuredDocumentFields} is a fielded BM25 scorer over
 *    `title`, `filename`, `headingPath`, `tableHeader`, `tableCell`,
 *    `figureCaption` and `body`.
 *  - {@link VisualPageEmbedder} is a lazy, strictly optional interface for
 *    future opt-in visual page tiers; extraction never invokes it and reads
 *    zero environment variables.
 */

import { decodeHtmlEntities } from "./html.ts";

// ---------------------------------------------------------------------------
// Public data contracts
// ---------------------------------------------------------------------------

export const STRUCTURED_DOCUMENT_SCHEMA = "cortex/structured-document@1" as const;

export type StructuredInputFormat = "text" | "markdown" | "html" | "pdf-layout";

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Accepted bbox encodings: `{ x, y, width, height }`, `{ x0, y0, x1, y1 }`,
 * corner objects, or a four-tuple `[x0, y0, x1, y1]`.
 */
export type BBoxInput =
  | BBox
  | readonly [number, number, number, number]
  | { x0: number; y0: number; x1: number; y1: number }
  | { left: number; top: number; right: number; bottom: number }
  | { l: number; t: number; r: number; b: number };

export type StructuredBlockKind =
  | "heading"
  | "paragraph"
  | "list"
  | "code"
  | "table"
  | "figure"
  | "caption"
  | "header"
  | "footer";

export interface StructuredBlock {
  /** Zero-based reading order. */
  order: number;
  kind: StructuredBlockKind;
  text: string;
  /** 1-based page number; non-paginated inputs use page 1. */
  page: number;
  bbox?: BBox;
  /** Heading hierarchy from the document root, e.g. `["Policy", "Approvals"]`. */
  headingPath: string[];
  /** 1-6 for heading blocks; absent otherwise. */
  level?: number;
  tableIndex?: number;
  figureIndex?: number;
  /** 1-based column on a spatially ordered layout page, when inferred. */
  column?: number;
  /** Figure index when this caption block belongs to a figure. */
  captionFor?: number;
}

export interface StructuredTableCell {
  page: number;
  /** Zero-based index into `tables`. */
  tableIndex: number;
  /** 1-based physical row (header row(s) first, then body rows). */
  row: number;
  /** 1-based column. */
  col: number;
  /** Column header hierarchy for this cell, e.g. `["Revenue", "2027"]`. */
  headerPath: string[];
  /** Exact cell value as extracted from the source. */
  rawValue: string;
  bbox: BBox;
  /** Document heading path enclosing the table. */
  headingPath: string[];
  isHeader: boolean;
}

export interface StructuredTable {
  /** Zero-based index into the document's tables. */
  tableIndex: number;
  page: number;
  /** Most specific header row (same width as `rows`). */
  headers: string[];
  /** All header rows when the source has multi-level headers. */
  headerRows: string[][];
  /** Body rows only; each row is aligned to `headers`. */
  rows: string[][];
  /** Header and body cells with exact coordinates, values and bboxes. */
  cells: StructuredTableCell[];
  rowCount: number;
  colCount: number;
  bbox: BBox;
  headingPath: string[];
  caption?: string;
}

export type StructuredFigureKind = "figure" | "chart" | "diagram" | "image";

export interface StructuredFigure {
  /** Zero-based index into the document's figures. */
  figureIndex: number;
  page: number;
  caption: string;
  labels: string[];
  bbox: BBox;
  headingPath: string[];
  kind: StructuredFigureKind;
  source?: string;
}

export interface StructuredDocumentPage {
  page: number;
  width?: number;
  height?: number;
  columnCount: number;
}

export interface StructuredDocumentStats {
  blockCount: number;
  tableCount: number;
  tableCellCount: number;
  figureCount: number;
  headingCount: number;
  pageCount: number;
}

export interface StructuredDocument {
  schema: typeof STRUCTURED_DOCUMENT_SCHEMA;
  title: string;
  filename: string;
  format: StructuredInputFormat;
  sourceUri?: string;
  pages: StructuredDocumentPage[];
  /** Deterministic reading-order blocks. */
  blocks: StructuredBlock[];
  tables: StructuredTable[];
  figures: StructuredFigure[];
  stats: StructuredDocumentStats;
}

// Flexible PDF-layout JSON inputs. Unknown extra fields are ignored
// deterministically; known aliases are normalised below.

export interface PdfLayoutCellInput {
  row?: number;
  col?: number;
  column?: number;
  rowIndex?: number;
  colIndex?: number;
  text?: string;
  value?: string;
  rawValue?: string;
  bbox?: unknown;
  header?: boolean;
  isHeader?: boolean;
  headerPath?: string[];
}

export interface PdfLayoutBlockInput {
  type?: string;
  blockType?: string;
  kind?: string;
  role?: string;
  text?: string;
  value?: string;
  content?: string;
  level?: number | string;
  headingLevel?: number;
  fontSize?: number;
  bold?: boolean;
  bbox?: unknown;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  page?: number;
  column?: number;
  col?: number;
  span?: boolean;
  fullWidth?: boolean;
  headers?: string[];
  headerRows?: string[][];
  rows?: string[][];
  cells?: PdfLayoutCellInput[];
  caption?: string;
  labels?: string[] | string;
  alt?: string;
  src?: string;
  source?: string;
  headingPath?: string[];
}

export interface PdfLayoutTableInput {
  page?: number;
  pageNumber?: number;
  headers?: string[];
  headerRows?: string[][];
  rows?: string[][];
  cells?: PdfLayoutCellInput[];
  bbox?: unknown;
  caption?: string;
  headingPath?: string[];
  headerRowCount?: number;
}

export interface PdfLayoutFigureInput {
  page?: number;
  pageNumber?: number;
  type?: string;
  kind?: string;
  caption?: string;
  labels?: string[] | string;
  alt?: string;
  src?: string;
  source?: string;
  bbox?: unknown;
  headingPath?: string[];
}

export interface PdfLayoutPageInput {
  page?: number;
  pageNumber?: number;
  number?: number;
  width?: number;
  height?: number;
  size?: { width?: number; height?: number };
  mediaBox?: number[];
  blocks?: unknown[];
  items?: unknown[];
  elements?: unknown[];
  spans?: unknown[];
  lines?: unknown[];
  words?: unknown[];
  tables?: PdfLayoutTableInput[];
  figures?: PdfLayoutFigureInput[];
}

export interface StructuredDocumentInputObject {
  format?: StructuredInputFormat | "auto";
  title?: string;
  filename?: string;
  sourceUri?: string;
  metadata?: Record<string, unknown>;
  content?: string;
  text?: string;
  markdown?: string;
  html?: string;
  pages?: PdfLayoutPageInput[];
  blocks?: PdfLayoutBlockInput[];
  tables?: PdfLayoutTableInput[];
  figures?: PdfLayoutFigureInput[];
}

export type StructuredDocumentInput = string | StructuredDocumentInputObject;

export interface StructuredExtractionOptions {
  /**
   * Optional future visual tier. Extraction never calls it; callers resolve
   * visual embeddings lazily and per page when they explicitly opt in.
   */
  visualEmbedder?: VisualPageEmbedder;
}

// Strictly optional, lazy visual/media interface for future tiers.

export interface VisualPageInput {
  /** 1-based page number. */
  page: number;
  width?: number;
  height?: number;
  text?: string;
  imageBytes?: Uint8Array;
  imageUri?: string;
  mimeType?: string;
  bbox?: BBox;
}

export interface VisualPageEmbedding {
  page: number;
  vector: readonly number[];
  caption?: string;
  modelId?: string;
  derivedCaption?: boolean;
}

export interface VisualPageEmbedder {
  readonly id: string;
  readonly dimensions?: number;
  /** Cheap capability probe; callers invoke only when opting into the tier. */
  isAvailable?(): boolean | Promise<boolean>;
  embedPage(
    input: VisualPageInput,
    options?: { signal?: AbortSignal },
  ): Promise<VisualPageEmbedding>;
}

// ---------------------------------------------------------------------------
// Verified locator contracts
// ---------------------------------------------------------------------------

export interface TableCellStructuredLocator {
  kind: "table_cell";
  /** Composite page coordinate; kept alongside the exact cell tuple. */
  page: number;
  tableIndex: number;
  row: number;
  col: number;
  header: string;
  headerPath: string[];
  /** Exact actual cell text value. */
  value: string;
  bbox: BBox;
  headingPath: string[];
}

export interface FigureBboxStructuredLocator {
  kind: "figure_bbox";
  page: number;
  figureIndex: number;
  caption: string;
  labels: string[];
  bbox: BBox;
  headingPath: string[];
}

export type StructuredLocator = TableCellStructuredLocator | FigureBboxStructuredLocator;

export type StructuredLocatorTarget =
  | { kind: "table_cell"; tableIndex: number; row: number; col: number }
  | { kind: "figure_bbox"; figureIndex: number };

export interface StructuredLocatorVerification {
  verified: boolean;
  /**
   * Stable machine-readable reason codes: `page_unverified`, `page_mismatch`,
   * `table_index_unverified`, `row_unverified`, `col_unverified`,
   * `cell_coordinate_mismatch`, `header_mismatch`, `header_path_mismatch`,
   * `value_mismatch`, `bbox_unverified`, `bbox_mismatch`,
   * `figure_index_unverified`, `caption_mismatch`, `labels_mismatch`,
   * `heading_mismatch`, `unknown_kind`.
   */
  reasons: string[];
}

// ---------------------------------------------------------------------------
// Fielded structural BM25 contracts
// ---------------------------------------------------------------------------

export const STRUCTURED_DOCUMENT_FIELDS = [
  "title",
  "filename",
  "headingPath",
  "tableHeader",
  "tableCell",
  "figureCaption",
  "body",
] as const;

export type StructuredDocumentField = (typeof STRUCTURED_DOCUMENT_FIELDS)[number];

export const DEFAULT_STRUCTURED_FIELD_WEIGHTS: Readonly<
  Record<StructuredDocumentField, number>
> = Object.freeze({
  title: 3.0,
  filename: 2.0,
  headingPath: 1.8,
  tableHeader: 2.2,
  tableCell: 1.5,
  figureCaption: 1.8,
  body: 1.0,
});

export const DEFAULT_STRUCTURED_FIELD_AVERAGE_LENGTHS: Readonly<
  Record<StructuredDocumentField, number>
> = Object.freeze({
  title: 8,
  filename: 3,
  headingPath: 10,
  tableHeader: 12,
  tableCell: 24,
  figureCaption: 12,
  body: 80,
});

export interface StructuredFieldBm25Options {
  k1?: number;
  b?: number;
  fieldWeights?: Partial<Record<StructuredDocumentField, number>>;
  averageFieldLengths?: Partial<Record<StructuredDocumentField, number>>;
}

export interface StructuredFieldScore {
  field: StructuredDocumentField;
  weight: number;
  length: number;
  score: number;
  matchedTerms: string[];
}

export interface StructuredFieldBm25Result {
  score: number;
  queryTerms: string[];
  matchedTerms: string[];
  fields: Record<StructuredDocumentField, StructuredFieldScore>;
}

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return parsed >= 1 ? parsed : undefined;
  }
  return undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = collapseWhitespace(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordField(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return record[key];
  }
  return undefined;
}

function recordString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const text = readString(record[key]);
    if (text !== undefined) return text;
  }
  return undefined;
}

function recordNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = readFiniteNumber(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function readStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const entry of value) {
      const text = cellValueToString(entry);
      if (text.length > 0) out.push(text);
    }
    return out;
  }
  if (typeof value === "string") {
    const text = collapseWhitespace(value);
    return text.length > 0 ? [text] : [];
  }
  return [];
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = collapseWhitespace(value);
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function parseFigureLabels(value: unknown): string[] {
  if (Array.isArray(value)) return dedupeStrings(readStringList(value));
  if (typeof value !== "string") return [];
  const text = collapseWhitespace(value);
  if (text.length === 0) return [];
  let pieces = text.split(/\s*[;|]\s*/u).filter((part) => part.length > 0);
  if (pieces.length === 1 && text.includes(",")) {
    const commaPieces = text.split(/\s*,\s*/u).filter((part) => part.length > 0);
    if (
      commaPieces.length > 1 &&
      commaPieces.every((part) => part.split(/\s+/u).length <= 4)
    ) {
      pieces = commaPieces;
    }
  }
  return dedupeStrings(pieces);
}

function cellValueToString(value: unknown): string {
  if (typeof value === "string") return collapseWhitespace(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (isRecord(value)) {
    const nested = recordString(value, ["text", "value", "rawValue", "content"]);
    if (nested !== undefined) return nested;
  }
  return "";
}

function emptyBBox(): BBox {
  return { x: 0, y: 0, width: 0, height: 0 };
}

function normalizeBBox(value: unknown): BBox | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    if (value.length !== 4) return undefined;
    const x0 = readFiniteNumber(value[0]);
    const y0 = readFiniteNumber(value[1]);
    const x1 = readFiniteNumber(value[2]);
    const y1 = readFiniteNumber(value[3]);
    if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined) {
      return undefined;
    }
    const left = Math.min(x0, x1);
    const top = Math.min(y0, y1);
    return { x: left, y: top, width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
  }
  if (!isRecord(value)) return undefined;
  const x = readFiniteNumber(value.x);
  const y = readFiniteNumber(value.y);
  const width = readFiniteNumber(value.width ?? value.w);
  const height = readFiniteNumber(value.height ?? value.h);
  if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
    const left = Math.min(x, x + width);
    const top = Math.min(y, y + height);
    return { x: left, y: top, width: Math.abs(width), height: Math.abs(height) };
  }
  const x0 = readFiniteNumber(value.x0);
  const y0 = readFiniteNumber(value.y0);
  const x1 = readFiniteNumber(value.x1);
  const y1 = readFiniteNumber(value.y1);
  if (x0 !== undefined && y0 !== undefined && x1 !== undefined && y1 !== undefined) {
    return {
      x: Math.min(x0, x1),
      y: Math.min(y0, y1),
      width: Math.abs(x1 - x0),
      height: Math.abs(y1 - y0),
    };
  }
  const left = readFiniteNumber(value.left ?? value.l);
  const top = readFiniteNumber(value.top ?? value.t);
  const right = readFiniteNumber(value.right ?? value.r);
  const bottom = readFiniteNumber(value.bottom ?? value.b);
  if (left !== undefined && top !== undefined && right !== undefined && bottom !== undefined) {
    return {
      x: Math.min(left, right),
      y: Math.min(top, bottom),
      width: Math.abs(right - left),
      height: Math.abs(bottom - top),
    };
  }
  return undefined;
}

function readBBoxFromRecord(record: Record<string, unknown>): BBox | undefined {
  const explicit = normalizeBBox(record.bbox);
  if (explicit !== undefined) return explicit;
  const direct = normalizeBBox(record);
  if (direct !== undefined) return direct;
  return undefined;
}

function isValidBBox(bbox: BBox): boolean {
  return (
    Number.isFinite(bbox.x) &&
    Number.isFinite(bbox.y) &&
    Number.isFinite(bbox.width) &&
    Number.isFinite(bbox.height) &&
    bbox.width > 0 &&
    bbox.height > 0
  );
}

function cloneBBox(bbox: BBox): BBox {
  return { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height };
}

function bboxRight(bbox: BBox): number {
  return bbox.x + bbox.width;
}

function bboxBottom(bbox: BBox): number {
  return bbox.y + bbox.height;
}

function bboxesEqual(left: BBox, right: BBox): boolean {
  const epsilon = 1e-6;
  return (
    Math.abs(left.x - right.x) <= epsilon &&
    Math.abs(left.y - right.y) <= epsilon &&
    Math.abs(left.width - right.width) <= epsilon &&
    Math.abs(left.height - right.height) <= epsilon
  );
}

function unionBBoxes(boxes: readonly BBox[]): BBox | undefined {
  const valid = boxes.filter(isValidBBox);
  if (valid.length === 0) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of valid) {
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, bboxRight(box));
    maxY = Math.max(maxY, bboxBottom(box));
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return undefined;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function rectDistance(left: BBox, right: BBox): number {
  const dx = Math.max(0, left.x - bboxRight(right), right.x - bboxRight(left));
  const dy = Math.max(0, left.y - bboxBottom(right), right.y - bboxBottom(left));
  return Math.hypot(dx, dy);
}

function bboxContains(outer: BBox, inner: BBox): boolean {
  return (
    inner.x >= outer.x - 1e-6 &&
    inner.y >= outer.y - 1e-6 &&
    bboxRight(inner) <= bboxRight(outer) + 1e-6 &&
    bboxBottom(inner) <= bboxBottom(outer) + 1e-6
  );
}

function syntheticTableCellBBox(tableBBox: BBox, rowIndex: number, colIndex: number, rowCount: number, colCount: number): BBox {
  const safeRows = Math.max(1, rowCount);
  const safeCols = Math.max(1, colCount);
  const cellWidth = tableBBox.width / safeCols;
  const cellHeight = tableBBox.height / safeRows;
  return {
    x: tableBBox.x + colIndex * cellWidth,
    y: tableBBox.y + rowIndex * cellHeight,
    width: cellWidth,
    height: cellHeight,
  };
}

function syntheticTableBBox(tableIndex: number, rowCount: number, colCount: number): BBox {
  return {
    x: 0,
    y: tableIndex * 240,
    width: Math.max(1, colCount) * 120,
    height: Math.max(1, rowCount) * 24,
  };
}

function syntheticFigureBBox(figureIndex: number): BBox {
  return { x: 0, y: figureIndex * 200, width: 480, height: 160 };
}

// ---------------------------------------------------------------------------
// Minimal Unicode tokenizer shared by BM25 and tests
// ---------------------------------------------------------------------------

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

/** Deterministic, model-free tokenizer: NFKC, case-fold, strip diacritics. */
export function tokenizeStructuredFieldText(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const normalized = text.normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");
  const matches = normalized.match(TOKEN_PATTERN);
  return matches === null ? [] : matches.map((token) => token.normalize("NFC"));
}

// ---------------------------------------------------------------------------
// Structured fielded BM25
// ---------------------------------------------------------------------------

function collectStructuredFields(document: StructuredDocument): Record<StructuredDocumentField, string> {
  const headingTexts: string[] = [];
  const seenHeadings = new Set<string>();
  for (const block of document.blocks) {
    if (block.kind === "heading" && block.text.length > 0) {
      const key = collapseWhitespace(block.text).toLowerCase();
      if (!seenHeadings.has(key)) {
        seenHeadings.add(key);
        headingTexts.push(block.text);
      }
    }
  }
  for (const entry of [...document.tables, ...document.figures]) {
    for (const segment of entry.headingPath) {
      const key = collapseWhitespace(segment).toLowerCase();
      if (key.length > 0 && !seenHeadings.has(key)) {
        seenHeadings.add(key);
        headingTexts.push(segment);
      }
    }
  }

  const tableHeaders: string[] = [];
  const tableCells: string[] = [];
  for (const table of document.tables) {
    if (table.headerRows.length > 0) {
      for (const row of table.headerRows) tableHeaders.push(row.join(" | "));
    } else if (table.headers.length > 0) {
      tableHeaders.push(table.headers.join(" | "));
    }
    for (const cell of table.cells) {
      if (cell.isHeader) continue;
      if (cell.rawValue.length > 0) tableCells.push(cell.rawValue);
    }
  }

  const figureCaptions: string[] = [];
  for (const figure of document.figures) {
    if (figure.caption.length > 0) figureCaptions.push(figure.caption);
    for (const label of figure.labels) {
      if (label.length > 0) figureCaptions.push(label);
    }
  }

  const bodyTexts: string[] = [];
  for (const block of document.blocks) {
    if (
      block.kind === "paragraph" ||
      block.kind === "list" ||
      block.kind === "code" ||
      block.kind === "header" ||
      block.kind === "footer"
    ) {
      if (block.text.length > 0) bodyTexts.push(block.text);
    }
  }

  return {
    title: document.title,
    filename: document.filename,
    headingPath: headingTexts.join("\n"),
    tableHeader: tableHeaders.join("\n"),
    tableCell: tableCells.join("\n"),
    figureCaption: figureCaptions.join("\n"),
    body: bodyTexts.join("\n"),
  };
}

function positiveOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function boundedOption(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/**
 * Score one structured document (or raw input, extracted deterministically)
 * against a query using weighted field BM25 with zero external models.
 *
 * Each of the seven fields is length-normalised independently and weighted by
 * its structural role; IDF is computed over the field-frequency profile of the
 * document so matches in rarer structural fields gain additional signal.
 */
export function scoreStructuredDocumentFields(
  document: StructuredDocument | StructuredDocumentInput,
  query: string,
  options: StructuredFieldBm25Options = {},
): StructuredFieldBm25Result {
  const doc = isStructuredDocument(document) ? document : extractStructuredDocument(document);
  const fieldTexts = collectStructuredFields(doc);

  const queryTokens = tokenizeStructuredFieldText(query);
  const queryCounts = new Map<string, number>();
  const queryTerms: string[] = [];
  for (const token of queryTokens) {
    if (!queryCounts.has(token)) queryTerms.push(token);
    queryCounts.set(token, (queryCounts.get(token) ?? 0) + 1);
  }

  const k1 = positiveOption(options.k1, 1.2);
  const b = boundedOption(options.b, 0.75);

  const weights = {} as Record<StructuredDocumentField, number>;
  const averageLengths = {} as Record<StructuredDocumentField, number>;
  for (const field of STRUCTURED_DOCUMENT_FIELDS) {
    const weightCandidate = options.fieldWeights?.[field];
    weights[field] =
      weightCandidate !== undefined && Number.isFinite(weightCandidate) && weightCandidate >= 0
        ? weightCandidate
        : DEFAULT_STRUCTURED_FIELD_WEIGHTS[field];
    const lengthCandidate = options.averageFieldLengths?.[field];
    averageLengths[field] = positiveOption(
      lengthCandidate,
      DEFAULT_STRUCTURED_FIELD_AVERAGE_LENGTHS[field],
    );
  }

  const tokenLists = {} as Record<StructuredDocumentField, string[]>;
  const termFrequencies = {} as Record<StructuredDocumentField, Map<string, number>>;
  const fieldLengths = {} as Record<StructuredDocumentField, number>;
  for (const field of STRUCTURED_DOCUMENT_FIELDS) {
    const tokens = tokenizeStructuredFieldText(fieldTexts[field]);
    tokenLists[field] = tokens;
    fieldLengths[field] = tokens.length;
    const frequencies = new Map<string, number>();
    for (const token of tokens) {
      frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    termFrequencies[field] = frequencies;
  }

  const fieldFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const field of STRUCTURED_DOCUMENT_FIELDS) {
      if ((termFrequencies[field].get(term) ?? 0) > 0) df += 1;
    }
    fieldFrequency.set(term, df);
  }

  const fields = {} as Record<StructuredDocumentField, StructuredFieldScore>;
  const matchedUnion: string[] = [];
  const fieldCount = STRUCTURED_DOCUMENT_FIELDS.length;
  let totalScore = 0;

  for (const field of STRUCTURED_DOCUMENT_FIELDS) {
    const frequencies = termFrequencies[field];
    const length = fieldLengths[field];
    const norm = 1 - b + (b * length) / Math.max(1, averageLengths[field]);
    const matchedTerms: string[] = [];
    let score = 0;
    for (const term of queryTerms) {
      const tf = frequencies.get(term) ?? 0;
      if (tf <= 0) continue;
      matchedTerms.push(term);
      const df = fieldFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (fieldCount - df + 0.5) / (df + 0.5));
      const queryWeight = queryCounts.get(term) ?? 1;
      const saturated = (tf * (k1 + 1)) / (tf + k1 * norm);
      score += queryWeight * idf * weights[field] * saturated;
    }
    const rounded = Number.isFinite(score) ? score : 0;
    fields[field] = {
      field,
      weight: weights[field],
      length,
      score: rounded,
      matchedTerms,
    };
    totalScore += rounded;
    for (const term of matchedTerms) {
      if (!matchedUnion.includes(term)) matchedUnion.push(term);
    }
  }

  const orderedMatched = queryTerms.filter((term) => matchedUnion.includes(term));
  return {
    score: totalScore,
    queryTerms,
    matchedTerms: orderedMatched,
    fields,
  };
}

// ---------------------------------------------------------------------------
// Internal raw parsing model
// ---------------------------------------------------------------------------

type InternalBlockKind =
  | "heading"
  | "paragraph"
  | "list"
  | "code"
  | "table"
  | "figure"
  | "caption"
  | "header"
  | "footer"
  | "label";

interface RawTableCellData {
  row: number;
  col: number;
  text: string;
  bbox?: BBox;
  isHeader?: boolean;
  header?: string;
  headerPath?: string[];
}

interface RawTableData {
  headers?: string[];
  headerRows?: string[][];
  rows?: string[][];
  cells?: RawTableCellData[];
  bbox?: BBox;
  caption?: string;
  headingPath?: string[];
  headerRowCount?: number;
}

interface RawFigureData {
  caption: string;
  labels: string[];
  bbox?: BBox;
  kind: StructuredFigureKind;
  source?: string;
  headingPath?: string[];
}

interface RawBlock {
  kind: InternalBlockKind;
  text: string;
  page: number;
  bbox?: BBox;
  headingLevel?: number;
  column?: number;
  span?: boolean;
  headingPathHint?: string[];
  table?: RawTableData;
  figure?: RawFigureData;
  inputIndex: number;
  tableIndex?: number;
  figureIndex?: number;
  captionFor?: number;
  labelFor?: number;
  absorbed?: boolean;
}

interface RawPageBundle {
  page: number;
  width?: number;
  height?: number;
  columnCount?: number;
  declared: boolean;
  blocks: RawBlock[];
}

interface ParsedRawSource {
  format: StructuredInputFormat;
  title?: string;
  filename?: string;
  sourceUri?: string;
  pages: RawPageBundle[];
}

interface IndexCounter {
  next: number;
}

function createCounter(): IndexCounter {
  return { next: 0 };
}

function nextInputIndex(counter: IndexCounter): number {
  const value = counter.next;
  counter.next += 1;
  return value;
}

function makeRawPage(page: number, declared = false): RawPageBundle {
  return { page, declared, blocks: [], columnCount: 1 };
}

// ---------------------------------------------------------------------------
// Text cleaning helpers shared by markdown / HTML / layout parsers
// ---------------------------------------------------------------------------

function dedupeLabels(values: readonly string[]): string[] {
  return dedupeStrings(values);
}

function cleanMarkdownInline(text: string): string {
  let value = text;
  value = value.replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1");
  value = value.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1");
  value = value.replace(/`([^`]*)`/gu, "$1");
  value = value.replace(/\*\*([^*]+)\*\*/gu, "$1");
  value = value.replace(/__([^_]+)__/gu, "$1");
  value = value.replace(/(^|\s)\*([^*\s][^*]*)\*/gu, "$1$2");
  value = value.replace(/(^|\s)_([^_\s][^_]*)_/gu, "$1$2");
  value = value.replace(/~~([^~]+)~~/gu, "$1");
  value = value.replace(/\\([\\`*_{}\[\]()#+\-.!|])/gu, "$1");
  return collapseWhitespace(value);
}

const PAGE_MARKER_RE = /^page\s+(\d+)(?:\s+of\s+\d+)?$/i;
const FIGURE_CAPTION_RE =
  /^(?:figure|fig\.?|chart|diagram|exhibit|plate|illustration|graph|map|abb\.?|abbildung)\s+(?:\d+[a-z]?|[ivxlcdm]+)(?:\s*[.:\-–—)]|\s|$)/i;
const FIGURE_CAPTION_COLON_RE =
  /^(?:figure|fig\.?|chart|diagram|exhibit|plate|illustration)\s*:/i;
const TABLE_CAPTION_RE = /^(?:table|tab\.?|exhibit)\s+(?:\d+[a-z]?|[ivxlcdm]+)(?:\s*[.:\-–—)]|\s|$)/i;

function isFigureCaptionText(text: string): boolean {
  const cleaned = cleanMarkdownInline(text);
  if (cleaned.length === 0) return false;
  return FIGURE_CAPTION_RE.test(cleaned) || FIGURE_CAPTION_COLON_RE.test(cleaned);
}

function isTableCaptionText(text: string): boolean {
  const cleaned = cleanMarkdownInline(text);
  return cleaned.length > 0 && TABLE_CAPTION_RE.test(cleaned);
}

function parseHeadingLevelFromUnknown(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 6) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    const hMatch = /^h([1-6])$/.exec(trimmed);
    if (hMatch !== null) return Number.parseInt(hMatch[1] as string, 10);
    if (/^[1-6]$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return undefined;
}

function parseColumnCoordinate(value: unknown): number | undefined {
  const numeric = readPositiveInt(value);
  if (numeric !== undefined) return numeric;
  if (typeof value === "string") {
    const letters = value.trim().toUpperCase();
    if (/^[A-Z]{1,3}$/.test(letters)) {
      let col = 0;
      for (const ch of letters) col = col * 26 + (ch.charCodeAt(0) - 64);
      return col >= 1 ? col : undefined;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// PDF-layout JSON parsing
// ---------------------------------------------------------------------------

function readHeaderArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((entry) => cellValueToString(entry));
  if (typeof value === "string") {
    const text = collapseWhitespace(value);
    if (text.length === 0) return [];
    return text.includes(",") ? text.split(",").map((part) => collapseWhitespace(part)) : [text];
  }
  return [];
}

function readMatrix(value: unknown): string[][] {
  if (!Array.isArray(value)) return [];
  const rows: string[][] = [];
  for (const entry of value) {
    if (Array.isArray(entry)) {
      rows.push(entry.map((cell) => cellValueToString(cell)));
    } else if (isRecord(entry)) {
      const cells = recordField(entry, ["cells", "values", "row"]);
      if (Array.isArray(cells)) rows.push(cells.map((cell) => cellValueToString(cell)));
    }
  }
  return rows;
}

function readLayoutCells(value: unknown): RawTableCellData[] {
  if (!Array.isArray(value)) return [];
  const cells: RawTableCellData[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isRecord(entry)) continue;
    let row = readPositiveInt(recordField(entry, ["row", "r"]));
    if (row === undefined) {
      const rowIndex = readNonNegativeInt(recordField(entry, ["rowIndex", "row_index"]));
      if (rowIndex !== undefined) row = rowIndex + 1;
    }
    let col =
      parseColumnCoordinate(recordField(entry, ["col", "column", "c"])) ??
      parseColumnCoordinate(recordField(entry, ["colIndex", "columnIndex"]));
    if (col === undefined) {
      const colIndex = readNonNegativeInt(recordField(entry, ["colIndex", "columnIndex"]));
      if (colIndex !== undefined) col = colIndex + 1;
    }
    const text = recordString(entry, ["rawValue", "text", "value", "content"]) ?? "";
    const headerFlag = recordField(entry, ["isHeader", "header", "is_header"]);
    const headerPathRaw = recordField(entry, ["headerPath", "header_path"]);
    const headerText = recordString(entry, ["header"]);
    cells.push({
      row: row ?? 1,
      col: col ?? index + 1,
      text,
      bbox: readBBoxFromRecord(entry),
      ...(typeof headerFlag === "boolean" ? { isHeader: headerFlag } : {}),
      ...(headerText !== undefined ? { header: headerText } : {}),
      ...(headerPathRaw !== undefined ? { headerPath: readStringList(headerPathRaw) } : {}),
    });
  }
  return cells;
}

function readLayoutTable(el: Record<string, unknown>): RawTableData {
  const headersRaw = recordField(el, ["headers", "header", "columns"]);
  const headers = readHeaderArray(
    Array.isArray(headersRaw)
      ? headersRaw.map((entry) =>
          isRecord(entry) ? (recordString(entry, ["header", "label", "name", "text"]) ?? "") : entry,
        )
      : headersRaw,
  );
  const headerRows = readMatrix(recordField(el, ["headerRows", "header_rows"]));
  const rows = readMatrix(recordField(el, ["rows", "data", "body"]));
  const cells = readLayoutCells(recordField(el, ["cells"]));
  const caption = recordString(el, ["caption", "tableCaption", "table_caption", "title"]);
  const headerRowCount = readNonNegativeInt(
    recordField(el, ["headerRowCount", "header_row_count", "headerRowsCount"]),
  );
  const headingPath = readStringList(recordField(el, ["headingPath", "heading_path"]));
  return {
    ...(headers.length > 0 ? { headers } : {}),
    ...(headerRows.length > 0 ? { headerRows } : {}),
    ...(rows.length > 0 ? { rows } : {}),
    ...(cells.length > 0 ? { cells } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(headerRowCount !== undefined ? { headerRowCount } : {}),
    ...(headingPath.length > 0 ? { headingPath } : {}),
    ...(readBBoxFromRecord(el) !== undefined ? { bbox: readBBoxFromRecord(el) } : {}),
  };
}

function normalizeFigureKind(rawType: string): StructuredFigureKind {
  const lower = rawType.toLowerCase();
  if (/(?:chart|graph|plot)/u.test(lower)) return "chart";
  if (/(?:diagram|flow|schema)/u.test(lower)) return "diagram";
  if (/(?:image|picture|photo|img|scan)/u.test(lower)) return "image";
  return "figure";
}

function readLayoutFigure(el: Record<string, unknown>, rawType: string): RawFigureData {
  const explicitCaption = recordString(el, [
    "caption",
    "figCaption",
    "figureCaption",
    "figure_caption",
  ]);
  const labels = dedupeLabels([
    ...parseFigureLabels(recordField(el, ["labels", "dataLabels", "data_labels", "chartLabels"])),
    ...parseFigureLabels(recordField(el, ["label"])),
    ...parseFigureLabels(recordField(el, ["alt", "altText", "ariaLabel"])),
  ]);
  const kindField = recordField(el, ["figureKind", "kind"]);
  const kind = normalizeFigureKind(
    `${rawType} ${typeof kindField === "string" ? kindField : ""}`,
  );
  const source = recordString(el, ["src", "source", "image", "imageUri", "url"]);
  const headingPath = readStringList(recordField(el, ["headingPath", "heading_path"]));
  const bbox = readBBoxFromRecord(el);
  const textFallback = recordString(el, ["text", "title", "description"]);
  const caption =
    explicitCaption ??
    (textFallback !== undefined && !labels.includes(textFallback) ? textFallback : "");
  return {
    caption,
    labels,
    kind,
    ...(source !== undefined ? { source } : {}),
    ...(headingPath.length > 0 ? { headingPath } : {}),
    ...(bbox !== undefined ? { bbox } : {}),
  };
}

function layoutElementToRawBlock(
  element: unknown,
  page: number,
  counter: IndexCounter,
): RawBlock | undefined {
  if (typeof element === "string") {
    const text = collapseWhitespace(element);
    if (text.length === 0) return undefined;
    return { kind: "paragraph", text, page, inputIndex: nextInputIndex(counter) };
  }
  if (typeof element === "number") {
    return {
      kind: "paragraph",
      text: String(element),
      page,
      inputIndex: nextInputIndex(counter),
    };
  }
  if (!isRecord(element)) return undefined;

  const rawType = (
    recordString(element, ["type", "blockType", "block_type", "kind", "role", "subtype"]) ?? ""
  ).toLowerCase();
  const recordKeys = ["headers", "headerRows", "header_rows", "rows", "cells"];
  const hasTableFields = recordKeys.some((key) => recordField(element, [key]) !== undefined);
  const isFigureType = /(?:figure|chart|diagram|image|picture|photo|plot|graphic|illustration)/u.test(
    rawType,
  );
  const isCaptionType = /(?:caption|figcaption)/u.test(rawType) && !/table/u.test(rawType);
  const isLabelType = /(?:label|legend|axis|tick)/u.test(rawType);
  const dataField = recordField(element, ["data"]);
  const dataLooksTabular =
    !isFigureType &&
    !isCaptionType &&
    !isLabelType &&
    Array.isArray(dataField) &&
    dataField.every((entry) => Array.isArray(entry));
  const isTableType =
    /(?:^|[^a-z])(?:table|grid|sheet)(?:$|[^a-z])/u.test(rawType) ||
    hasTableFields ||
    dataLooksTabular;
  const isHeadingType =
    /^h[1-6]$/u.test(rawType) ||
    /(?:heading|title)/u.test(rawType) ||
    recordField(element, ["headingLevel", "heading_level"]) !== undefined;

  const headingField = recordField(element, ["level", "headingLevel", "heading_level", "hLevel"]);
  const textFields = ["text", "value", "content", "paragraph", "line", "raw"];
  const text = recordString(element, textFields) ?? recordString(element, ["title"]) ?? "";
  const bbox = readBBoxFromRecord(element);
  const columnSource = recordField(element, ["column", "col"]);
  let column: number | undefined;
  if (columnSource !== undefined) {
    const numeric = readFiniteNumber(columnSource);
    if (numeric !== undefined && numeric >= 1) column = Math.floor(numeric);
    else if (typeof columnSource === "string") {
      const lowerCol = columnSource.trim().toLowerCase();
      if (lowerCol === "left") column = 1;
      else if (lowerCol === "middle" || lowerCol === "center") column = 1;
      else if (lowerCol === "right") column = 2;
    }
  }
  if (column === undefined) {
    const columnIndex = readNonNegativeInt(
      recordField(element, ["columnIndex", "column_index", "colIndex"]),
    );
    if (columnIndex !== undefined) column = columnIndex + 1;
  }
  const span =
    element.span === true ||
    element.fullWidth === true ||
    element.full_width === true ||
    element.wide === true;
  const headingPathHint = readStringList(recordField(element, ["headingPath", "heading_path"]));

  if (isTableType) {
    const table = readLayoutTable(element);
    const tableText = table.caption ?? readString(recordString(element, ["title"])) ?? "";
    return {
      kind: "table",
      text: tableText,
      page,
      ...(bbox !== undefined ? { bbox } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(span ? { span: true } : {}),
      ...(headingPathHint.length > 0 ? { headingPathHint } : {}),
      table,
      inputIndex: nextInputIndex(counter),
    };
  }

  if (isFigureType) {
    const figure = readLayoutFigure(element, rawType);
    const blockText = figure.caption || figure.labels.join(", ") || text;
    return {
      kind: "figure",
      text: blockText,
      page,
      ...((bbox ?? figure.bbox) !== undefined ? { bbox: bbox ?? figure.bbox } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(span ? { span: true } : {}),
      ...(headingPathHint.length > 0 ? { headingPathHint } : {}),
      figure,
      inputIndex: nextInputIndex(counter),
    };
  }

  if (isCaptionType) {
    const captionText =
      recordString(element, ["text", "caption", "value", "content"]) ?? text;
    if (captionText.length === 0) return undefined;
    return {
      kind: "caption",
      text: captionText,
      page,
      ...(bbox !== undefined ? { bbox } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(headingPathHint.length > 0 ? { headingPathHint } : {}),
      inputIndex: nextInputIndex(counter),
    };
  }

  if (isLabelType) {
    const labelText = recordString(element, ["text", "label", "value", "content"]) ?? text;
    if (labelText.length === 0) return undefined;
    return {
      kind: "label",
      text: labelText,
      page,
      ...(bbox !== undefined ? { bbox } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(headingPathHint.length > 0 ? { headingPathHint } : {}),
      inputIndex: nextInputIndex(counter),
    };
  }

  let kind: InternalBlockKind = "paragraph";
  if (/(?:^|[^a-z])list(?:$|[^a-z])/u.test(rawType) || /bullet/u.test(rawType)) kind = "list";
  else if (/code|monospace/u.test(rawType)) kind = "code";
  else if (/page_header|^header$|running_header|^header\s/u.test(rawType)) kind = "header";
  else if (/page_footer|^footer$|running_footer|^footer\s/u.test(rawType)) kind = "footer";

  const mdHeadingMatch = /^(#{1,6})\s+(.+)$/u.exec(text);
  const fontSize =
    readFiniteNumber(recordField(element, ["fontSize", "font_size", "size"])) ??
    readFiniteNumber(
      isRecord(element.font) ? recordField(element.font, ["size", "fontSize"]) : undefined,
    );
  const bold =
    element.bold === true ||
    (readFiniteNumber(recordField(element, ["fontWeight", "weight"])) ?? 0) >= 600 ||
    (isRecord(element.font) &&
      (element.font.bold === true ||
        (readFiniteNumber(recordField(element.font, ["weight", "fontWeight"])) ?? 0) >= 600));

  let headingLevel: number | undefined;
  if (isHeadingType) {
    headingLevel =
      parseHeadingLevelFromUnknown(headingField) ??
      (rawType === "title" ? 1 : rawType.includes("subtitle") ? 2 : undefined);
    if (headingLevel === undefined) {
      headingLevel = fontSize !== undefined && fontSize >= 22 ? 1 : fontSize !== undefined && fontSize >= 16 ? 2 : 2;
    }
  } else if (mdHeadingMatch !== null) {
    headingLevel = (mdHeadingMatch[1] as string).length;
  } else if (
    recordField(element, ["heading", "isHeading", "is_heading"]) === true ||
    (headingField !== undefined && /heading|title/u.test(rawType))
  ) {
    headingLevel = parseHeadingLevelFromUnknown(headingField) ?? 2;
  } else if (
    rawType.length === 0 &&
    text.length > 0 &&
    text.length <= 90 &&
    fontSize !== undefined &&
    (fontSize >= 18 || (bold && fontSize >= 14))
  ) {
    headingLevel = fontSize >= 24 ? 1 : fontSize >= 18 ? 2 : 3;
  }

  if (headingLevel !== undefined) {
    const headingText = mdHeadingMatch !== null ? cleanMarkdownInline(mdHeadingMatch[2] as string) : cleanMarkdownInline(text);
    if (headingText.length === 0) return undefined;
    return {
      kind: "heading",
      text: headingText,
      page,
      headingLevel: Math.min(6, Math.max(1, headingLevel)),
      ...(bbox !== undefined ? { bbox } : {}),
      ...(column !== undefined ? { column } : {}),
      ...(span ? { span: true } : {}),
      ...(headingPathHint.length > 0 ? { headingPathHint } : {}),
      inputIndex: nextInputIndex(counter),
    };
  }

  if (text.length === 0) return undefined;
  return {
    kind,
    text: collapseWhitespace(text),
    page,
    ...(bbox !== undefined ? { bbox } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(span ? { span: true } : {}),
    ...(headingPathHint.length > 0 ? { headingPathHint } : {}),
    inputIndex: nextInputIndex(counter),
  };
}

interface PageSizeInfo {
  width?: number;
  height?: number;
}

function readPageSize(record: Record<string, unknown>): PageSizeInfo {
  let width = readFiniteNumber(recordField(record, ["width", "pageWidth", "page_width"]));
  let height = readFiniteNumber(recordField(record, ["height", "pageHeight", "page_height"]));
  if ((width === undefined || height === undefined) && isRecord(record.size)) {
    width ??= readFiniteNumber(recordField(record.size, ["width", "w"]));
    height ??= readFiniteNumber(recordField(record.size, ["height", "h"]));
  }
  const mediaBox = recordField(record, ["mediaBox", "media_box", "mediabox"]);
  if ((width === undefined || height === undefined) && Array.isArray(mediaBox) && mediaBox.length === 4) {
    const x0 = readFiniteNumber(mediaBox[0]);
    const y0 = readFiniteNumber(mediaBox[1]);
    const x1 = readFiniteNumber(mediaBox[2]);
    const y1 = readFiniteNumber(mediaBox[3]);
    if (x0 !== undefined && y0 !== undefined && x1 !== undefined && y1 !== undefined) {
      width ??= Math.abs(x1 - x0);
      height ??= Math.abs(y1 - y0);
    }
  }
  return {
    ...(width !== undefined && width > 0 ? { width } : {}),
    ...(height !== undefined && height > 0 ? { height } : {}),
  };
}

function wordsToLineBlocks(
  words: unknown[],
  pageNumber: number,
  counter: IndexCounter,
): RawBlock[] {
  interface WordEntry {
    text: string;
    bbox: BBox;
  }
  const entries: WordEntry[] = [];
  for (const word of words) {
    if (typeof word === "string") {
      const text = collapseWhitespace(word);
      if (text.length > 0) {
        entries.push({ text, bbox: { x: entries.length, y: 0, width: 1, height: 1 } });
      }
      continue;
    }
    if (!isRecord(word)) continue;
    const text = recordString(word, ["text", "value", "word"]) ?? "";
    if (text.length === 0) continue;
    const bbox = readBBoxFromRecord(word);
    if (bbox === undefined || !isValidBBox(bbox)) continue;
    entries.push({ text: collapseWhitespace(text), bbox });
  }
  if (entries.length === 0) return [];
  entries.sort(
    (left, right) =>
      left.bbox.y - right.bbox.y ||
      left.bbox.x - right.bbox.x ||
      (left.text < right.text ? -1 : left.text > right.text ? 1 : 0),
  );
  const lines: WordEntry[][] = [];
  for (const entry of entries) {
    const current = lines[lines.length - 1];
    if (current === undefined) {
      lines.push([entry]);
      continue;
    }
    const reference = current[0] as WordEntry;
    const tolerance = Math.max(2, Math.min(reference.bbox.height, entry.bbox.height) * 0.5);
    if (Math.abs(entry.bbox.y - reference.bbox.y) <= tolerance) current.push(entry);
    else lines.push([entry]);
  }
  const blocks: RawBlock[] = [];
  for (const line of lines) {
    line.sort((left, right) => left.bbox.x - right.bbox.x || left.bbox.y - right.bbox.y);
    // Split one visual baseline into runs when a wide horizontal gutter
    // separates columns; each run keeps its own bbox for column detection.
    const runs: WordEntry[][] = [];
    for (const entry of line) {
      const currentRun = runs[runs.length - 1];
      if (currentRun === undefined) {
        runs.push([entry]);
        continue;
      }
      const previous = currentRun[currentRun.length - 1] as WordEntry;
      const gap = entry.bbox.x - bboxRight(previous.bbox);
      const gutter = Math.max(previous.bbox.height, entry.bbox.height) * 2.5;
      if (gap > gutter) runs.push([entry]);
      else currentRun.push(entry);
    }
    for (const run of runs) {
      const text = collapseWhitespace(run.map((entry) => entry.text).join(" "));
      if (text.length === 0) continue;
      const union = unionBBoxes(run.map((entry) => entry.bbox));
      blocks.push({
        kind: "paragraph",
        text,
        page: pageNumber,
        ...(union !== undefined ? { bbox: union } : {}),
        inputIndex: nextInputIndex(counter),
      });
    }
  }
  return blocks;
}

function pageLinesToBlocks(
  lines: unknown[],
  pageNumber: number,
  counter: IndexCounter,
): RawBlock[] {
  const blocks: RawBlock[] = [];
  for (const line of lines) {
    if (isRecord(line) && Array.isArray(line.words) && recordField(line, ["text", "value"]) === undefined) {
      blocks.push(...wordsToLineBlocks(line.words, pageNumber, counter));
      continue;
    }
    const block = layoutElementToRawBlock(line, pageNumber, counter);
    if (block !== undefined) blocks.push(block);
  }
  return blocks;
}

function orderLayoutBlocks(
  blocks: readonly RawBlock[],
  pageWidth: number,
): { ordered: RawBlock[]; columnCount: number } {
  if (blocks.length <= 1) {
    return {
      ordered: blocks.map((block) => ({ ...block })),
      columnCount: 1,
    };
  }
  const maxBBoxBottom = blocks.reduce((max, block) => {
    const bottom = block.bbox !== undefined ? bboxBottom(block.bbox) : -Infinity;
    return Math.max(max, bottom);
  }, 0);
  const fallbackWidth = pageWidth > 0 ? pageWidth : 600;
  const prepared: RawBlock[] = blocks.map((block, index) => {
    if (block.bbox !== undefined && isValidBBox(block.bbox)) return { ...block };
    const fallbackY =
      Number.isFinite(maxBBoxBottom) && maxBBoxBottom > 0
        ? maxBBoxBottom + 100 + index * 60
        : index * 60;
    return {
      ...block,
      bbox: { x: 0, y: fallbackY, width: fallbackWidth, height: 40 },
      span: true,
    };
  });

  const effectiveWidth =
    pageWidth > 0
      ? pageWidth
      : prepared.reduce((max, block) => {
          const box = block.bbox as BBox;
          return Math.max(max, bboxRight(box));
        }, 0) || fallbackWidth;

  const narrow: RawBlock[] = [];
  const spanning: RawBlock[] = [];
  for (const block of prepared) {
    const box = block.bbox as BBox;
    const explicitSpan =
      block.span === true ||
      (block.column === undefined && box.width >= effectiveWidth * 0.55);
    if (explicitSpan) spanning.push(block);
    else narrow.push(block);
  }

  const bands: Array<{ x0: number; x1: number }> = [];
  const narrowWithoutExplicit = narrow
    .filter((block) => block.column === undefined)
    .sort((left, right) => {
      const a = left.bbox as BBox;
      const b = right.bbox as BBox;
      return a.x - b.x || a.y - b.y || left.inputIndex - right.inputIndex;
    });
  const bandByInputIndex = new Map<number, number>();
  for (const block of narrowWithoutExplicit) {
    const box = block.bbox as BBox;
    const x0 = box.x;
    const x1 = bboxRight(box);
    let matchedBand = -1;
    for (let index = 0; index < bands.length; index += 1) {
      const band = bands[index] as { x0: number; x1: number };
      const overlap = Math.min(x1, band.x1) - Math.max(x0, band.x0);
      if (overlap > 0 || (x0 >= band.x0 - 4 && x0 <= band.x1 + 4)) {
        matchedBand = index;
        break;
      }
    }
    if (matchedBand === -1) {
      matchedBand = bands.length;
      bands.push({ x0, x1 });
    } else {
      const band = bands[matchedBand] as { x0: number; x1: number };
      band.x0 = Math.min(band.x0, x0);
      band.x1 = Math.max(band.x1, x1);
    }
    bandByInputIndex.set(block.inputIndex, matchedBand);
  }
  const orderedBands = bands
    .map((band, index) => ({ ...band, index }))
    .sort((left, right) => left.x0 - right.x0 || left.x1 - right.x1 || left.index - right.index);
  const bandRank = new Map<number, number>();
  for (let index = 0; index < orderedBands.length; index += 1) {
    bandRank.set((orderedBands[index] as { index: number }).index, index + 1);
  }
  const columnByInputIndex = new Map<number, number>();
  let maxColumn = 1;
  for (const block of narrow) {
    let column = block.column;
    if (column === undefined) {
      const bandIndex = bandByInputIndex.get(block.inputIndex);
      column = bandIndex !== undefined ? (bandRank.get(bandIndex) ?? 1) : 1;
    }
    column = Math.max(1, Math.floor(column));
    columnByInputIndex.set(block.inputIndex, column);
    maxColumn = Math.max(maxColumn, column);
  }

  const sortedSpans = spanning.sort((left, right) => {
    const a = left.bbox as BBox;
    const b = right.bbox as BBox;
    return a.y - b.y || a.x - b.x || left.inputIndex - right.inputIndex;
  });
  const zones: RawBlock[][] = Array.from({ length: sortedSpans.length + 1 }, () => []);
  for (const block of narrow) {
    const box = block.bbox as BBox;
    let zone = 0;
    for (const span of sortedSpans) {
      const spanBox = span.bbox as BBox;
      if (spanBox.y <= box.y) zone += 1;
    }
    zones[Math.min(zone, sortedSpans.length)]?.push(block);
  }
  const ordered: RawBlock[] = [];
  const emitZone = (zoneBlocks: RawBlock[] | undefined): void => {
    if (zoneBlocks === undefined || zoneBlocks.length === 0) return;
    const sorted = zoneBlocks.slice().sort((left, right) => {
      const a = left.bbox as BBox;
      const b = right.bbox as BBox;
      const leftColumn = columnByInputIndex.get(left.inputIndex) ?? 1;
      const rightColumn = columnByInputIndex.get(right.inputIndex) ?? 1;
      return (
        leftColumn - rightColumn ||
        a.y - b.y ||
        a.x - b.x ||
        left.inputIndex - right.inputIndex
      );
    });
    for (const block of sorted) {
      ordered.push({
        ...block,
        column: columnByInputIndex.get(block.inputIndex) ?? block.column,
      });
    }
  };
  for (let zone = 0; zone <= sortedSpans.length; zone += 1) {
    emitZone(zones[zone]);
    if (zone < sortedSpans.length) {
      const spanBlock = sortedSpans[zone] as RawBlock;
      ordered.push({ ...spanBlock });
    }
  }
  return { ordered, columnCount: Math.max(1, maxColumn) };
}

function parseLayoutSource(obj: Record<string, unknown>): ParsedRawSource {
  const counter = createCounter();
  const pages = new Map<
    number,
    {
      page: number;
      width?: number;
      height?: number;
      columnCount: number;
      declared: boolean;
      blocks: RawBlock[];
    }
  >();
  const ensurePage = (
    pageNumber: number,
    info?: { width?: number; height?: number; declared?: boolean },
  ) => {
    let entry = pages.get(pageNumber);
    if (entry === undefined) {
      entry = {
        page: pageNumber,
        columnCount: 1,
        declared: info?.declared === true,
        blocks: [],
      };
      pages.set(pageNumber, entry);
    }
    if (info?.declared === true) entry.declared = true;
    if (info?.width !== undefined) entry.width = info.width;
    if (info?.height !== undefined) entry.height = info.height;
    return entry;
  };

  const title = recordString(obj, ["title", "name"]);
  const filename = recordString(obj, ["filename", "fileName", "name"]);
  const sourceUri = recordString(obj, ["sourceUri", "source_uri", "uri"]);

  const pageInputs = Array.isArray(obj.pages) ? obj.pages : [];
  for (let pageIndex = 0; pageIndex < pageInputs.length; pageIndex += 1) {
    const pageInput = pageInputs[pageIndex];
    if (!isRecord(pageInput)) continue;
    const pageNumber =
      readPositiveInt(recordField(pageInput, ["page", "pageNumber", "page_number", "number"])) ??
      pageIndex + 1;
    const size = readPageSize(pageInput);
    const entry = ensurePage(pageNumber, { ...size, declared: true });
    const nestedBlocks = recordField(pageInput, ["blocks", "items", "elements", "spans"]);
    if (Array.isArray(nestedBlocks) && nestedBlocks.length > 0) {
      for (const element of nestedBlocks) {
        const block = layoutElementToRawBlock(element, pageNumber, counter);
        if (block !== undefined) entry.blocks.push(block);
      }
    } else {
      const lines = recordField(pageInput, ["lines", "rows"]);
      if (Array.isArray(lines) && lines.length > 0) {
        entry.blocks.push(...pageLinesToBlocks(lines, pageNumber, counter));
      }
      const words = recordField(pageInput, ["words", "tokens"]);
      if (Array.isArray(words) && words.length > 0) {
        entry.blocks.push(...wordsToLineBlocks(words, pageNumber, counter));
      }
    }
    const pageTables = recordField(pageInput, ["tables"]);
    if (Array.isArray(pageTables)) {
      for (const tableInput of pageTables) {
        if (!isRecord(tableInput)) continue;
        const block = layoutElementToRawBlock(
          { ...tableInput, type: "table", page: pageNumber },
          pageNumber,
          counter,
        );
        if (block !== undefined) entry.blocks.push(block);
      }
    }
    const pageFigures = recordField(pageInput, ["figures", "charts"]);
    if (Array.isArray(pageFigures)) {
      for (const figureInput of pageFigures) {
        if (!isRecord(figureInput)) continue;
        const block = layoutElementToRawBlock(
          { ...figureInput, type: figureInput.type ?? "figure", page: pageNumber },
          pageNumber,
          counter,
        );
        if (block !== undefined) entry.blocks.push(block);
      }
    }
  }

  const flatBlocks = Array.isArray(obj.blocks) ? obj.blocks : [];
  for (const blockInput of flatBlocks) {
    const record = isRecord(blockInput) ? blockInput : undefined;
    const pageNumber =
      record !== undefined
        ? (readPositiveInt(recordField(record, ["page", "pageNumber", "page_number"])) ?? 1)
        : 1;
    const entry = ensurePage(pageNumber);
    const block = layoutElementToRawBlock(blockInput, pageNumber, counter);
    if (block !== undefined) entry.blocks.push(block);
  }

  const topTables = Array.isArray(obj.tables) ? obj.tables : [];
  for (const tableInput of topTables) {
    if (!isRecord(tableInput)) continue;
    const pageNumber =
      readPositiveInt(recordField(tableInput, ["page", "pageNumber", "page_number"])) ?? 1;
    const entry = ensurePage(pageNumber);
    const block = layoutElementToRawBlock(
      { ...tableInput, type: "table", page: pageNumber },
      pageNumber,
      counter,
    );
    if (block !== undefined) entry.blocks.push(block);
  }
  const topFigures = Array.isArray(obj.figures) ? obj.figures : [];
  for (const figureInput of topFigures) {
    if (!isRecord(figureInput)) continue;
    const pageNumber =
      readPositiveInt(recordField(figureInput, ["page", "pageNumber", "page_number"])) ?? 1;
    const entry = ensurePage(pageNumber);
    const block = layoutElementToRawBlock(
      { ...figureInput, type: figureInput.type ?? "figure", page: pageNumber },
      pageNumber,
      counter,
    );
    if (block !== undefined) entry.blocks.push(block);
  }

  const bundles: RawPageBundle[] = [];
  const sortedPages = [...pages.values()].sort((left, right) => left.page - right.page);
  for (const pageEntry of sortedPages) {
    let width = pageEntry.width;
    let height = pageEntry.height;
    const boxes = pageEntry.blocks
      .map((block) => block.bbox)
      .filter((box): box is BBox => box !== undefined && isValidBBox(box));
    if (width === undefined && boxes.length > 0) {
      width = boxes.reduce((max, box) => Math.max(max, bboxRight(box)), 0);
    }
    if (height === undefined && boxes.length > 0) {
      height = boxes.reduce((max, box) => Math.max(max, bboxBottom(box)), 0);
    }
    const { ordered, columnCount } = orderLayoutBlocks(pageEntry.blocks, width ?? 0);
    bundles.push({
      page: pageEntry.page,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      columnCount,
      declared: pageEntry.declared,
      blocks: ordered,
    });
  }
  return {
    format: "pdf-layout",
    ...(title !== undefined ? { title } : {}),
    ...(filename !== undefined ? { filename } : {}),
    ...(sourceUri !== undefined ? { sourceUri } : {}),
    pages: bundles,
  };
}

// ---------------------------------------------------------------------------
// Markdown / structured text parsing
// ---------------------------------------------------------------------------

function splitMarkdownTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index] as string;
    if (ch === "\\" && trimmed[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(collapseWhitespace(current));
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(collapseWhitespace(current));
  return cells;
}

function isMarkdownTableSeparator(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitMarkdownTableRow(line);
  if (cells.length === 0) return false;
  let sawCell = false;
  for (const cell of cells) {
    const trimmed = cell.trim();
    if (trimmed.length === 0) continue;
    if (!/^:?-{3,}:?$/u.test(trimmed)) return false;
    sawCell = true;
  }
  return sawCell;
}

interface MarkdownImage {
  alt: string;
  src: string;
  title?: string;
}

function extractMarkdownImages(line: string): MarkdownImage[] {
  const images: MarkdownImage[] = [];
  const pattern = /!\[((?:\\.|[^\]])*)\]\(\s*([^)\s]+)(?:\s+["']([^"']*)["'])?\s*\)/gu;
  for (const match of line.matchAll(pattern)) {
    images.push({
      alt: match[1] ?? "",
      src: match[2] ?? "",
      ...(match[3] !== undefined ? { title: match[3] } : {}),
    });
  }
  return images;
}

function stripMarkdownImages(line: string): string {
  const pattern = /!\[((?:\\.|[^\]])*)\]\(\s*([^)\s]+)(?:\s+["']([^"']*)["'])?\s*\)/gu;
  return line.replace(pattern, "");
}

function markdownImageOnly(line: string): MarkdownImage[] | undefined {
  const images = extractMarkdownImages(line);
  if (images.length === 0) return undefined;
  if (collapseWhitespace(stripMarkdownImages(line)).length > 0) return undefined;
  return images;
}

function parseMarkdownSource(
  content: string,
  format: "markdown" | "text",
  counter: IndexCounter,
): ParsedRawSource {
  const pages = new Map<number, RawPageBundle>();
  let currentPage = 1;
  const ensurePage = (page: number, declared = false): RawPageBundle => {
    let bundle = pages.get(page);
    if (bundle === undefined) {
      bundle = makeRawPage(page, declared);
      pages.set(page, bundle);
    } else if (declared) bundle.declared = true;
    return bundle;
  };
  ensurePage(1, false);

  const pushBlock = (block: RawBlock): void => {
    block.page = currentPage;
    ensurePage(currentPage).blocks.push(block);
  };

  const normalized = content.replace(/\r\n?/gu, "\n");
  const segments = normalized.split("\f");
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const segment = segments[segmentIndex] as string;
    if (segmentIndex > 0) {
      currentPage = segmentIndex + 1;
      ensurePage(currentPage, false);
    }
    const lines = segment.split("\n");
    let index = 0;
    while (index < lines.length) {
      const line = lines[index] as string;
      const trimmed = line.trim();

      if (trimmed.length === 0) {
        index += 1;
        continue;
      }

      const pageComment = /^<!--\s*page\s+(\d+)\s*-->$/i.exec(trimmed);
      if (pageComment !== null) {
        const pageNumber = readPositiveInt(pageComment[1]);
        if (pageNumber !== undefined) {
          currentPage = pageNumber;
          ensurePage(currentPage, true);
        }
        index += 1;
        continue;
      }

      const fence = /^\s*(```+|~~~+)(.*)$/u.exec(line);
      if (fence !== null) {
        const marker = fence[1] as string;
        const markerChar = marker[0] as string;
        const markerLength = marker.length;
        const codeLines: string[] = [];
        let cursor = index + 1;
        while (cursor < lines.length) {
          const candidate = lines[cursor] as string;
          const closeMatch = /^\s*(```+|~~~+)\s*$/u.exec(candidate);
          if (
            closeMatch !== null &&
            (closeMatch[1] as string)[0] === markerChar &&
            (closeMatch[1] as string).length >= markerLength
          ) {
            cursor += 1;
            break;
          }
          codeLines.push(candidate);
          cursor += 1;
        }
        const codeText = codeLines.join("\n").replace(/\s+$/u, "");
        if (codeText.length > 0) {
          pushBlock({
            kind: "code",
            text: codeText,
            page: currentPage,
            inputIndex: nextInputIndex(counter),
          });
        }
        index = cursor;
        continue;
      }

      const atx = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
      if (atx !== null) {
        const level = (atx[1] as string).length;
        const headingText = cleanMarkdownInline(atx[2] as string);
        const pageMarker = PAGE_MARKER_RE.exec(headingText);
        if (pageMarker !== null) {
          const pageNumber = readPositiveInt(pageMarker[1]);
          if (pageNumber !== undefined) {
            currentPage = pageNumber;
            ensurePage(currentPage, true);
          }
        } else if (headingText.length > 0) {
          pushBlock({
            kind: "heading",
            text: headingText,
            page: currentPage,
            headingLevel: level,
            inputIndex: nextInputIndex(counter),
          });
        }
        index += 1;
        continue;
      }

      // Setext heading: a non-empty line followed by === or --- and not a
      // table separator row.
      if (
        index + 1 < lines.length &&
        line.includes("|") === false &&
        /^\s*(?:=+|-+)\s*$/u.test(lines[index + 1] as string)
      ) {
        const level = (lines[index + 1] as string).trim().startsWith("=") ? 1 : 2;
        const headingText = cleanMarkdownInline(trimmed);
        const pageMarker = PAGE_MARKER_RE.exec(headingText);
        if (pageMarker !== null) {
          const pageNumber = readPositiveInt(pageMarker[1]);
          if (pageNumber !== undefined) {
            currentPage = pageNumber;
            ensurePage(currentPage, true);
          }
        } else if (headingText.length > 0) {
          pushBlock({
            kind: "heading",
            text: headingText,
            page: currentPage,
            headingLevel: level,
            inputIndex: nextInputIndex(counter),
          });
        }
        index += 2;
        continue;
      }

      if (
        line.includes("|") &&
        index + 1 < lines.length &&
        isMarkdownTableSeparator(lines[index + 1] as string)
      ) {
        const headers = splitMarkdownTableRow(line);
        const rows: string[][] = [];
        let cursor = index + 2;
        while (cursor < lines.length) {
          const rowLine = lines[cursor] as string;
          if (rowLine.trim().length === 0 || !rowLine.includes("|")) break;
          if (/^\s{0,3}#{1,6}\s+/u.test(rowLine)) break;
          rows.push(splitMarkdownTableRow(rowLine));
          cursor += 1;
        }
        let caption: string | undefined;
        const bundle = ensurePage(currentPage);
        const previous = bundle.blocks[bundle.blocks.length - 1];
        if (previous !== undefined && previous.kind === "paragraph" && isTableCaptionText(previous.text)) {
          caption = cleanMarkdownInline(previous.text);
          bundle.blocks.pop();
        }
        const columnCount = Math.max(
          headers.length,
          ...rows.map((row) => row.length),
          1,
        );
        const paddedHeaders = headers.slice();
        while (paddedHeaders.length < columnCount) paddedHeaders.push("");
        pushBlock({
          kind: "table",
          text: caption ?? paddedHeaders.join(" | "),
          page: currentPage,
          table: {
            headers: paddedHeaders,
            rows,
            ...(caption !== undefined ? { caption } : {}),
          },
          inputIndex: nextInputIndex(counter),
        });
        index = cursor;
        continue;
      }

      const imageOnly = markdownImageOnly(line);
      if (imageOnly !== undefined) {
        let captionLine: string | undefined;
        let nextIndex = index + 1;
        let lookahead = index + 1;
        while (lookahead < lines.length && (lines[lookahead] as string).trim().length === 0) {
          lookahead += 1;
        }
        if (lookahead < lines.length && isFigureCaptionText(lines[lookahead] as string)) {
          captionLine = cleanMarkdownInline(lines[lookahead] as string);
          nextIndex = lookahead + 1;
        }
        for (let imageIndex = 0; imageIndex < imageOnly.length; imageIndex += 1) {
          const image = imageOnly[imageIndex] as MarkdownImage;
          const altText = cleanMarkdownInline(image.alt);
          const labels = dedupeLabels([
            ...parseFigureLabels(image.alt),
            ...parseFigureLabels(image.title),
          ]);
          const caption =
            imageIndex === 0 && captionLine !== undefined ? captionLine : altText;
          const figure: RawFigureData = {
            caption,
            labels,
            kind: "figure",
            ...(image.src.length > 0 ? { source: image.src } : {}),
          };
          pushBlock({
            kind: "figure",
            text: caption || labels.join(", ") || "Figure",
            page: currentPage,
            figure,
            inputIndex: nextInputIndex(counter),
          });
        }
        index = nextIndex;
        continue;
      }

      if (/^\s*(?:[-*+]|\d+[.)])\s+/u.test(line)) {
        const listLines: string[] = [];
        let cursor = index;
        while (cursor < lines.length) {
          const candidate = lines[cursor] as string;
          if (candidate.trim().length === 0) break;
          if (/^\s*(?:[-*+]|\d+[.)])\s+/u.test(candidate)) {
            listLines.push(candidate.trim());
          } else if (/^\s{2,}\S/u.test(candidate)) {
            listLines.push(candidate.trim());
          } else {
            break;
          }
          cursor += 1;
        }
        const listText = collapseWhitespace(listLines.join("\n"));
        if (listText.length > 0) {
          pushBlock({
            kind: "list",
            text: listText,
            page: currentPage,
            inputIndex: nextInputIndex(counter),
          });
        }
        index = cursor;
        continue;
      }

      if (/^\s*>\s?/u.test(line)) {
        const quoteLines: string[] = [];
        let cursor = index;
        while (cursor < lines.length && /^\s*>\s?/u.test(lines[cursor] as string)) {
          quoteLines.push((lines[cursor] as string).replace(/^\s*>\s?/u, ""));
          cursor += 1;
        }
        const quoteText = cleanMarkdownInline(quoteLines.join(" "));
        if (quoteText.length > 0) {
          pushBlock({
            kind: "paragraph",
            text: quoteText,
            page: currentPage,
            inputIndex: nextInputIndex(counter),
          });
        }
        index = cursor;
        continue;
      }

      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(line)) {
        index += 1;
        continue;
      }

      // Paragraph: collect lines until the next block construct.
      let cursor = index;
      const paragraphLines: string[] = [];
      while (cursor < lines.length) {
        const candidate = lines[cursor] as string;
        if (candidate.trim().length === 0) break;
        if (cursor > index) {
          if (/^\s{0,3}#{1,6}\s+/u.test(candidate)) break;
          if (/^\s*(```+|~~~+)/u.test(candidate)) break;
          if (/^\s*(?:[-*+]|\d+[.)])\s+/u.test(candidate)) break;
          if (/^\s*>\s?/u.test(candidate)) break;
          if (markdownImageOnly(candidate) !== undefined) break;
          if (
            candidate.includes("|") &&
            cursor + 1 < lines.length &&
            isMarkdownTableSeparator(lines[cursor + 1] as string)
          ) {
            break;
          }
          if (
            cursor + 1 < lines.length &&
            candidate.includes("|") === false &&
            /^\s*(?:=+|-+)\s*$/u.test(lines[cursor + 1] as string)
          ) {
            break;
          }
        }
        paragraphLines.push(candidate);
        cursor += 1;
      }
      const joined = paragraphLines.join(" ");
      const embeddedImages = extractMarkdownImages(joined);
      if (embeddedImages.length > 0) {
        for (const image of embeddedImages) {
          const altText = cleanMarkdownInline(image.alt);
          const labels = dedupeLabels([
            ...parseFigureLabels(image.alt),
            ...parseFigureLabels(image.title),
          ]);
          pushBlock({
            kind: "figure",
            text: altText || labels.join(", ") || "Figure",
            page: currentPage,
            figure: {
              caption: altText,
              labels,
              kind: "figure",
              ...(image.src.length > 0 ? { source: image.src } : {}),
            },
            inputIndex: nextInputIndex(counter),
          });
        }
      }
      const paragraphText = cleanMarkdownInline(stripMarkdownImages(joined));
      if (paragraphText.length > 0) {
        pushBlock({
          kind: "paragraph",
          text: paragraphText,
          page: currentPage,
          inputIndex: nextInputIndex(counter),
        });
      }
      index = Math.max(cursor, index + 1);
    }
  }

  return {
    format,
    pages: [...pages.values()].sort((left, right) => left.page - right.page),
  };
}

// ---------------------------------------------------------------------------
// HTML parsing
// ---------------------------------------------------------------------------

interface HtmlTextNode {
  type: "text";
  value: string;
}

interface HtmlElementNode {
  type: "element";
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
}

type HtmlNode = HtmlTextNode | HtmlElementNode;

const HTML_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const HTML_SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "title",
  "nav",
  "footer",
]);

const HTML_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const HTML_INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
]);

function parseHtmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu;
  for (const match of raw.matchAll(re)) {
    const name = (match[1] as string).toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeHtmlEntities(value);
  }
  return attrs;
}

function tokenizeHtml(html: string): string[] {
  const tokens: string[] = [];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\/?[a-zA-Z][^>]*>/gu;
  let lastIndex = 0;
  for (const match of html.matchAll(re)) {
    const index = match.index ?? 0;
    if (index > lastIndex) tokens.push(html.slice(lastIndex, index));
    tokens.push(match[0]);
    lastIndex = index + match[0].length;
  }
  if (lastIndex < html.length) tokens.push(html.slice(lastIndex));
  return tokens;
}

function buildHtmlTree(html: string): HtmlElementNode {
  const root: HtmlElementNode = { type: "element", tag: "#root", attrs: {}, children: [] };
  const stack: HtmlElementNode[] = [root];
  for (const token of tokenizeHtml(html)) {
    if (!token.startsWith("<")) {
      if (token.length > 0) {
        const parent = stack[stack.length - 1] as HtmlElementNode;
        parent.children.push({ type: "text", value: decodeHtmlEntities(token) });
      }
      continue;
    }
    if (token.startsWith("<!") || token.startsWith("<?")) continue;
    if (token.startsWith("</")) {
      const name = /^<\/\s*([a-zA-Z][\w:-]*)/u.exec(token)?.[1]?.toLowerCase();
      if (name === undefined) continue;
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if ((stack[index] as HtmlElementNode).tag === name) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const open = /^<\s*([a-zA-Z][\w:-]*)([\s\S]*?)(\/?)>$/u.exec(token);
    if (open === null) continue;
    const tag = (open[1] as string).toLowerCase();
    const selfClosing = open[3] === "/" || HTML_VOID_TAGS.has(tag);
    const node: HtmlElementNode = {
      type: "element",
      tag,
      attrs: parseHtmlAttributes(open[2] as string),
      children: [],
    };
    (stack[stack.length - 1] as HtmlElementNode).children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

function htmlTextContent(node: HtmlNode): string {
  if (node.type === "text") return node.value;
  if (node.tag === "br") return " ";
  if (HTML_SKIP_TAGS.has(node.tag)) return "";
  if (node.tag === "img" || node.tag === "svg" || node.tag === "canvas") return "";
  return node.children.map((child) => htmlTextContent(child)).join("");
}

function htmlInlineText(node: HtmlNode): string {
  if (node.type === "text") return cleanMarkdownInline(node.value);
  if (node.tag === "br") return " ";
  if (HTML_SKIP_TAGS.has(node.tag)) return "";
  if (node.tag === "img" || node.tag === "svg" || node.tag === "canvas") return "";
  return cleanMarkdownInline(node.children.map((child) => htmlTextContent(child)).join(""));
}

function bboxFromHtmlAttrs(attrs: Record<string, string>): BBox | undefined {
  const rawBBox = attrs["data-bbox"] ?? attrs.bbox;
  if (rawBBox !== undefined) {
    const trimmed = rawBBox.trim();
    if (trimmed.length > 0) {
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          const box = normalizeBBox(parsed);
          if (box !== undefined) return box;
        } catch {
          // Fall through to the comma/space form.
        }
      }
      const pieces = trimmed
        .replace(/^\[|\]$/gu, "")
        .split(/[\s,]+/u)
        .map((part) => readFiniteNumber(part))
        .filter((value): value is number => value !== undefined);
      if (pieces.length === 4) {
        const box = normalizeBBox(pieces);
        if (box !== undefined) return box;
      }
    }
  }
  const x = readFiniteNumber(attrs["data-x"]);
  const y = readFiniteNumber(attrs["data-y"]);
  const width = readFiniteNumber(attrs["data-width"] ?? attrs["data-w"]);
  const height = readFiniteNumber(attrs["data-height"] ?? attrs["data-h"]);
  if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
    return normalizeBBox({ x, y, width, height });
  }
  const x0 = readFiniteNumber(attrs["data-x0"]);
  const y0 = readFiniteNumber(attrs["data-y0"]);
  const x1 = readFiniteNumber(attrs["data-x1"]);
  const y1 = readFiniteNumber(attrs["data-y1"]);
  if (x0 !== undefined && y0 !== undefined && x1 !== undefined && y1 !== undefined) {
    return normalizeBBox([x0, y0, x1, y1]);
  }
  return undefined;
}

function htmlContainsBlockChild(node: HtmlElementNode): boolean {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (HTML_BLOCK_TAGS.has(child.tag) || child.tag === "table" || child.tag === "figure") return true;
    if (htmlContainsBlockChild(child)) return true;
  }
  return false;
}

function findHtmlDescendant(node: HtmlElementNode, tag: string): HtmlElementNode | undefined {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.tag === tag) return child;
    const nested = findHtmlDescendant(child, tag);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function collectHtmlMedia(node: HtmlElementNode): HtmlElementNode[] {
  const media: HtmlElementNode[] = [];
  const visit = (current: HtmlNode): void => {
    if (current.type !== "element") return;
    if (current.tag === "img" || current.tag === "svg" || current.tag === "canvas") {
      media.push(current);
      return;
    }
    for (const child of current.children) visit(child);
  };
  for (const child of node.children) visit(child);
  return media;
}

function htmlMediaLabels(media: HtmlElementNode): string[] {
  const labels: string[] = [];
  const alt = media.attrs.alt ?? media.attrs["aria-label"] ?? media.attrs.title ?? "";
  labels.push(...parseFigureLabels(alt));
  labels.push(...parseFigureLabels(media.attrs["data-label"]));
  labels.push(...parseFigureLabels(media.attrs["data-labels"]));
  if (media.tag === "svg") {
    for (const descendant of media.children) {
      if (descendant.type === "element" && (descendant.tag === "text" || descendant.tag === "tspan")) {
        const text = cleanMarkdownInline(htmlTextContent(descendant));
        if (text.length > 0) labels.push(text);
      }
    }
  }
  return dedupeLabels(labels);
}

function htmlMediaKind(media: HtmlElementNode, parentAttrs?: Record<string, string>): StructuredFigureKind {
  const hint = `${media.attrs["data-kind"] ?? ""} ${media.attrs["data-type"] ?? ""} ${media.attrs.class ?? ""} ${parentAttrs?.["data-kind"] ?? ""} ${parentAttrs?.class ?? ""}`;
  if (/(?:chart|graph|plot)/u.test(hint)) return "chart";
  if (/(?:diagram|flow)/u.test(hint)) return "diagram";
  if (media.tag === "svg" || media.tag === "canvas") return "chart";
  if (media.tag === "img") return "image";
  return "figure";
}

function htmlMediaFigure(
  media: HtmlElementNode,
  ctx: HtmlWalkContext,
  parentAttrs?: Record<string, string>,
): RawFigureData {
  const attrs = parentAttrs ?? {};
  const labels = dedupeLabels([
    ...htmlMediaLabels(media),
    ...parseFigureLabels(attrs["data-labels"]),
    ...parseFigureLabels(attrs["data-label"]),
    ...parseFigureLabels(attrs.alt ?? attrs["aria-label"]),
  ]);
  const caption =
    readString(attrs["data-caption"]) ??
    readString(attrs.caption) ??
    readString(media.attrs["data-caption"]) ??
    "";
  const kind = htmlMediaKind(media, parentAttrs);
  const source = media.attrs.src ?? media.attrs.href ?? media.attrs["data-src"];
  const bbox = bboxFromHtmlAttrs(attrs) ?? bboxFromHtmlAttrs(media.attrs);
  void ctx;
  return {
    caption,
    labels,
    kind,
    ...(source !== undefined && source.trim().length > 0 ? { source: source.trim() } : {}),
    ...(bbox !== undefined ? { bbox } : {}),
  };
}

interface HtmlWalkContext {
  page: number;
}

interface HtmlWalkState {
  counter: IndexCounter;
  pages: Map<number, RawPageBundle>;
  ensurePage: (page: number, declared?: boolean) => RawPageBundle;
  push: (block: RawBlock, page: number) => void;
}

function htmlElementContext(node: HtmlElementNode, ctx: HtmlWalkContext, state: HtmlWalkState): HtmlWalkContext {
  const pageAttr = node.attrs["data-page"] ?? node.attrs["data-page-number"];
  let page = ctx.page;
  if (pageAttr !== undefined) {
    const parsed = readPositiveInt(pageAttr.replace(/^p(?:age)?\s*/i, ""));
    if (parsed !== undefined) {
      page = parsed;
      state.ensurePage(page, true);
    }
  }
  const width = readFiniteNumber(node.attrs["data-page-width"]);
  const height = readFiniteNumber(node.attrs["data-page-height"]);
  if (width !== undefined || height !== undefined) {
    const bundle = state.ensurePage(page, true);
    if (width !== undefined && width > 0) bundle.width = width;
    if (height !== undefined && height > 0) bundle.height = height;
  }
  return { page };
}

function htmlBlockBBox(attrs: Record<string, string>): BBox | undefined {
  return bboxFromHtmlAttrs(attrs);
}

function htmlColumnAttr(attrs: Record<string, string>): number | undefined {
  const raw = attrs["data-column"] ?? attrs.column;
  return raw !== undefined ? parseColumnCoordinate(raw) : undefined;
}

function parseHtmlTable(node: HtmlElementNode, ctx: HtmlWalkContext): RawTableData {
  const rows: Array<{
    cells: Array<{ text: string; header: boolean; bbox?: BBox; colspan: number }>;
    inThead: boolean;
    inTfoot: boolean;
  }> = [];
  const visit = (current: HtmlElementNode, inThead: boolean, inTfoot: boolean): void => {
    const nextThead = inThead || current.tag === "thead";
    const nextTfoot = inTfoot || current.tag === "tfoot";
    if (current.tag === "tr") {
      const cells: Array<{ text: string; header: boolean; bbox?: BBox; colspan: number }> = [];
      for (const child of current.children) {
        if (child.type !== "element") continue;
        if (child.tag !== "td" && child.tag !== "th") continue;
        const text = cleanMarkdownInline(htmlTextContent(child));
        const colspanRaw = readPositiveInt(child.attrs.colspan);
        const colspan = colspanRaw !== undefined && colspanRaw > 1 ? Math.min(colspanRaw, 64) : 1;
        const bbox = bboxFromHtmlAttrs(child.attrs);
        cells.push({
          text,
          header: child.tag === "th",
          colspan,
          ...(bbox !== undefined ? { bbox } : {}),
        });
      }
      rows.push({ cells, inThead: nextThead, inTfoot: nextTfoot });
      return;
    }
    for (const child of current.children) {
      if (child.type !== "element") continue;
      if (child.tag === "table") continue;
      visit(child, nextThead, nextTfoot);
    }
  };
  visit(node, false, false);
  const meaningfulRows = rows.filter((row) => row.cells.length > 0);
  if (meaningfulRows.length === 0) {
    return { ...(bboxFromHtmlAttrs(node.attrs) !== undefined ? { bbox: bboxFromHtmlAttrs(node.attrs) } : {}) };
  }

  const expandRow = (row: (typeof meaningfulRows)[number]): Array<{ text: string; bbox?: BBox }> => {
    const cells: Array<{ text: string; bbox?: BBox }> = [];
    for (const cell of row.cells) {
      cells.push({ text: cell.text, ...(cell.bbox !== undefined ? { bbox: cell.bbox } : {}) });
      for (let extra = 1; extra < cell.colspan; extra += 1) cells.push({ text: "" });
    }
    return cells;
  };

  let headerIndices: number[] = [];
  const theadIndices: number[] = [];
  meaningfulRows.forEach((row, index) => {
    if (row.inThead) theadIndices.push(index);
  });
  if (theadIndices.length > 0) {
    headerIndices = theadIndices;
  } else {
    const firstRow = meaningfulRows[0];
    if (firstRow !== undefined && firstRow.cells.some((cell) => cell.header)) {
      let cursor = 0;
      while (cursor < meaningfulRows.length) {
        const row = meaningfulRows[cursor];
        if (row === undefined) break;
        if (row.cells.some((cell) => cell.header)) headerIndices.push(cursor);
        else break;
        cursor += 1;
      }
    } else {
      headerIndices = [0];
    }
  }
  const headerSet = new Set(headerIndices);
  const orderedHeaderRows = headerIndices.map((index) => meaningfulRows[index]).filter((row): row is (typeof meaningfulRows)[number] => row !== undefined);
  const bodyRows = meaningfulRows.filter((_, index) => !headerSet.has(index));

  const expandedHeaders = orderedHeaderRows.map((row) => expandRow(row));
  const expandedBody = bodyRows.map((row) => expandRow(row));
  const allRows = [...expandedHeaders, ...expandedBody];
  const width = Math.max(1, ...allRows.map((row) => row.length));
  const pad = (row: Array<{ text: string; bbox?: BBox }>): Array<{ text: string; bbox?: BBox }> => {
    const copy = row.slice();
    while (copy.length < width) copy.push({ text: "" });
    return copy;
  };
  const headerRows = expandedHeaders.map((row) => pad(row).map((cell) => cell.text));
  const rowsOut = expandedBody.map((row) => pad(row).map((cell) => cell.text));
  if (headerRows.length === 0) headerRows.push(Array.from({ length: width }, () => ""));
  const cells: RawTableCellData[] = [];
  const paddedAll = allRows.map((row) => pad(row));
  for (let rowIndex = 0; rowIndex < paddedAll.length; rowIndex += 1) {
    const row = paddedAll[rowIndex] as Array<{ text: string; bbox?: BBox }>;
    const isHeader = rowIndex < headerRows.length;
    for (let colIndex = 0; colIndex < row.length; colIndex += 1) {
      const cell = row[colIndex] as { text: string; bbox?: BBox };
      cells.push({
        row: rowIndex + 1,
        col: colIndex + 1,
        text: cell.text,
        ...(cell.bbox !== undefined ? { bbox: cell.bbox } : {}),
        isHeader,
      });
    }
  }
  let caption = "";
  const captionNode = findHtmlDescendant(node, "caption");
  if (captionNode !== undefined) caption = cleanMarkdownInline(htmlTextContent(captionNode));
  const bbox = bboxFromHtmlAttrs(node.attrs);
  return {
    headers: headerRows[headerRows.length - 1] ?? Array.from({ length: width }, () => ""),
    headerRows,
    rows: rowsOut,
    cells,
    ...(bbox !== undefined ? { bbox } : {}),
    ...(caption.length > 0 ? { caption } : {}),
  };
}

function walkHtml(
  nodes: readonly HtmlNode[],
  ctx: HtmlWalkContext,
  state: HtmlWalkState,
): void {
  let buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    const rawText = buffer.join("");
    buffer = [];
    const text = cleanMarkdownInline(rawText);
    if (text.length > 0) {
      state.push(
        {
          kind: "paragraph",
          text,
          page: ctx.page,
          inputIndex: nextInputIndex(state.counter),
        },
        ctx.page,
      );
    }
  };

  const handleBlock = (node: HtmlElementNode, localCtx: HtmlWalkContext): void => {
    const peerCtx = htmlElementContext(node, localCtx, state);
    const tag = node.tag;

    if (/^h[1-6]$/u.test(tag)) {
      const level = Number.parseInt(tag.slice(1), 10);
      const text = htmlInlineText(node);
      if (text.length > 0) {
        state.push(
          {
            kind: "heading",
            text,
            page: peerCtx.page,
            headingLevel: level,
            ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
            ...(htmlColumnAttr(node.attrs) !== undefined ? { column: htmlColumnAttr(node.attrs) } : {}),
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      return;
    }

    if (tag === "p") {
      const media = collectHtmlMedia(node);
      for (const mediaNode of media) {
        const figure = htmlMediaFigure(mediaNode, peerCtx);
        state.push(
          {
            kind: "figure",
            text: figure.caption || figure.labels.join(", ") || "Figure",
            page: peerCtx.page,
            ...(figure.bbox !== undefined ? { bbox: figure.bbox } : {}),
            figure,
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      const text = cleanMarkdownInline(
        node.children
          .filter((child) => !(child.type === "element" && (child.tag === "img" || child.tag === "svg" || child.tag === "canvas")))
          .map((child) => htmlTextContent(child))
          .join(""),
      );
      if (text.length > 0) {
        state.push(
          {
            kind: "paragraph",
            text,
            page: peerCtx.page,
            ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
            ...(htmlColumnAttr(node.attrs) !== undefined ? { column: htmlColumnAttr(node.attrs) } : {}),
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      return;
    }

    if (tag === "figure") {
      const media = collectHtmlMedia(node);
      const captionNode = findHtmlDescendant(node, "figcaption");
      const caption =
        (captionNode !== undefined ? cleanMarkdownInline(htmlTextContent(captionNode)) : "") ||
        (readString(node.attrs["data-caption"]) ?? "");
      const firstMedia = media[0];
      const labels = dedupeLabels([
        ...parseFigureLabels(node.attrs["data-labels"]),
        ...parseFigureLabels(node.attrs["data-label"]),
        ...(firstMedia !== undefined
          ? media.flatMap((mediaNode) => htmlMediaLabels(mediaNode))
          : parseFigureLabels(node.attrs["aria-label"])),
      ]);
      const kindHint = `${node.attrs["data-kind"] ?? ""} ${node.attrs["data-type"] ?? ""} ${node.attrs.class ?? ""}`;
      const kind = /(?:chart|graph|plot)/u.test(kindHint)
        ? "chart"
        : /(?:diagram|flow)/u.test(kindHint)
          ? "diagram"
          : firstMedia !== undefined
            ? htmlMediaKind(firstMedia, node.attrs)
            : "figure";
      const source = firstMedia?.attrs.src ?? firstMedia?.attrs.href ?? node.attrs["data-src"];
      const bbox = htmlBlockBBox(node.attrs) ?? (firstMedia !== undefined ? bboxFromHtmlAttrs(firstMedia.attrs) : undefined);
      if (media.length > 0 || caption.length > 0 || bbox !== undefined) {
        const figure: RawFigureData = {
          caption,
          labels,
          kind,
          ...(source !== undefined && source.trim().length > 0 ? { source: source.trim() } : {}),
          ...(bbox !== undefined ? { bbox } : {}),
        };
        state.push(
          {
            kind: "figure",
            text: caption || labels.join(", ") || "Figure",
            page: peerCtx.page,
            ...(bbox !== undefined ? { bbox } : {}),
            ...(htmlColumnAttr(node.attrs) !== undefined ? { column: htmlColumnAttr(node.attrs) } : {}),
            figure,
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
        return;
      }
      walkHtml(node.children, peerCtx, state);
      return;
    }

    if (tag === "table") {
      const table = parseHtmlTable(node, peerCtx);
      if ((table.cells?.length ?? 0) > 0 || (table.rows?.length ?? 0) > 0 || (table.headers?.length ?? 0) > 0) {
        state.push(
          {
            kind: "table",
            text: table.caption ?? (table.headers ?? []).join(" | "),
            page: peerCtx.page,
            ...(table.bbox !== undefined ? { bbox: table.bbox } : {}),
            ...(htmlColumnAttr(node.attrs) !== undefined ? { column: htmlColumnAttr(node.attrs) } : {}),
            table,
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      return;
    }

    if (tag === "img" || tag === "svg" || tag === "canvas") {
      const figure = htmlMediaFigure(node, peerCtx);
      state.push(
        {
          kind: "figure",
          text: figure.caption || figure.labels.join(", ") || "Figure",
          page: peerCtx.page,
          ...(figure.bbox !== undefined ? { bbox: figure.bbox } : {}),
          figure,
          inputIndex: nextInputIndex(state.counter),
        },
        peerCtx.page,
      );
      return;
    }

    if (tag === "figcaption" || tag === "caption") {
      const text = cleanMarkdownInline(htmlTextContent(node));
      if (text.length > 0) {
        state.push(
          {
            kind: "caption",
            text,
            page: peerCtx.page,
            ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      return;
    }

    if (tag === "pre") {
      const text = htmlTextContent(node).replace(/^\n+|\s+$/gu, "");
      if (text.trim().length > 0) {
        state.push(
          {
            kind: "code",
            text: collapseWhitespace(text),
            page: peerCtx.page,
            ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      return;
    }

    if (tag === "li") {
      const media = collectHtmlMedia(node);
      for (const mediaNode of media) {
        const figure = htmlMediaFigure(mediaNode, peerCtx);
        state.push(
          {
            kind: "figure",
            text: figure.caption || figure.labels.join(", ") || "Figure",
            page: peerCtx.page,
            ...(figure.bbox !== undefined ? { bbox: figure.bbox } : {}),
            figure,
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      const text = htmlInlineText(node);
      if (text.length > 0) {
        state.push(
          {
            kind: "list",
            text,
            page: peerCtx.page,
            ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
            ...(htmlColumnAttr(node.attrs) !== undefined ? { column: htmlColumnAttr(node.attrs) } : {}),
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      return;
    }

    if (tag === "blockquote") {
      const text = htmlInlineText(node);
      if (text.length > 0) {
        state.push(
          {
            kind: "paragraph",
            text,
            page: peerCtx.page,
            ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
            inputIndex: nextInputIndex(state.counter),
          },
          peerCtx.page,
        );
      }
      return;
    }

    if (
      tag === "div" ||
      tag === "section" ||
      tag === "main" ||
      tag === "article" ||
      tag === "body" ||
      tag === "aside" ||
      tag === "header" ||
      tag === "ul" ||
      tag === "ol" ||
      tag === "dl" ||
      tag === "details" ||
      tag === "form" ||
      tag === "fieldset" ||
      tag === "#root"
    ) {
      if (htmlContainsBlockChild(node) || tag === "ul" || tag === "ol" || tag === "#root") {
        walkHtml(node.children, peerCtx, state);
      } else {
        const text = htmlInlineText(node);
        if (text.length > 0) {
          state.push(
            {
              kind: "paragraph",
              text,
              page: peerCtx.page,
              ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
              ...(htmlColumnAttr(node.attrs) !== undefined ? { column: htmlColumnAttr(node.attrs) } : {}),
              inputIndex: nextInputIndex(state.counter),
            },
            peerCtx.page,
          );
        }
        const media = collectHtmlMedia(node);
        for (const mediaNode of media) {
          const figure = htmlMediaFigure(mediaNode, peerCtx);
          state.push(
            {
              kind: "figure",
              text: figure.caption || figure.labels.join(", ") || "Figure",
              page: peerCtx.page,
              ...(figure.bbox !== undefined ? { bbox: figure.bbox } : {}),
              figure,
              inputIndex: nextInputIndex(state.counter),
            },
            peerCtx.page,
          );
        }
      }
      return;
    }

    if (HTML_BLOCK_TAGS.has(tag)) {
      if (htmlContainsBlockChild(node)) walkHtml(node.children, peerCtx, state);
      else {
        const text = htmlInlineText(node);
        if (text.length > 0) {
          state.push(
            {
              kind: "paragraph",
              text,
              page: peerCtx.page,
              ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
              ...(htmlColumnAttr(node.attrs) !== undefined ? { column: htmlColumnAttr(node.attrs) } : {}),
              inputIndex: nextInputIndex(state.counter),
            },
            peerCtx.page,
          );
        }
      }
      return;
    }

    if (HTML_INLINE_TAGS.has(tag) || !HTML_BLOCK_TAGS.has(tag)) {
      if (htmlContainsBlockChild(node)) {
        walkHtml(node.children, peerCtx, state);
      } else {
        const text = htmlInlineText(node);
        if (text.length > 0) {
          state.push(
            {
              kind: "paragraph",
              text,
              page: peerCtx.page,
              ...(htmlBlockBBox(node.attrs) !== undefined ? { bbox: htmlBlockBBox(node.attrs) } : {}),
              inputIndex: nextInputIndex(state.counter),
            },
            peerCtx.page,
          );
        }
      }
    }
  };

  for (const node of nodes) {
    if (node.type === "text") {
      buffer.push(node.value);
      continue;
    }
    const tag = node.tag;
    if (HTML_SKIP_TAGS.has(tag)) continue;
    if (tag === "br") {
      buffer.push(" ");
      continue;
    }
    if (tag === "img" || tag === "svg" || tag === "canvas") {
      flush();
      handleBlock(node, ctx);
      continue;
    }
    if (HTML_INLINE_TAGS.has(tag) && collectHtmlMedia(node).length === 0) {
      buffer.push(htmlTextContent(node));
      continue;
    }
    if (HTML_BLOCK_TAGS.has(tag) || tag === "hr" || htmlContainsBlockChild(node) || collectHtmlMedia(node).length > 0) {
      flush();
      if (tag !== "hr") handleBlock(node, ctx);
      continue;
    }
    if (HTML_INLINE_TAGS.has(tag)) {
      flush();
      handleBlock(node, ctx);
      continue;
    }
    buffer.push(htmlTextContent(node));
  }
  flush();
}

function parseHtmlSource(
  html: string,
  counter: IndexCounter,
): ParsedRawSource {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(html);
  const title = titleMatch !== null ? cleanMarkdownInline(titleMatch[1] as string) : undefined;
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<!DOCTYPE[^>]*>/giu, "");
  const tree = buildHtmlTree(cleaned);
  const pages = new Map<number, RawPageBundle>();
  const ensurePage = (page: number, declared = false): RawPageBundle => {
    let bundle = pages.get(page);
    if (bundle === undefined) {
      bundle = makeRawPage(page, declared);
      pages.set(page, bundle);
    } else if (declared) bundle.declared = true;
    return bundle;
  };
  ensurePage(1, false);
  const state: HtmlWalkState = {
    counter,
    pages,
    ensurePage,
    push: (block, page) => {
      ensurePage(page).blocks.push(block);
    },
  };
  walkHtml(tree.children, { page: 1 }, state);
  return {
    format: "html",
    ...(title !== undefined && title.length > 0 ? { title } : {}),
    pages: [...pages.values()].sort((left, right) => left.page - right.page),
  };
}

// ---------------------------------------------------------------------------
// Structured table construction
// ---------------------------------------------------------------------------

function padRow(row: readonly string[], width: number): string[] {
  const out = row.map((cell) => collapseWhitespace(cell));
  while (out.length < width) out.push("");
  return out;
}

function buildStructuredTable(
  raw: RawTableData,
  tableIndex: number,
  page: number,
  headingPath: string[],
  fallbackText: string,
): StructuredTable {
  let cells = (raw.cells ?? []).map((cell) => ({ ...cell }));
  if (cells.some((cell) => cell.row === 0)) {
    cells = cells.map((cell) => (cell.row === 0 ? { ...cell, row: 1 } : cell));
  }
  if (cells.some((cell) => cell.col === 0)) {
    cells = cells.map((cell) => (cell.col === 0 ? { ...cell, col: 1 } : cell));
  }
  cells = cells.filter((cell) => cell.row >= 1 && cell.col >= 1);

  const matrixHeaderRows =
    raw.headerRows !== undefined && raw.headerRows.length > 0
      ? raw.headerRows.map((row) => row.map((cell) => collapseWhitespace(cell)))
      : [];
  const matrixHeaders =
    raw.headers !== undefined && raw.headers.length > 0
      ? raw.headers.map((cell) => collapseWhitespace(cell))
      : [];
  const matrixBodyRows =
    raw.rows !== undefined ? raw.rows.map((row) => row.map((cell) => collapseWhitespace(cell))) : [];

  let headerRows: string[][] = [];
  let bodyRows: string[][] = [];
  const rowTranslation = new Map<number, number>();
  const cellRowNumbers = [...new Set(cells.map((cell) => cell.row))].sort((left, right) => left - right);

  if (matrixHeaderRows.length > 0) {
    headerRows = matrixHeaderRows;
    bodyRows = matrixBodyRows;
  } else if (matrixHeaders.length > 0 && raw.headerRowCount !== 0) {
    headerRows = [matrixHeaders];
    bodyRows = matrixBodyRows;
  } else if (cells.length > 0) {
    let headerNums: number[];
    if (raw.headerRowCount !== undefined) {
      headerNums =
        raw.headerRowCount > 0 ? cellRowNumbers.slice(0, raw.headerRowCount) : [];
    } else {
      const flaggedHeaderRows = cellRowNumbers.filter((rowNumber) =>
        cells.some((cell) => cell.row === rowNumber && cell.isHeader === true),
      );
      if (flaggedHeaderRows.length > 0) headerNums = flaggedHeaderRows;
      else headerNums = cellRowNumbers.length > 0 ? [cellRowNumbers[0] as number] : [];
    }
    const bodyNums = cellRowNumbers.filter((rowNumber) => !headerNums.includes(rowNumber));
    const maxCellCol = cells.reduce((max, cell) => Math.max(max, cell.col), 0);
    const rowValues = (rowNumber: number): string[] => {
      const row = Array.from({ length: Math.max(1, maxCellCol) }, () => "");
      for (const cell of cells) {
        if (cell.row === rowNumber && cell.col <= maxCellCol) {
          row[cell.col - 1] = cell.text;
        }
      }
      return row;
    };
    headerRows = headerNums.map(rowValues);
    bodyRows = bodyNums.map(rowValues);
    const headerCount = headerNums.length;
    headerNums.forEach((rowNumber, index) => rowTranslation.set(rowNumber, index + 1));
    bodyNums.forEach((rowNumber, index) => rowTranslation.set(rowNumber, headerCount + index + 1));
  } else if (matrixBodyRows.length > 0) {
    if (raw.headerRowCount === 0) {
      headerRows = [];
      bodyRows = matrixBodyRows;
    } else {
      headerRows = [matrixBodyRows[0] as string[]];
      bodyRows = matrixBodyRows.slice(1);
    }
  }

  // Append body rows recovered from explicit cells when the matrix omitted them.
  if (cells.length > 0 && bodyRows.length === 0 && headerRows.length > 0) {
    const headerContainedRows = new Set<number>();
    for (const [originalRow, translatedRow] of rowTranslation) {
      if (translatedRow <= headerRows.length) headerContainedRows.add(originalRow);
    }
    const extraRowNumbers = cellRowNumbers.filter((rowNumber) => {
      if (rowTranslation.size > 0) {
        const translated = rowTranslation.get(rowNumber);
        return translated !== undefined && translated > headerRows.length;
      }
      return rowNumber > headerRows.length && !headerContainedRows.has(rowNumber);
    });
    if (extraRowNumbers.length > 0) {
      const maxCellCol = cells.reduce((max, cell) => Math.max(max, cell.col), 0);
      const rowValues = (rowNumber: number): string[] => {
        const row = Array.from({ length: Math.max(1, maxCellCol) }, () => "");
        for (const cell of cells) {
          if (cell.row === rowNumber && cell.col <= maxCellCol) row[cell.col - 1] = cell.text;
        }
        return row;
      };
      bodyRows = extraRowNumbers.map(rowValues);
      while (rowTranslation.size > 0 && extraRowNumbers.length > 0) break;
    } else if (rowTranslation.size === 0) {
      const extra = cellRowNumbers.filter((rowNumber) => rowNumber > headerRows.length);
      if (extra.length > 0) {
        const maxCellCol = cells.reduce((max, cell) => Math.max(max, cell.col), 0);
        bodyRows = extra.map((rowNumber) => {
          const row = Array.from({ length: Math.max(1, maxCellCol) }, () => "");
          for (const cell of cells) {
            if (cell.row === rowNumber && cell.col <= maxCellCol) row[cell.col - 1] = cell.text;
          }
          return row;
        });
      }
    }
  }

  // If rows were supplied and cells only add rows beyond the matrix, append them.
  if (cells.length > 0 && bodyRows.length > 0 && headerRows.length > 0 && rowTranslation.size === 0) {
    const physicalMaxRow = headerRows.length + bodyRows.length;
    const extraRowNumbers = cellRowNumbers.filter((rowNumber) => rowNumber > physicalMaxRow);
    if (extraRowNumbers.length > 0) {
      const maxCellCol = cells.reduce((max, cell) => Math.max(max, cell.col), 0);
      for (const rowNumber of extraRowNumbers) {
        const row = Array.from({ length: Math.max(1, maxCellCol) }, () => "");
        for (const cell of cells) {
          if (cell.row === rowNumber && cell.col <= maxCellCol) row[cell.col - 1] = cell.text;
        }
        bodyRows.push(row);
      }
    }
  }

  let maxCols = Math.max(
    1,
    matrixHeaders.length,
    headerRows.reduce((max, row) => Math.max(max, row.length), 0),
    bodyRows.reduce((max, row) => Math.max(max, row.length), 0),
    cells.reduce((max, cell) => Math.max(max, cell.col), 0),
  );

  if (headerRows.length === 0 && bodyRows.length === 0) {
    headerRows = [Array.from({ length: maxCols }, () => "")];
  }
  if (raw.headerRowCount === 0 && headerRows.length === 1 && cells.some((cell) => cell.isHeader !== true)) {
    const onlyHeader = headerRows[0];
    if (onlyHeader !== undefined && onlyHeader.every((value) => value.length === 0)) {
      headerRows = [];
    }
  }

  const paddedHeaderRows = headerRows.map((row) => padRow(row, maxCols));
  const paddedBodyRows = bodyRows.map((row) => padRow(row, maxCols));
  while (paddedHeaderRows.some((row) => row.length < maxCols)) {
    for (const row of paddedHeaderRows) while (row.length < maxCols) row.push("");
  }

  const cellLookup = new Map<string, RawTableCellData>();
  for (const cell of cells) {
    const translatedRow = rowTranslation.get(cell.row) ?? cell.row;
    const key = `${translatedRow}:${cell.col}`;
    if (!cellLookup.has(key)) {
      cellLookup.set(key, { ...cell, row: translatedRow, text: collapseWhitespace(cell.text) });
    }
  }

  const headerCount = paddedHeaderRows.length;
  const totalRows = headerCount + paddedBodyRows.length;
  const resolvedHeaderRows = paddedHeaderRows.map((row, rowIndex) =>
    row.map((value, colIndex) => {
      if (value.length > 0) return value;
      return cellLookup.get(`${rowIndex + 1}:${colIndex + 1}`)?.text ?? "";
    }),
  );
  const resolvedBodyRows = paddedBodyRows.map((row, bodyIndex) =>
    row.map((value, colIndex) => {
      if (value.length > 0) return value;
      return cellLookup.get(`${headerCount + bodyIndex + 1}:${colIndex + 1}`)?.text ?? "";
    }),
  );

  const explicitBBoxes = new Map<string, BBox>();
  for (const [key, cell] of cellLookup) {
    if (cell.bbox !== undefined && isValidBBox(cell.bbox)) {
      explicitBBoxes.set(key, cloneBBox(cell.bbox));
    }
  }
  const rawTableBBox =
    raw.bbox !== undefined && isValidBBox(raw.bbox)
      ? cloneBBox(raw.bbox)
      : raw.bbox !== undefined
        ? normalizeBBox(raw.bbox)
        : undefined;
  const tableBBox =
    rawTableBBox !== undefined && isValidBBox(rawTableBBox)
      ? rawTableBBox
      : (unionBBoxes([...explicitBBoxes.values()]) ??
        syntheticTableBBox(tableIndex, Math.max(1, totalRows), maxCols));

  const headersOut =
    resolvedHeaderRows.length > 0
      ? (resolvedHeaderRows[resolvedHeaderRows.length - 1] as string[]).slice()
      : Array.from({ length: maxCols }, () => "");

  const cellsOut: StructuredTableCell[] = [];
  for (let rowIndex = 0; rowIndex < resolvedHeaderRows.length; rowIndex += 1) {
    const row = resolvedHeaderRows[rowIndex] as string[];
    for (let colIndex = 0; colIndex < maxCols; colIndex += 1) {
      const mapped = cellLookup.get(`${rowIndex + 1}:${colIndex + 1}`);
      const computedHeaderPath = dedupeStrings(
        resolvedHeaderRows.slice(0, rowIndex + 1).map((headerRow) => headerRow[colIndex] ?? ""),
      );
      const headerPath =
        computedHeaderPath.length > 0
          ? computedHeaderPath
          : dedupeStrings(mapped?.headerPath ?? []);
      const key = `${rowIndex + 1}:${colIndex + 1}`;
      const bbox =
        explicitBBoxes.get(key) ??
        syntheticTableCellBBox(tableBBox, rowIndex, colIndex, Math.max(1, totalRows), maxCols);
      cellsOut.push({
        page,
        tableIndex,
        row: rowIndex + 1,
        col: colIndex + 1,
        headerPath,
        rawValue: row[colIndex] ?? "",
        bbox,
        headingPath: headingPath.slice(),
        isHeader: true,
      });
    }
  }
  for (let bodyIndex = 0; bodyIndex < resolvedBodyRows.length; bodyIndex += 1) {
    const row = resolvedBodyRows[bodyIndex] as string[];
    const physicalRow = headerCount + bodyIndex + 1;
    for (let colIndex = 0; colIndex < maxCols; colIndex += 1) {
      const key = `${physicalRow}:${colIndex + 1}`;
      const mapped = cellLookup.get(key);
      const computedHeaderPath = dedupeStrings(
        resolvedHeaderRows.map((headerRow) => headerRow[colIndex] ?? ""),
      );
      const headerPath =
        computedHeaderPath.length > 0
          ? computedHeaderPath
          : dedupeStrings(mapped?.headerPath ?? []);
      const bbox =
        explicitBBoxes.get(key) ??
        syntheticTableCellBBox(
          tableBBox,
          physicalRow - 1,
          colIndex,
          Math.max(1, totalRows),
          maxCols,
        );
      cellsOut.push({
        page,
        tableIndex,
        row: physicalRow,
        col: colIndex + 1,
        headerPath,
        rawValue: row[colIndex] ?? "",
        bbox,
        headingPath: headingPath.slice(),
        isHeader: false,
      });
    }
  }

  const caption = raw.caption !== undefined ? collapseWhitespace(raw.caption) : "";
  const tableText = collapseWhitespace(fallbackText);
  return {
    tableIndex,
    page,
    headers: headersOut,
    headerRows: resolvedHeaderRows,
    rows: resolvedBodyRows,
    cells: cellsOut,
    rowCount: totalRows,
    colCount: maxCols,
    bbox: tableBBox,
    headingPath: headingPath.slice(),
    ...(caption.length > 0 ? { caption } : tableText.length > 0 && isTableCaptionText(tableText) ? { caption: tableText } : {}),
  };
}

// ---------------------------------------------------------------------------
// Document assembly: headings, figures, captions, reading order and stats
// ---------------------------------------------------------------------------

interface DraftBlock {
  kind: InternalBlockKind;
  text: string;
  page: number;
  bbox?: BBox;
  headingPath: string[];
  level?: number;
  tableIndex?: number;
  figureIndex?: number;
  column?: number;
  captionFor?: number;
  inputIndex: number;
  absorbed?: boolean;
  draftIndex: number;
}

function deriveTitleFromFilename(filename: string): string {
  const base = filename.replace(/\.[^.]+$/u, "").replace(/[-_]+/gu, " ").trim();
  return base.length > 0 ? base : "Untitled document";
}

function buildStructuredDocument(
  parsed: ParsedRawSource,
  metadata: { title?: string; filename?: string; sourceUri?: string } = {},
): StructuredDocument {
  const pagesMeta = new Map<
    number,
    { page: number; width?: number; height?: number; columnCount: number }
  >();
  for (const page of parsed.pages) {
    pagesMeta.set(page.page, {
      page: page.page,
      ...(page.width !== undefined && page.width > 0 ? { width: page.width } : {}),
      ...(page.height !== undefined && page.height > 0 ? { height: page.height } : {}),
      columnCount: Math.max(1, page.columnCount ?? 1),
    });
  }

  let nextTableIndex = 0;
  let nextFigureIndex = 0;
  for (const page of parsed.pages) {
    for (const block of page.blocks) {
      if (block.kind === "table") block.tableIndex = nextTableIndex++;
      if (block.kind === "figure") block.figureIndex = nextFigureIndex++;
    }
  }

  const headingStack: Array<{ level: number; title: string }> = [];
  const tables: StructuredTable[] = [];
  const figures: StructuredFigure[] = [];
  const drafts: DraftBlock[] = [];
  const pushDraft = (draft: Omit<DraftBlock, "draftIndex">): void => {
    drafts.push({ ...draft, draftIndex: drafts.length });
  };

  for (const page of [...parsed.pages].sort((left, right) => left.page - right.page)) {
    for (const block of page.blocks) {
      const pageNumber = block.page;
      if (block.kind === "heading") {
        const level = Math.min(6, Math.max(1, block.headingLevel ?? 2));
        const title = cleanMarkdownInline(block.text);
        if (title.length === 0) continue;
        while (headingStack.length > 0 && (headingStack[headingStack.length - 1] as { level: number }).level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, title });
        const headingPath = headingStack.map((entry) => entry.title);
        pushDraft({
          kind: "heading",
          text: title,
          page: pageNumber,
          ...(block.bbox !== undefined ? { bbox: cloneBBox(block.bbox) } : {}),
          headingPath,
          level,
          ...(block.column !== undefined ? { column: block.column } : {}),
          inputIndex: block.inputIndex,
        });
        continue;
      }

      const stackPath = headingStack.map((entry) => entry.title);
      const explicitPath =
        block.headingPathHint && block.headingPathHint.length > 0
          ? block.headingPathHint
          : block.table?.headingPath !== undefined && block.table.headingPath.length > 0
            ? block.table.headingPath
            : block.figure?.headingPath !== undefined && block.figure.headingPath.length > 0
              ? block.figure.headingPath
              : [];
      const contextPath = stackPath.length > 0 ? stackPath : explicitPath.slice();

      if (block.kind === "table") {
        const tableIndex = block.tableIndex ?? tables.length;
        const table = buildStructuredTable(
          block.table ?? {},
          tableIndex,
          pageNumber,
          contextPath,
          block.text,
        );
        tables.push(table);
        const tableBlockText =
          table.caption ?? (table.headers.some((header) => header.length > 0) ? table.headers.join(" | ") : `Table ${tableIndex + 1}`);
        const bbox = block.bbox !== undefined ? cloneBBox(block.bbox) : cloneBBox(table.bbox);
        pushDraft({
          kind: "table",
          text: tableBlockText,
          page: pageNumber,
          bbox,
          headingPath: table.headingPath.slice(),
          tableIndex,
          ...(block.column !== undefined ? { column: block.column } : {}),
          inputIndex: block.inputIndex,
        });
        continue;
      }

      if (block.kind === "figure") {
        const figureIndex = block.figureIndex ?? figures.length;
        const rawFigure = block.figure ?? { caption: "", labels: [], kind: "figure" as const };
        const bboxCandidate =
          rawFigure.bbox !== undefined && isValidBBox(rawFigure.bbox)
            ? rawFigure.bbox
            : block.bbox !== undefined && isValidBBox(block.bbox)
              ? block.bbox
              : undefined;
        const bbox = bboxCandidate !== undefined ? cloneBBox(bboxCandidate) : syntheticFigureBBox(figureIndex);
        const caption = collapseWhitespace(rawFigure.caption);
        const labels = dedupeLabels(rawFigure.labels);
        const figurePath =
          contextPath.length > 0
            ? contextPath
            : (rawFigure.headingPath ?? block.headingPathHint ?? []).slice();
        const figure: StructuredFigure = {
          figureIndex,
          page: pageNumber,
          caption,
          labels,
          bbox,
          headingPath: figurePath.slice(),
          kind: rawFigure.kind,
          ...(rawFigure.source !== undefined && rawFigure.source.length > 0
            ? { source: rawFigure.source }
            : {}),
        };
        figures.push(figure);
        pushDraft({
          kind: "figure",
          text: caption || labels.join(", ") || block.text || `Figure ${figureIndex + 1}`,
          page: pageNumber,
          bbox,
          headingPath: figurePath.slice(),
          figureIndex,
          ...(block.column !== undefined ? { column: block.column } : {}),
          inputIndex: block.inputIndex,
        });
        continue;
      }

      if (block.kind === "label") {
        if (collapseWhitespace(block.text).length === 0) continue;
        pushDraft({
          kind: "label",
          text: block.text,
          page: pageNumber,
          ...(block.bbox !== undefined ? { bbox: cloneBBox(block.bbox) } : {}),
          headingPath: contextPath.slice(),
          ...(block.column !== undefined ? { column: block.column } : {}),
          inputIndex: block.inputIndex,
        });
        continue;
      }

      if (block.kind === "caption") {
        const captionText = collapseWhitespace(block.text);
        if (captionText.length === 0) continue;
        pushDraft({
          kind: "caption",
          text: captionText,
          page: pageNumber,
          ...(block.bbox !== undefined ? { bbox: cloneBBox(block.bbox) } : {}),
          headingPath: contextPath.slice(),
          ...(block.column !== undefined ? { column: block.column } : {}),
          inputIndex: block.inputIndex,
        });
        continue;
      }

      let blockText = block.kind === "code" ? block.text.replace(/\s+$/u, "") : collapseWhitespace(block.text);
      if (blockText.length === 0) continue;
      if (/\f/u.test(blockText)) blockText = blockText.replace(/\f/gu, " ").trim();
      pushDraft({
        kind: block.kind,
        text: blockText,
        page: pageNumber,
        ...(block.bbox !== undefined ? { bbox: cloneBBox(block.bbox) } : {}),
        headingPath: contextPath.slice(),
        ...(block.column !== undefined ? { column: block.column } : {}),
        inputIndex: block.inputIndex,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Figure caption attribution and enclosed label absorption
  // -------------------------------------------------------------------------
  const figureByIndex = new Map<number, StructuredFigure>();
  for (const figure of figures) figureByIndex.set(figure.figureIndex, figure);
  const figureDraftByIndex = new Map<number, DraftBlock>();
  for (const draft of drafts) {
    if (draft.kind === "figure" && draft.figureIndex !== undefined) {
      figureDraftByIndex.set(draft.figureIndex, draft);
    }
  }
  const claimedCaptionDrafts = new Set<number>();
  const captionCandidates = drafts.filter(
    (draft) =>
      draft.kind === "caption" ||
      (draft.kind === "paragraph" && isFigureCaptionText(draft.text)),
  );
  for (const figure of figures) {
    if (figure.caption.length > 0) continue;
    const figureDraft = figureDraftByIndex.get(figure.figureIndex);
    const figureOrder = figureDraft?.draftIndex ?? 0;
    let best: DraftBlock | undefined;
    let bestScore: [number, number, number, number] | undefined;
    for (const candidate of captionCandidates) {
      if (candidate.absorbed === true || claimedCaptionDrafts.has(candidate.draftIndex)) continue;
      if (candidate.page !== figure.page) continue;
      const distance =
        candidate.bbox !== undefined && isValidBBox(candidate.bbox)
          ? rectDistance(figure.bbox, candidate.bbox)
          : Math.abs(candidate.draftIndex - figureOrder) * 100;
      const belowPenalty = candidate.draftIndex >= figureOrder ? 0 : 1;
      const score: [number, number, number, number] = [
        Math.round(distance * 1000) / 1000,
        belowPenalty,
        Math.abs(candidate.draftIndex - figureOrder),
        candidate.draftIndex,
      ];
      if (
        bestScore === undefined ||
        score[0] < bestScore[0] ||
        (score[0] === bestScore[0] &&
          (score[1] < bestScore[1] ||
            (score[1] === bestScore[1] &&
              (score[2] < bestScore[2] || (score[2] === bestScore[2] && score[3] < bestScore[3])))))
      ) {
        best = candidate;
        bestScore = score;
      }
    }
    if (best !== undefined) {
      figure.caption = best.text;
      best.kind = "caption";
      best.figureIndex = figure.figureIndex;
      best.captionFor = figure.figureIndex;
      claimedCaptionDrafts.add(best.draftIndex);
      if (figureDraft !== undefined) {
        figureDraft.text = figure.caption;
      }

    }
  }

  // Absorb explicit label blocks enclosed by (or nearest to) a figure.
  for (const draft of drafts) {
    if (draft.kind !== "label") continue;
    let target: StructuredFigure | undefined;
    let bestDistance = Infinity;
    for (const figure of figures) {
      if (figure.page !== draft.page) continue;
      let distance: number;
      if (draft.bbox !== undefined && isValidBBox(draft.bbox)) {
        distance = rectDistance(figure.bbox, draft.bbox);
        if (!bboxContains(figure.bbox, draft.bbox) && distance > 0) {
          // Prefer contained labels, otherwise still allow the nearest figure
          // on the page with a small deterministic penalty.
          distance += 1;
        }
      } else {
        distance = 1000 + Math.abs(figure.figureIndex - (draft.figureIndex ?? figure.figureIndex));
      }
      if (distance < bestDistance) {
        bestDistance = distance;
        target = figure;
      }
    }
    if (target !== undefined) {
      if (!target.labels.includes(draft.text)) target.labels.push(draft.text);
      draft.absorbed = true;
    } else {
      draft.kind = "paragraph";
    }
  }

  for (const draft of drafts) {
    if (draft.kind === "figure" && draft.figureIndex !== undefined) {
      const figure = figureByIndex.get(draft.figureIndex);
      if (figure !== undefined && figure.caption.length > 0 && draft.text !== figure.caption) {
        draft.text = figure.caption;
      }
    }
  }

  const activeDrafts = drafts.filter((draft) => draft.absorbed !== true);
  const blocks: StructuredBlock[] = activeDrafts.map((draft, order) => {
    const text = draft.kind === "code" ? draft.text : collapseWhitespace(draft.text);
    const block: StructuredBlock = {
      order,
      kind: draft.kind === "label" ? "paragraph" : draft.kind,
      text,
      page: draft.page,
      headingPath: draft.headingPath.slice(),
    };
    if (draft.bbox !== undefined) block.bbox = cloneBBox(draft.bbox);
    if (draft.level !== undefined) block.level = draft.level;
    if (draft.tableIndex !== undefined) block.tableIndex = draft.tableIndex;
    if (draft.figureIndex !== undefined) block.figureIndex = draft.figureIndex;
    if (draft.column !== undefined) block.column = draft.column;
    if (draft.captionFor !== undefined) block.captionFor = draft.captionFor;
    if (draft.kind === "table" && draft.tableIndex === undefined) block.tableIndex = undefined;
    return block;
  });

  for (const block of blocks) {
    if (block.tableIndex === undefined) delete block.tableIndex;
    if (block.figureIndex === undefined) delete block.figureIndex;
    if (block.captionFor === undefined) delete block.captionFor;
  }

  const filename = metadata.filename ?? parsed.filename ?? "document";
  let title = metadata.title ?? parsed.title;
  if (title === undefined || title.trim().length === 0) {
    const firstH1 = blocks.find((block) => block.kind === "heading" && block.level === 1);
    const firstHeading = blocks.find((block) => block.kind === "heading");
    title = firstH1?.text ?? firstHeading?.text ?? deriveTitleFromFilename(filename);
  }
  title = collapseWhitespace(title);

  // Ensure every page used by a block/table/figure appears in the page map.
  const usedPages = new Set<number>();
  for (const page of parsed.pages) if (page.declared) usedPages.add(page.page);
  if (parsed.pages.length === 0 && (blocks.length > 0 || tables.length > 0 || figures.length > 0)) {
    usedPages.add(1);
  }
  for (const block of blocks) usedPages.add(block.page);
  for (const table of tables) usedPages.add(table.page);
  for (const figure of figures) usedPages.add(figure.page);
  for (const pageNumber of usedPages) {
    if (!pagesMeta.has(pageNumber)) {
      pagesMeta.set(pageNumber, { page: pageNumber, columnCount: 1 });
    }
  }
  const pages = [...pagesMeta.values()]
    .filter((page) => usedPages.has(page.page) || parsed.pages.some((bundle) => bundle.page === page.page && bundle.declared))
    .sort((left, right) => left.page - right.page)
    .map((page) => ({
      page: page.page,
      ...(page.width !== undefined ? { width: page.width } : {}),
      ...(page.height !== undefined ? { height: page.height } : {}),
      columnCount: page.columnCount,
    }));

  const sourceUri = metadata.sourceUri ?? parsed.sourceUri;
  return {
    schema: STRUCTURED_DOCUMENT_SCHEMA,
    title,
    filename,
    format: parsed.format,
    ...(sourceUri !== undefined ? { sourceUri } : {}),
    pages,
    blocks,
    tables,
    figures,
    stats: {
      blockCount: blocks.length,
      tableCount: tables.length,
      tableCellCount: tables.reduce((sum, table) => sum + table.cells.length, 0),
      figureCount: figures.length,
      headingCount: blocks.filter((block) => block.kind === "heading").length,
      pageCount: pages.length,
    },
  };
}

// ---------------------------------------------------------------------------
// Input resolution and extraction entry point
// ---------------------------------------------------------------------------

function rawContentString(obj: Record<string, unknown>): string | undefined {
  for (const key of ["content", "text", "markdown", "html"]) {
    const value = obj[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function looksLikeLayoutObject(obj: Record<string, unknown>): boolean {
  if (Array.isArray(obj.pages)) return true;
  if (Array.isArray(obj.blocks)) return true;
  if (Array.isArray(obj.tables) || Array.isArray(obj.figures)) return true;
  const format = recordString(obj, ["format"])?.toLowerCase();
  if (format === "pdf-layout") return true;
  if (format === "markdown" || format === "html" || format === "text") return true;
  return rawContentString(obj) !== undefined;
}

function looksLikeLayoutPageArray(value: unknown[]): boolean {
  if (value.length === 0) return true;
  return value.every((entry) => {
    if (!isRecord(entry)) return false;
    return (
      Array.isArray(entry.blocks) ||
      Array.isArray(entry.items) ||
      Array.isArray(entry.elements) ||
      Array.isArray(entry.lines) ||
      Array.isArray(entry.words) ||
      Array.isArray(entry.tables) ||
      Array.isArray(entry.figures) ||
      recordField(entry, ["page", "pageNumber", "number"]) !== undefined ||
      recordField(entry, ["bbox", "x", "y", "x0", "y0"]) !== undefined
    );
  });
}

function looksLikeHtmlString(text: string): boolean {
  const head = text.trimStart().slice(0, 2048);
  if (
    /^<(?:!doctype\s+html\b|html[\s>]|head[\s>]|body[\s>]|main[\s>]|article[\s>]|section[\s>]|div[\s>]|h[1-6][\s>]|p[\s>]|table[\s>]|figure[\s>]|ul[\s>]|ol[\s>]|pre[\s>]|blockquote[\s>]|img[\s>]|svg[\s>])/iu.test(
      head,
    )
  ) {
    return true;
  }
  return (
    /<\/?(?:html|body|table|figure|figcaption|h[1-6])\b/iu.test(head) && head.includes(">")
  );
}

function looksLikeMarkdownString(text: string): boolean {
  if (/\r?\n\s*\|?\s*:?-{3,}/u.test(text)) return true;
  if (/^\s{0,3}#{1,6}\s+/mu.test(text)) return true;
  if (/^\s*\|.*\|\s*$/mu.test(text)) return true;
  if (/!\[[^\]]*\]\([^)]+\)/u.test(text)) return true;
  if (/^\s*```/mu.test(text)) return true;
  if (/^\s*(?:[-*+]|\d+[.)])\s+/mu.test(text)) return true;
  if (/^\s*>\s?/mu.test(text)) return true;
  return false;
}

function mergeMetadata(
  parsed: ParsedRawSource,
  metadata: { title?: string; filename?: string; sourceUri?: string },
): ParsedRawSource {
  return {
    ...parsed,
    ...(metadata.title !== undefined ? { title: metadata.title } : {}),
    ...(metadata.filename !== undefined ? { filename: metadata.filename } : {}),
    ...(metadata.sourceUri !== undefined ? { sourceUri: metadata.sourceUri } : {}),
  };
}

function resolveStructuredInput(input: StructuredDocumentInput): ParsedRawSource {
  if (typeof input === "string") {
    const trimmed = input.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsedJson: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsedJson)) {
          if (looksLikeLayoutPageArray(parsedJson)) {
            return parseLayoutSource({ pages: parsedJson, format: "pdf-layout" });
          }
        } else if (isRecord(parsedJson) && looksLikeLayoutObject(parsedJson)) {
          return resolveStructuredInput(parsedJson as StructuredDocumentInputObject);
        }
      } catch {
        // Not JSON: fall through to text/Markdown/HTML detection.
      }
    }
    if (looksLikeHtmlString(input)) {
      return parseHtmlSource(input, createCounter());
    }
    const format = looksLikeMarkdownString(input) ? "markdown" : "text";
    return parseMarkdownSource(input, format, createCounter());
  }

  const obj = input as Record<string, unknown>;
  const metadataRecord = isRecord(obj.metadata) ? obj.metadata : {};
  const metadata = {
    title: recordString(obj, ["title"]) ?? recordString(metadataRecord, ["title"]),
    filename:
      recordString(obj, ["filename", "fileName", "name"]) ??
      recordString(metadataRecord, ["filename", "fileName"]),
    sourceUri:
      recordString(obj, ["sourceUri", "source_uri"]) ??
      recordString(metadataRecord, ["sourceUri", "source_uri"]),
  };
  const formatRaw = recordString(obj, ["format"])?.toLowerCase();
  const hasLayoutArrays =
    Array.isArray(obj.pages) || Array.isArray(obj.blocks) || Array.isArray(obj.tables) || Array.isArray(obj.figures);
  const content = rawContentString(obj);
  const html = typeof obj.html === "string" ? obj.html : undefined;
  const markdown = typeof obj.markdown === "string" ? obj.markdown : undefined;

  if (formatRaw === "pdf-layout" || hasLayoutArrays || (formatRaw === undefined || formatRaw === "auto") && content === undefined && html === undefined && markdown === undefined) {
    const parsed = parseLayoutSource(obj);
    return mergeMetadata(parsed, metadata);
  }
  if (formatRaw === "html" || (formatRaw === undefined || formatRaw === "auto") && html !== undefined) {
    const parsed = parseHtmlSource(html ?? content ?? "", createCounter());
    return mergeMetadata(parsed, metadata);
  }
  if (formatRaw === "markdown" || (formatRaw === undefined || formatRaw === "auto") && markdown !== undefined && content === undefined) {
    const parsed = parseMarkdownSource(markdown ?? content ?? "", "markdown", createCounter());
    return mergeMetadata(parsed, metadata);
  }
  if (formatRaw === "text") {
    const parsed = parseMarkdownSource(content ?? "", "text", createCounter());
    return mergeMetadata(parsed, metadata);
  }
  if (formatRaw === "markdown") {
    const parsed = parseMarkdownSource(content ?? "", "markdown", createCounter());
    return mergeMetadata(parsed, metadata);
  }
  if (content !== undefined) {
    if (looksLikeHtmlString(content)) {
      const parsed = parseHtmlSource(content, createCounter());
      return mergeMetadata(parsed, metadata);
    }
    const format = looksLikeMarkdownString(content) ? "markdown" : "text";
    const parsed = parseMarkdownSource(content, format, createCounter());
    return mergeMetadata(parsed, metadata);
  }
  const parsed = parseLayoutSource(obj);
  return mergeMetadata(parsed, metadata);
}

/**
 * Extract deterministic reading-order blocks, heading paths, structured
 * tables with per-cell coordinates and attributed figures from structured
 * text, Markdown, HTML or PDF-layout JSON.
 */
export function extractStructuredDocument(
  input: StructuredDocumentInput,
  options: StructuredExtractionOptions = {},
): StructuredDocument {
  // Strictly lazy/optional: extraction never invokes the visual embedder.
  void options.visualEmbedder;
  const parsed = resolveStructuredInput(input);
  return buildStructuredDocument(parsed);
}

// ---------------------------------------------------------------------------
// Verified table-cell and figure-bbox locators
// ---------------------------------------------------------------------------

/** Render a heading path as `h1 > h2 > h3`. */
export function formatHeadingPath(path: readonly string[]): string {
  return path.join(" > ");
}

export function isStructuredDocument(value: unknown): value is StructuredDocument {
  if (!isRecord(value)) return false;
  return (
    value.schema === STRUCTURED_DOCUMENT_SCHEMA &&
    Array.isArray(value.blocks) &&
    Array.isArray(value.tables) &&
    Array.isArray(value.figures) &&
    Array.isArray(value.pages)
  );
}

function ensureStructuredDocument(
  value: StructuredDocument | StructuredDocumentInput,
): StructuredDocument {
  return isStructuredDocument(value) ? value : extractStructuredDocument(value);
}

/**
 * Build a composite locator preserving BOTH the page and the exact cell or
 * figure tuple. Table-cell locators never degrade to a plain `page` kind.
 */
export function buildStructuredLocator(
  document: StructuredDocument | StructuredDocumentInput,
  target: StructuredLocatorTarget,
): StructuredLocator {
  const doc = ensureStructuredDocument(document);
  if (target.kind === "table_cell") {
    const table = doc.tables.find((entry) => entry.tableIndex === target.tableIndex);
    if (table === undefined) {
      throw new Error(`Unknown tableIndex ${target.tableIndex}`);
    }
    const cell = table.cells.find((entry) => entry.row === target.row && entry.col === target.col);
    if (cell === undefined) {
      throw new Error(
        `Unknown table cell (table ${target.tableIndex}, row ${target.row}, col ${target.col})`,
      );
    }
    const headerPath = cell.headerPath.slice();
    const header =
      headerPath.length > 0
        ? (headerPath[headerPath.length - 1] as string)
        : (table.headers[cell.col - 1] ?? "");
    return {
      kind: "table_cell",
      page: cell.page,
      tableIndex: table.tableIndex,
      row: cell.row,
      col: cell.col,
      header,
      headerPath,
      value: cell.rawValue,
      bbox: cloneBBox(cell.bbox),
      headingPath: cell.headingPath.slice(),
    };
  }
  if (target.kind === "figure_bbox") {
    const figure = doc.figures.find((entry) => entry.figureIndex === target.figureIndex);
    if (figure === undefined) {
      throw new Error(`Unknown figureIndex ${target.figureIndex}`);
    }
    return {
      kind: "figure_bbox",
      page: figure.page,
      figureIndex: figure.figureIndex,
      caption: figure.caption,
      labels: figure.labels.slice(),
      bbox: cloneBBox(figure.bbox),
      headingPath: figure.headingPath.slice(),
    };
  }
  const unknownTarget = target as { kind?: unknown };
  throw new Error(`Unknown structured locator target kind ${String(unknownTarget.kind)}`);
}

function readLocatorBBox(value: unknown): BBox | undefined {
  if (!isRecord(value)) return undefined;
  const x = readFiniteNumber(value.x);
  const y = readFiniteNumber(value.y);
  const width = readFiniteNumber(value.width);
  const height = readFiniteNumber(value.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined;
  }
  const bbox: BBox = { x, y, width, height };
  return isValidBBox(bbox) ? bbox : undefined;
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return undefined;
    out.push(entry);
  }
  return out;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Independently verify a structured locator against a stored structured
 * document or raw source input. Every coordinate, header, actual cell text
 * value, caption, label list and bbox is checked; tampered values fail with
 * stable reason codes.
 */
export function verifyStructuredLocator(
  locator: StructuredLocator,
  source: StructuredDocument | StructuredDocumentInput,
): StructuredLocatorVerification {
  const doc = ensureStructuredDocument(source);
  const reasons: string[] = [];
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  if (!isRecord(locator)) {
    return { verified: false, reasons: ["unknown_kind"] };
  }
  const kind = (locator as { kind?: unknown }).kind;

  if (kind === "table_cell") {
    const candidate = locator as unknown as Record<string, unknown>;
    const page = candidate.page;
    const pageValid = isPositiveInt(page);
    if (!pageValid) addReason("page_unverified");
    const tableIndex = candidate.tableIndex;
    let table: StructuredTable | undefined;
    if (!isNonNegativeInt(tableIndex)) {
      addReason("table_index_unverified");
    } else {
      table = doc.tables.find((entry) => entry.tableIndex === tableIndex);
      if (table === undefined) addReason("table_index_unverified");
    }
    if (pageValid && table === undefined && !doc.pages.some((entry) => entry.page === page)) {
      addReason("page_unverified");
    }
    if (table !== undefined) {
      if (pageValid && page !== table.page) addReason("page_mismatch");
      if (!isPositiveInt(candidate.row)) addReason("row_unverified");
      if (!isPositiveInt(candidate.col)) addReason("col_unverified");
      if (isPositiveInt(candidate.row) && isPositiveInt(candidate.col)) {
        const cell = table.cells.find(
          (entry) => entry.row === candidate.row && entry.col === candidate.col,
        );
        if (cell === undefined) {
          addReason("cell_coordinate_mismatch");
        } else {
          if (candidate.page !== cell.page) addReason("page_mismatch");
          const actualHeaderPath = cell.headerPath.slice();
          const actualHeader =
            actualHeaderPath.length > 0
              ? (actualHeaderPath[actualHeaderPath.length - 1] as string)
              : (table.headers[cell.col - 1] ?? "");
          const claimedHeader = candidate.header;
          if (typeof claimedHeader !== "string" || claimedHeader !== actualHeader) {
            addReason("header_mismatch");
          }
          const claimedHeaderPath = normalizeStringArray(candidate.headerPath);
          if (
            claimedHeaderPath === undefined ||
            !sameStringArray(claimedHeaderPath, actualHeaderPath)
          ) {
            addReason("header_path_mismatch");
          }
          const claimedValue = candidate.value;
          if (typeof claimedValue !== "string" || claimedValue !== cell.rawValue) {
            addReason("value_mismatch");
          }
          const claimedBBox = readLocatorBBox(candidate.bbox);
          if (claimedBBox === undefined) addReason("bbox_unverified");
          else if (!bboxesEqual(claimedBBox, cell.bbox)) addReason("bbox_mismatch");
          const claimedHeadingPath = normalizeStringArray(candidate.headingPath);
          if (
            claimedHeadingPath === undefined ||
            !sameStringArray(claimedHeadingPath, cell.headingPath)
          ) {
            addReason("heading_mismatch");
          }
        }
      }
    }
  } else if (kind === "figure_bbox") {
    const candidate = locator as unknown as Record<string, unknown>;
    const page = candidate.page;
    const pageValid = isPositiveInt(page);
    if (!pageValid) addReason("page_unverified");
    const figureIndex = candidate.figureIndex;
    let figure: StructuredFigure | undefined;
    if (!isNonNegativeInt(figureIndex)) {
      addReason("figure_index_unverified");
    } else {
      figure = doc.figures.find((entry) => entry.figureIndex === figureIndex);
      if (figure === undefined) addReason("figure_index_unverified");
    }
    if (pageValid && figure === undefined && !doc.pages.some((entry) => entry.page === page)) {
      addReason("page_unverified");
    }
    if (figure !== undefined) {
      if (pageValid && page !== figure.page) addReason("page_mismatch");
      if (candidate.page !== figure.page) addReason("page_mismatch");
      const claimedCaption = candidate.caption;
      if (typeof claimedCaption !== "string" || claimedCaption !== figure.caption) {
        addReason("caption_mismatch");
      }
      const claimedLabels = normalizeStringArray(candidate.labels);
      if (claimedLabels === undefined || !sameStringArray(claimedLabels, figure.labels)) {
        addReason("labels_mismatch");
      }
      const claimedBBox = readLocatorBBox(candidate.bbox);
      if (claimedBBox === undefined) addReason("bbox_unverified");
      else if (!bboxesEqual(claimedBBox, figure.bbox)) addReason("bbox_mismatch");
      const claimedHeadingPath = normalizeStringArray(candidate.headingPath);
      if (
        claimedHeadingPath === undefined ||
        !sameStringArray(claimedHeadingPath, figure.headingPath)
      ) {
        addReason("heading_mismatch");
      }
    }
  } else {
    addReason("unknown_kind");
  }
  return { verified: reasons.length === 0, reasons };
}
