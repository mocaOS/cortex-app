/**
 * RFC-4180 CSV / TSV → GFM Markdown tables.
 *
 * Handles quoted fields, escaped quotes (`""`), CRLF, embedded newlines and a
 * UTF-8 BOM. Large tables are chunked with a repeated header row so each
 * Markdown table remains independently parseable by the chunker.
 */

import type { CsvParseResult } from "./types.ts";

export interface CsvOptions {
  /** Field delimiter. Defaults to `;` for TSV-like input, otherwise `,`. */
  delimiter?: string;
  /** Data rows per emitted table. Defaults to 500. */
  maxRowsPerTable?: number;
  /** Optional document title override. */
  title?: string;
}

function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/).slice(0, 10).join("\n");
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestScore = -1;
  for (const candidate of candidates) {
    const count = sample.split(candidate).length - 1;
    if (count > bestScore) {
      bestScore = count;
      best = candidate;
    }
  }
  return best;
}

/** Parse delimited text into a rectangular array of raw field strings. */
export function parseDelimited(text: string, delimiter = ","): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let index = 0;

  while (index < input.length) {
    const char = input[index] as string;
    if (inQuotes) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }
    if (char === '"' && field.trim().length === 0) {
      inQuotes = true;
      field = "";
      index += 1;
      continue;
    }
    if (char === delimiter) {
      row.push(field);
      field = "";
      index += 1;
      continue;
    }
    if (char === "\r") {
      if (input[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      index += 1;
      continue;
    }
    if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      index += 1;
      continue;
    }
    field += char;
    index += 1;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop a single trailing empty row produced by a final newline.
  while (rows.length > 0) {
    const last = rows[rows.length - 1] as string[];
    if (last.length === 1 && (last[0] as string).trim().length === 0) rows.pop();
    else break;
  }
  return rows;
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

/** Convert CSV/TSV text into one or more GFM tables. */
export function csvToMarkdown(text: string, options: CsvOptions = {}): CsvParseResult {
  const delimiter = options.delimiter ?? detectDelimiter(text);
  const rows = parseDelimited(text, delimiter);
  if (rows.length === 0) {
    return { title: options.title ?? "Empty table", markdown: "", rows: 0, columns: 0, tables: 0 };
  }

  const header = rows[0] as string[];
  const dataRows = rows.slice(1);
  const maxRows = Math.max(1, options.maxRowsPerTable ?? 500);
  const tables: string[] = [];
  for (let offset = 0; offset < dataRows.length; offset += maxRows) {
    tables.push(emitTable(header, dataRows.slice(offset, offset + maxRows)));
  }
  if (dataRows.length === 0) tables.push(emitTable(header, []));

  const title = options.title ?? (header.find((cell) => cell.trim().length > 0) ?? "Table").trim();
  const columns = Math.max(header.length, ...rows.map((row) => row.length));
  const headings = tables.map((table, index) =>
    tables.length > 1 ? `## ${title} (part ${index + 1})\n\n${table}` : table,
  );
  const markdown = `# ${title || "Table"}\n\n${headings.join("\n\n")}`;
  return { title: title || "Table", markdown, rows: dataRows.length, columns, tables: tables.length };
}
