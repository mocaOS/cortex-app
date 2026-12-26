/**
 * Deterministic document structure, verified composite locators and fielded
 * structural BM25.
 *
 * Pins:
 * 1. multi-column PDF-layout reading order (spatially sorted left-to-right,
 *    top-to-bottom) and hierarchical `h1 > h2 > h3` heading paths;
 * 2. Markdown/HTML/text structured extraction with per-cell
 *    `(page, tableIndex, row, col, headerPath, rawValue, bbox)` and figures
 *    with attributed captions/labels;
 * 3. composite `table_cell` locators retaining BOTH `page` and the exact cell
 *    tuple (no page-locator shadowing) plus `figure_bbox` locators;
 * 4. adversarial verification: tampered cell value (with unchanged numeric
 *    bounds), header, page, row/col, bbox, caption, labels and re-extracted
 *    source mismatches all fail closed with stable reasons;
 * 5. fielded structural BM25 weights/ranking and the lazy optional
 *    `VisualPageEmbedder` interface (never invoked by extraction), with zero
 *    env reads and no benchmark/competitor names in the source module.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  buildStructuredLocator,
  extractStructuredDocument,
  formatHeadingPath,
  isStructuredDocument,
  scoreStructuredDocumentFields,
  tokenizeStructuredFieldText,
  verifyStructuredLocator,
  type BBox,
  type PdfLayoutBlockInput,
  type StructuredDocument,
  type StructuredDocumentInputObject,
  type StructuredLocator,
  type VisualPageEmbedder,
} from "../src/p69-doc-structure.ts";

function boundingBox(x: number, y: number, width: number, height: number): BBox {
  return { x, y, width, height };
}

function assertValidBBox(bbox: BBox): void {
  expect(Number.isFinite(bbox.x)).toBe(true);
  expect(Number.isFinite(bbox.y)).toBe(true);
  expect(bbox.width).toBeGreaterThan(0);
  expect(bbox.height).toBeGreaterThan(0);
}

// ---------------------------------------------------------------------------
// 1. Multi-column reading order + heading hierarchy
// ---------------------------------------------------------------------------

const TWO_COLUMN_LAYOUT: StructuredDocumentInputObject = {
  format: "pdf-layout",
  title: "Annual Report 2027",
  filename: "annual-report-2027.pdf",
  pages: [
    {
      page: 1,
      width: 600,
      height: 800,
      blocks: [
        {
          type: "paragraph",
          text: "Right first.",
          bbox: boundingBox(320, 115, 240, 20),
        },
        {
          type: "paragraph",
          text: "Left first.",
          bbox: boundingBox(40, 115, 240, 20),
        },
        {
          type: "paragraph",
          text: "Footer note.",
          bbox: boundingBox(40, 760, 520, 20),
        },
        {
          type: "heading",
          level: 2,
          text: "Costs",
          bbox: boundingBox(320, 80, 240, 20),
        },
        {
          type: "heading",
          level: 2,
          text: "Revenue",
          bbox: boundingBox(40, 80, 240, 20),
        },
        {
          type: "heading",
          level: 1,
          text: "Annual Report",
          bbox: boundingBox(40, 20, 520, 30),
        },
        {
          type: "paragraph",
          text: "Right second.",
          bbox: boundingBox(320, 185, 240, 20),
        },
        {
          type: "paragraph",
          text: "Left second.",
          bbox: boundingBox(40, 150, 240, 20),
        },
        {
          type: "heading",
          level: 3,
          text: "Q4 Detail",
          bbox: boundingBox(320, 150, 240, 20),
        },
      ],
    },
  ],
};

describe("extractStructuredDocument — multi-column reading order and heading paths", () => {
  test("orders full-width heading, left column, right column, full-width footer", () => {
    const doc = extractStructuredDocument(TWO_COLUMN_LAYOUT);
    expect(doc.schema).toBe("cortex/structured-document@1");
    expect(isStructuredDocument(doc)).toBe(true);
    expect(doc.title).toBe("Annual Report 2027");
    expect(doc.filename).toBe("annual-report-2027.pdf");
    expect(doc.format).toBe("pdf-layout");

    expect(doc.blocks.map((block) => block.text)).toEqual([
      "Annual Report",
      "Revenue",
      "Left first.",
      "Left second.",
      "Costs",
      "Right first.",
      "Q4 Detail",
      "Right second.",
      "Footer note.",
    ]);
    expect(doc.blocks.map((block) => block.order)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    const byText = (text: string) => {
      const block = doc.blocks.find((entry) => entry.text === text);
      if (block === undefined) throw new Error(`missing block ${text}`);
      return block;
    };
    expect(byText("Revenue").headingPath).toEqual(["Annual Report", "Revenue"]);
    expect(byText("Left first.").headingPath).toEqual(["Annual Report", "Revenue"]);
    expect(byText("Left second.").headingPath).toEqual(["Annual Report", "Revenue"]);
    expect(byText("Costs").headingPath).toEqual(["Annual Report", "Costs"]);
    expect(byText("Right first.").headingPath).toEqual(["Annual Report", "Costs"]);
    expect(byText("Q4 Detail").headingPath).toEqual(["Annual Report", "Costs", "Q4 Detail"]);
    expect(byText("Right second.").headingPath).toEqual([
      "Annual Report",
      "Costs",
      "Q4 Detail",
    ]);
    expect(formatHeadingPath(byText("Right second.").headingPath)).toBe(
      "Annual Report > Costs > Q4 Detail",
    );

    expect(byText("Revenue").column).toBe(1);
    expect(byText("Left first.").column).toBe(1);
    expect(byText("Costs").column).toBe(2);
    expect(byText("Right second.").column).toBe(2);
    expect(doc.pages).toEqual([
      { page: 1, width: 600, height: 800, columnCount: 2 },
    ]);
    expect(doc.stats).toEqual({
      blockCount: 9,
      tableCount: 0,
      tableCellCount: 0,
      figureCount: 0,
      headingCount: 4,
      pageCount: 1,
    });
  });

  test("is deterministic and independent of shuffled input order", () => {
    const first = extractStructuredDocument(TWO_COLUMN_LAYOUT);
    const second = extractStructuredDocument(TWO_COLUMN_LAYOUT);
    expect(second).toEqual(first);

    const shuffled = structuredClone(TWO_COLUMN_LAYOUT);
    const blocks = shuffled.pages?.[0]?.blocks;
    if (blocks === undefined) throw new Error("fixture missing blocks");
    blocks.reverse();
    blocks.push(blocks.shift() as (typeof blocks)[number]);
    const reordered = extractStructuredDocument(shuffled);
    expect(reordered).toEqual(first);
  });

  test("splits word-level multi-column lines by horizontal gutters", () => {
    const doc = extractStructuredDocument({
      format: "pdf-layout",
      pages: [
        {
          page: 1,
          width: 600,
          height: 800,
          words: [
            { text: "Right", bbox: boundingBox(330, 100, 50, 10) },
            { text: "Left", bbox: boundingBox(40, 100, 40, 10) },
            { text: "second", bbox: boundingBox(85, 100, 60, 10) },
            { text: "column", bbox: boundingBox(385, 100, 60, 10) },
          ],
        },
      ],
    });
    expect(doc.blocks.map((block) => block.text)).toEqual([
      "Left second",
      "Right column",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 2. Markdown / HTML / text structured extraction
// ---------------------------------------------------------------------------

describe("extractStructuredDocument — Markdown, HTML and structured text", () => {
  test("extracts headings, pages, GFM table cells and figure captions from Markdown", () => {
    const markdown = [
      "# Policy",
      "",
      "## Approvals",
      "",
      "| Name | Limit |",
      "| --- | ---: |",
      "| Alice | 100 |",
      '| Bob \\| Jr | 250 |',
      "",
      "## Page 2",
      "",
      "## Exceptions",
      "",
      '![Quarterly revenue chart](chart.png "Q4")',
      "",
      "**Figure 1:** Revenue by region",
    ].join("\n");
    const doc = extractStructuredDocument(markdown);
    expect(doc.format).toBe("markdown");
    expect(doc.title).toBe("Policy");
    expect(doc.pages.map((page) => page.page)).toEqual([1, 2]);
    expect(doc.tables).toHaveLength(1);
    expect(doc.tables[0]?.page).toBe(1);
    expect(doc.tables[0]?.headingPath).toEqual(["Policy", "Approvals"]);
    expect(doc.tables[0]?.headers).toEqual(["Name", "Limit"]);
    expect(doc.tables[0]?.rows).toEqual([
      ["Alice", "100"],
      ['Bob | Jr', "250"],
    ]);
    expect(doc.tables[0]?.colCount).toBe(2);
    expect(doc.tables[0]?.rowCount).toBe(3);
    expect(doc.tables[0]?.cells).toHaveLength(6);

    const bobCell = doc.tables[0]?.cells.find((cell) => cell.row === 3 && cell.col === 1);
    expect(bobCell).toBeDefined();
    expect(bobCell).toMatchObject({
      page: 1,
      tableIndex: 0,
      row: 3,
      col: 1,
      headerPath: ["Name"],
      rawValue: "Bob | Jr",
      isHeader: false,
      headingPath: ["Policy", "Approvals"],
    });
    assertValidBBox(bobCell?.bbox as BBox);
    const limitCell = doc.tables[0]?.cells.find((cell) => cell.row === 2 && cell.col === 2);
    expect(limitCell).toMatchObject({
      page: 1,
      tableIndex: 0,
      row: 2,
      col: 2,
      headerPath: ["Limit"],
      rawValue: "100",
      isHeader: false,
    });

    expect(doc.figures).toHaveLength(1);
    const figure = doc.figures[0];
    expect(figure).toMatchObject({
      figureIndex: 0,
      page: 2,
      caption: "Figure 1: Revenue by region",
      labels: ["Quarterly revenue chart", "Q4"],
      source: "chart.png",
      headingPath: ["Policy", "Exceptions"],
      kind: "figure",
    });
    assertValidBBox(figure?.bbox as BBox);
    expect(doc.blocks.filter((block) => block.kind === "caption")).toHaveLength(0);
    expect(doc.blocks.filter((block) => block.kind === "figure")).toHaveLength(1);
    expect(doc.blocks.find((block) => block.kind === "figure")?.text).toBe(
      "Figure 1: Revenue by region",
    );
  });

  test("extracts HTML headings, tables with cell bboxes, figures and standalone captions", () => {
    const html = `<!doctype html>
<html>
  <head><title>Operations</title></head>
  <body>
    <h1>Operations</h1>
    <h2>Metrics</h2>
    <section data-page="2" data-page-width="600" data-page-height="800">
      <table data-bbox='{"x":10,"y":20,"width":300,"height":90}'>
        <caption>Table 1: Metrics</caption>
        <thead><tr><th>Metric</th><th>Value</th></tr></thead>
        <tbody>
          <tr>
            <td>Revenue</td>
            <td data-bbox='{"x":150,"y":50,"width":75,"height":20}'>120</td>
          </tr>
        </tbody>
      </table>
      <figure data-bbox='{"x":40,"y":150,"width":300,"height":120}' data-kind="chart">
        <img src="chart.png" alt="Sales by quarter">
        <figcaption>Figure 1: Sales</figcaption>
      </figure>
      <figure data-bbox='{"x":40,"y":300,"width":300,"height":120}'>
        <svg><text>Alpha</text><text>Beta</text></svg>
        <figcaption>Figure 2: SVG labels</figcaption>
      </figure>
      <img src="logo.png" alt="Quarterly logo">
      <p>Figure 3: Standalone logo</p>
    </section>
  </body>
</html>`;
    const doc = extractStructuredDocument(html);
    expect(doc.format).toBe("html");
    expect(doc.title).toBe("Operations");
    expect(doc.pages.map((page) => page.page)).toEqual([1, 2]);
    expect(doc.tables).toHaveLength(1);
    const table = doc.tables[0];
    expect(table).toMatchObject({
      tableIndex: 0,
      page: 2,
      headers: ["Metric", "Value"],
      rows: [["Revenue", "120"]],
      caption: "Table 1: Metrics",
      bbox: { x: 10, y: 20, width: 300, height: 90 },
    });
    expect(table?.headingPath).toEqual(["Operations", "Metrics"]);
    const valueCell = table?.cells.find((cell) => cell.row === 2 && cell.col === 2);
    expect(valueCell).toMatchObject({
      page: 2,
      tableIndex: 0,
      row: 2,
      col: 2,
      headerPath: ["Value"],
      rawValue: "120",
      bbox: { x: 150, y: 50, width: 75, height: 20 },
    });
    const metricCell = table?.cells.find((cell) => cell.row === 2 && cell.col === 1);
    expect(metricCell?.rawValue).toBe("Revenue");
    expect(metricCell?.headerPath).toEqual(["Metric"]);

    expect(doc.figures).toHaveLength(3);
    expect(doc.figures[0]).toMatchObject({
      figureIndex: 0,
      page: 2,
      caption: "Figure 1: Sales",
      labels: ["Sales by quarter"],
      source: "chart.png",
      kind: "chart",
      headingPath: ["Operations", "Metrics"],
    });
    expect(doc.figures[1]).toMatchObject({
      figureIndex: 1,
      page: 2,
      caption: "Figure 2: SVG labels",
      labels: ["Alpha", "Beta"],
      kind: "chart",
    });
    expect(doc.figures[2]).toMatchObject({
      figureIndex: 2,
      page: 2,
      caption: "Figure 3: Standalone logo",
      labels: ["Quarterly logo"],
      source: "logo.png",
      kind: "image",
    });
  });

  test("extracts structured text with form-feed pages", () => {
    const doc = extractStructuredDocument({
      format: "text",
      filename: "notes.txt",
      text: "First page prose.\n\fSecond page prose.",
    });
    expect(doc.format).toBe("text");
    expect(doc.title).toBe("notes");
    expect(doc.pages.map((page) => page.page)).toEqual([1, 2]);
    expect(doc.blocks.map((block) => [block.page, block.text])).toEqual([
      [1, "First page prose."],
      [2, "Second page prose."],
    ]);
  });

  test("preserves multi-level table header paths and derives deterministic cell bboxes", () => {
    const doc = extractStructuredDocument({
      format: "pdf-layout",
      pages: [
        {
          page: 1,
          width: 600,
          height: 800,
          blocks: [
            {
              type: "table",
              headerRows: [
                ["Revenue", "Revenue"],
                ["2026", "2027"],
              ],
              rows: [["100", "120"]],
              bbox: boundingBox(40, 80, 300, 90),
            },
          ],
        },
      ],
    });
    const table = doc.tables[0];
    expect(table?.headers).toEqual(["2026", "2027"]);
    expect(table?.headerRows).toEqual([
      ["Revenue", "Revenue"],
      ["2026", "2027"],
    ]);
    expect(table?.rows).toEqual([["100", "120"]]);
    const body2027 = table?.cells.find((cell) => cell.row === 3 && cell.col === 2);
    expect(body2027).toMatchObject({
      page: 1,
      tableIndex: 0,
      row: 3,
      col: 2,
      headerPath: ["Revenue", "2027"],
      rawValue: "120",
      isHeader: false,
    });
    expect(body2027?.bbox).toEqual({ x: 190, y: 140, width: 150, height: 30 });
  });
});

// ---------------------------------------------------------------------------
// 3. Composite locators: table_cell + figure_bbox surviving page metadata
// ---------------------------------------------------------------------------

const LOCATOR_LAYOUT: StructuredDocumentInputObject = {
  format: "pdf-layout",
  title: "Financials",
  filename: "financials.pdf",
  pages: [
    {
      page: 3,
      width: 600,
      height: 800,
      blocks: [
        {
          type: "heading",
          level: 1,
          text: "Financials",
          bbox: boundingBox(40, 20, 520, 30),
        },
        {
          type: "table",
          headers: ["Region", "Revenue"],
          rows: [
            ["Europe", "120"],
            ["Asia", "90"],
          ],
          bbox: boundingBox(40, 80, 520, 120),
          caption: "Table 1: Revenue by region",
        },
        {
          type: "figure",
          kind: "chart",
          labels: ["Q1", "Q2"],
          caption: "Figure 1: Revenue trend",
          bbox: boundingBox(40, 260, 520, 180),
        },
      ],
    },
  ],
};

describe("buildStructuredLocator — composite page + table_cell/figure_bbox", () => {
  test("table_cell locator retains page AND exact cell tuple without page shadowing", () => {
    const doc = extractStructuredDocument(LOCATOR_LAYOUT);
    const table = doc.tables[0];
    if (table === undefined) throw new Error("table missing");
    const actualCell = table.cells.find((cell) => cell.row === 2 && cell.col === 2);
    if (actualCell === undefined) throw new Error("cell missing");

    const locator = buildStructuredLocator(doc, {
      kind: "table_cell",
      tableIndex: 0,
      row: 2,
      col: 2,
    });
    if (locator.kind !== "table_cell") throw new Error("expected table_cell locator");
    expect(locator.kind).toBe("table_cell");
    expect(locator.kind).not.toBe("page");
    expect(locator).toEqual({
      kind: "table_cell",
      page: 3,
      tableIndex: 0,
      row: 2,
      col: 2,
      header: "Revenue",
      headerPath: ["Revenue"],
      value: "120",
      bbox: actualCell.bbox,
      headingPath: ["Financials"],
    });
    expect(locator.page).toBe(3);
    expect(verifyStructuredLocator(locator, doc)).toEqual({ verified: true, reasons: [] });
    // Verification also works by re-extracting the raw source input.
    expect(verifyStructuredLocator(locator, LOCATOR_LAYOUT)).toEqual({
      verified: true,
      reasons: [],
    });
  });

  test("figure_bbox locator preserves page, index, caption, labels and bbox", () => {
    const doc = extractStructuredDocument(LOCATOR_LAYOUT);
    const figure = doc.figures[0];
    if (figure === undefined) throw new Error("figure missing");
    const locator = buildStructuredLocator(doc, { kind: "figure_bbox", figureIndex: 0 });
    if (locator.kind !== "figure_bbox") throw new Error("expected figure_bbox locator");
    expect(locator).toEqual({
      kind: "figure_bbox",
      page: 3,
      figureIndex: 0,
      caption: "Figure 1: Revenue trend",
      labels: ["Q1", "Q2"],
      bbox: figure.bbox,
      headingPath: ["Financials"],
    });
    expect(verifyStructuredLocator(locator, doc)).toEqual({ verified: true, reasons: [] });
    expect(verifyStructuredLocator(locator, LOCATOR_LAYOUT)).toEqual({
      verified: true,
      reasons: [],
    });
  });

  test("fails clearly for unknown tables, cells and figures", () => {
    const doc = extractStructuredDocument(LOCATOR_LAYOUT);
    expect(() =>
      buildStructuredLocator(doc, { kind: "table_cell", tableIndex: 9, row: 2, col: 2 }),
    ).toThrow(/Unknown tableIndex/);
    expect(() =>
      buildStructuredLocator(doc, { kind: "table_cell", tableIndex: 0, row: 99, col: 1 }),
    ).toThrow(/Unknown table cell/);
    expect(() =>
      buildStructuredLocator(doc, { kind: "figure_bbox", figureIndex: 9 }),
    ).toThrow(/Unknown figureIndex/);
  });
});

// ---------------------------------------------------------------------------
// 4. Adversarial verification: actual cell value, headers, geometry, captions
// ---------------------------------------------------------------------------

describe("verifyStructuredLocator — adversarial tamper rejection", () => {
  test("rejects a tampered cell value even when page/row/col/bbox bounds are unchanged", () => {
    const doc = extractStructuredDocument(LOCATOR_LAYOUT);
    const locator = buildStructuredLocator(doc, {
      kind: "table_cell",
      tableIndex: 0,
      row: 2,
      col: 2,
    });
    if (locator.kind !== "table_cell") throw new Error("expected table_cell locator");
    expect(verifyStructuredLocator({ ...locator, value: "999" }, doc)).toEqual({
      verified: false,
      reasons: ["value_mismatch"],
    });
    expect(verifyStructuredLocator({ ...locator, value: "120.0" }, doc)).toEqual({
      verified: false,
      reasons: ["value_mismatch"],
    });
    expect(verifyStructuredLocator({ ...locator, value: " 120 " }, doc)).toEqual({
      verified: false,
      reasons: ["value_mismatch"],
    });
    // Re-extraction from a source whose actual cell text changed also rejects
    // the stale locator value even with identical numeric bounds.
    const changed = structuredClone(LOCATOR_LAYOUT);
    const changedBlocks = changed.pages?.[0]?.blocks as PdfLayoutBlockInput[] | undefined;
    const tableBlock = changedBlocks?.find((block) => block.type === "table");
    if (tableBlock === undefined) throw new Error("table block missing");
    tableBlock.rows = [
      ["Europe", "121"],
      ["Asia", "90"],
    ];
    expect(verifyStructuredLocator(locator, changed)).toEqual({
      verified: false,
      reasons: ["value_mismatch"],
    });
  });

  test("rejects tampered table header, page, coordinates, bbox and heading path", () => {
    const doc = extractStructuredDocument(LOCATOR_LAYOUT);
    const locator = buildStructuredLocator(doc, {
      kind: "table_cell",
      tableIndex: 0,
      row: 2,
      col: 2,
    });
    if (locator.kind !== "table_cell") throw new Error("expected table_cell locator");
    expect(verifyStructuredLocator({ ...locator, header: "Cost" }, doc).reasons).toEqual([
      "header_mismatch",
    ]);
    expect(verifyStructuredLocator({ ...locator, headerPath: ["Cost"] }, doc).reasons).toEqual([
      "header_path_mismatch",
    ]);
    expect(verifyStructuredLocator({ ...locator, page: 2 }, doc).reasons).toEqual([
      "page_mismatch",
    ]);
    expect(verifyStructuredLocator({ ...locator, row: 99 }, doc).reasons).toEqual([
      "cell_coordinate_mismatch",
    ]);
    expect(verifyStructuredLocator({ ...locator, col: 0 }, doc).reasons).toEqual([
      "col_unverified",
    ]);
    expect(
      verifyStructuredLocator({ ...locator, bbox: { ...locator.bbox, x: locator.bbox.x + 1 } }, doc)
        .reasons,
    ).toEqual(["bbox_mismatch"]);
    expect(
      verifyStructuredLocator({ ...locator, bbox: { ...locator.bbox, width: 0 } }, doc).reasons,
    ).toEqual(["bbox_unverified"]);
    expect(
      verifyStructuredLocator({ ...locator, headingPath: ["Financials", "Fraud"] }, doc).reasons,
    ).toEqual(["heading_mismatch"]);
    // Unknown table/figure/kind reasons.
    expect(verifyStructuredLocator({ ...locator, tableIndex: 7 }, doc).reasons).toContain(
      "table_index_unverified",
    );
    expect(
      verifyStructuredLocator({ ...locator, kind: "other" } as unknown as StructuredLocator, doc),
    ).toEqual({ verified: false, reasons: ["unknown_kind"] });
  });

  test("rejects tampered figure caption, labels, bbox, page and index", () => {
    const doc = extractStructuredDocument(LOCATOR_LAYOUT);
    const locator = buildStructuredLocator(doc, { kind: "figure_bbox", figureIndex: 0 });
    if (locator.kind !== "figure_bbox") throw new Error("expected figure_bbox locator");
    expect(verifyStructuredLocator({ ...locator, caption: "Figure 1: Cost trend" }, doc).reasons).toEqual([
      "caption_mismatch",
    ]);
    expect(verifyStructuredLocator({ ...locator, labels: ["Q1"] }, doc).reasons).toEqual([
      "labels_mismatch",
    ]);
    expect(
      verifyStructuredLocator({ ...locator, bbox: { ...locator.bbox, width: 520.5 } }, doc).reasons,
    ).toEqual(["bbox_mismatch"]);
    expect(verifyStructuredLocator({ ...locator, page: 2 }, doc).reasons).toEqual([
      "page_mismatch",
    ]);
    expect(verifyStructuredLocator({ ...locator, figureIndex: 9 }, doc).reasons).toEqual([
      "figure_index_unverified",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 5. Figure caption attribution and label absorption
// ---------------------------------------------------------------------------

describe("extractStructuredDocument — figure caption attribution", () => {
  test("attributes nearest captions and enclosed labels across two layout figures", () => {
    const layout: StructuredDocumentInputObject = {
      format: "pdf-layout",
      title: "Results",
      pages: [
        {
          page: 1,
          width: 600,
          height: 800,
          blocks: [
            {
              type: "paragraph",
              text: "Footer note.",
              bbox: boundingBox(40, 760, 520, 20),
            },
            {
              type: "paragraph",
              text: "Figure 2: Right trend",
              bbox: boundingBox(320, 230, 240, 18),
            },
            {
              type: "figure",
              kind: "chart",
              labels: ["Q3"],
              bbox: boundingBox(320, 100, 240, 120),
            },
            {
              type: "label",
              text: "Right label",
              bbox: boundingBox(330, 140, 40, 12),
            },
            {
              type: "paragraph",
              text: "Figure 1: Left trend",
              bbox: boundingBox(40, 230, 240, 18),
            },
            {
              type: "figure",
              kind: "chart",
              labels: ["Q1"],
              bbox: boundingBox(40, 100, 240, 120),
            },
            {
              type: "label",
              text: "Left label",
              bbox: boundingBox(50, 140, 40, 12),
            },
            {
              type: "heading",
              level: 1,
              text: "Results",
              bbox: boundingBox(40, 20, 520, 30),
            },
          ],
        },
      ],
    };
    const doc = extractStructuredDocument(layout);
    expect(doc.figures).toHaveLength(2);
    expect(doc.figures[0]).toMatchObject({
      figureIndex: 0,
      page: 1,
      caption: "Figure 1: Left trend",
      labels: ["Q1", "Left label"],
      headingPath: ["Results"],
      kind: "chart",
    });
    expect(doc.figures[1]).toMatchObject({
      figureIndex: 1,
      page: 1,
      caption: "Figure 2: Right trend",
      labels: ["Q3", "Right label"],
      headingPath: ["Results"],
      kind: "chart",
    });
    const figureBlocks = doc.blocks.filter((block) => block.kind === "figure");
    expect(figureBlocks.map((block) => [block.figureIndex, block.text])).toEqual([
      [0, "Figure 1: Left trend"],
      [1, "Figure 2: Right trend"],
    ]);
    const captionBlocks = doc.blocks.filter((block) => block.kind === "caption");
    expect(captionBlocks).toHaveLength(2);
    expect(captionBlocks.map((block) => [block.captionFor, block.text])).toEqual([
      [0, "Figure 1: Left trend"],
      [1, "Figure 2: Right trend"],
    ]);
    // Label blocks inside figure bboxes are absorbed into labels, not prose.
    expect(doc.blocks.some((block) => block.text === "Left label")).toBe(false);
    expect(doc.blocks.some((block) => block.text === "Right label")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. Fielded structural BM25
// ---------------------------------------------------------------------------

describe("scoreStructuredDocumentFields — fielded structural BM25", () => {
  const documents: Record<string, StructuredDocument> = {
    title: extractStructuredDocument({
      format: "pdf-layout",
      title: "Revenue",
      filename: "doc.pdf",
      pages: [{ page: 1, blocks: [{ type: "paragraph", text: "ordinary words" }] }],
    }),
    filename: extractStructuredDocument({
      format: "pdf-layout",
      title: "Neutral",
      filename: "revenue.pdf",
      pages: [{ page: 1, blocks: [{ type: "paragraph", text: "ordinary words" }] }],
    }),
    heading: extractStructuredDocument("# Neutral\n\n## Revenue\n\nordinary words"),
    tableHeader: extractStructuredDocument(
      "# Neutral\n\n| Revenue | Cost |\n| --- | --- |\n| x | y |",
    ),
    tableCell: extractStructuredDocument(
      "# Neutral\n\n| Region | Amount |\n| --- | --- |\n| Revenue | 120 |",
    ),
    figure: extractStructuredDocument(
      "# Neutral\n\n![pic](x.png)\n\nFigure 1: Revenue trend",
    ),
    body: extractStructuredDocument("# Neutral\n\nordinary words mention revenue here"),
  };

  test("reports per-field matches and ranks structural fields above body", () => {
    type FieldName = keyof typeof documents;
    type FieldResult = ReturnType<typeof scoreStructuredDocumentFields>;
    const docOf = (name: FieldName): StructuredDocument => {
      const doc = documents[name];
      if (doc === undefined) throw new Error(`missing document ${name}`);
      return doc;
    };
    const scoreOf = (name: FieldName): FieldResult =>
      scoreStructuredDocumentFields(docOf(name), "revenue");

    const expectations: Array<[FieldName, keyof FieldResult["fields"]]> = [
      ["title", "title"],
      ["filename", "filename"],
      ["heading", "headingPath"],
      ["tableHeader", "tableHeader"],
      ["tableCell", "tableCell"],
      ["figure", "figureCaption"],
      ["body", "body"],
    ];
    for (const [name, field] of expectations) {
      const result = scoreOf(name);
      expect(result.fields[field].score).toBeGreaterThan(0);
      expect(result.fields[field].matchedTerms).toEqual(["revenue"]);
      expect(result.matchedTerms).toEqual(["revenue"]);
      const fieldSum = Object.values(result.fields).reduce((sum, entry) => sum + entry.score, 0);
      expect(Math.abs(result.score - fieldSum)).toBeLessThan(1e-9);
      for (const otherField of Object.keys(result.fields) as Array<
        keyof FieldResult["fields"]
      >) {
        if (otherField !== field) expect(result.fields[otherField].score).toBe(0);
      }
    }

    // Structural field weighting: title > table header > heading/table cell >
    // figure caption > filename > body for this controlled fixture.
    expect(scoreOf("title").score).toBeGreaterThan(scoreOf("tableHeader").score);
    expect(scoreOf("tableHeader").score).toBeGreaterThan(scoreOf("tableCell").score);
    expect(scoreOf("tableCell").score).toBeGreaterThan(scoreOf("body").score);
    expect(scoreOf("heading").score).toBeGreaterThan(scoreOf("body").score);
    expect(scoreOf("figure").score).toBeGreaterThan(scoreOf("body").score);
    expect(scoreOf("filename").score).toBeGreaterThan(scoreOf("body").score);

    // Deterministic replay, empty/absent queries and custom field weights.
    expect(scoreStructuredDocumentFields(docOf("tableCell"), "revenue")).toEqual(
      scoreOf("tableCell"),
    );
    expect(scoreStructuredDocumentFields(docOf("title"), "").score).toBe(0);
    expect(scoreStructuredDocumentFields(docOf("title"), "zebra").score).toBe(0);
    expect(scoreStructuredDocumentFields(docOf("title"), "zebra").matchedTerms).toEqual([]);
    const cellBoosted = scoreStructuredDocumentFields(docOf("tableCell"), "revenue", {
      fieldWeights: { tableCell: 100 },
    });
    expect(cellBoosted.score).toBeGreaterThan(scoreOf("title").score);
  });

  test("tokenizes Unicode and diacritics deterministically", () => {
    expect(tokenizeStructuredFieldText("Müller, REVENUE-2027")).toEqual([
      "muller",
      "revenue",
      "2027",
    ]);
    const doc = extractStructuredDocument(
      "# Neutral\n\n| City | Value |\n| --- | --- |\n| Müller | 5 |",
    );
    const scored = scoreStructuredDocumentFields(doc, "muller");
    expect(scored.fields.tableCell.score).toBeGreaterThan(0);
    expect(scored.fields.tableCell.matchedTerms).toEqual(["muller"]);
  });
});

// ---------------------------------------------------------------------------
// 7. Lazy optional visual embedder + naming / environment hygiene
// ---------------------------------------------------------------------------

describe("VisualPageEmbedder — lazy optional visual interface and hygiene", () => {
  test("extraction never invokes an injected visual embedder", async () => {
    let calls = 0;
    const embedder: VisualPageEmbedder = {
      id: "test-visual-pages",
      dimensions: 3,
      isAvailable: () => true,
      async embedPage(input, options) {
        void options?.signal;
        calls += 1;
        return {
          page: input.page,
          vector: [0.25, 0.5, 0.75],
          modelId: "test-model",
          derivedCaption: true,
        };
      },
    };
    const doc = extractStructuredDocument("# Policy\n\nBody text.", {
      visualEmbedder: embedder,
    });
    expect(doc.blocks.length).toBeGreaterThan(0);
    expect(calls).toBe(0);
    expect(await embedder.isAvailable?.()).toBe(true);
    const embedding = await embedder.embedPage({
      page: 1,
      width: 600,
      height: 800,
      text: "Page text",
      imageUri: "page-1.png",
    });
    expect(calls).toBe(1);
    expect(embedding).toEqual({
      page: 1,
      vector: [0.25, 0.5, 0.75],
      modelId: "test-model",
      derivedCaption: true,
    });
  });

  test("source module reads zero environment variables and carries no benchmark names", () => {
    const source = readFileSync(
      new URL("../src/p69-doc-structure.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("process.env");
    expect(source).not.toContain("CORTEX_");
    for (const name of [
      "BEIR",
      "SciFact",
      "NFCorpus",
      "LongMemEval",
      "BRIGHT",
      "MultiHop-RAG",
      "ALCE",
    ]) {
      expect(source).not.toContain(name);
    }
  });
});
