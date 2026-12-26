/**
 * Independent positive control for the p77 text-layout contract.
 *
 * Builds a multi-page layout in which one paragraph is split across pages 1
 * and 2 beneath headings declared on page 1, then locates that exact paragraph
 * and checks the cross-page span coordinates and inherited heading path.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_TEXT_LAYOUT_SCHEMA,
  extractVersionedTextLayout,
  locateParagraphAcrossPages,
  type LayoutExtractionResult,
  type LayoutPageInput,
  type LayoutParagraphSpan,
  type ParagraphLocateResult,
} from "../src/p77-text-layout.ts";

const REVISION_HASH = "rev-p77-text-layout-positive";
const PARAGRAPH_BEFORE_BREAK =
  "The audit log entry must be retained for seven years and the retention clock";
const PARAGRAPH_AFTER_BREAK =
  "restarts whenever a legal hold is lifted.";
const FULL_PARAGRAPH = `${PARAGRAPH_BEFORE_BREAK} ${PARAGRAPH_AFTER_BREAK}`;
const INHERITED_HEADING_PATH = ["Records Governance", "Retention Schedule"];

const MULTI_PAGE_LAYOUT: readonly LayoutPageInput[] = [
  {
    pageNumber: 1,
    columns: [
      [
        "# Records Governance",
        "",
        "## Retention Schedule",
        "",
        "The audit log entry must be retained for seven years and the retention clock",
      ].join("\n"),
    ],
  },
  {
    pageNumber: 2,
    columns: [PARAGRAPH_AFTER_BREAK],
  },
];

describe("p77 text layout independent positive control", () => {
  test("extracts a paragraph split across pages 1 and 2 under its inherited heading", () => {
    const layout: LayoutExtractionResult = extractVersionedTextLayout({
      revisionHash: REVISION_HASH,
      pages: MULTI_PAGE_LAYOUT,
    });

    expect(layout.schema).toBe(P77_TEXT_LAYOUT_SCHEMA);
    expect(layout.schema).toBe("cortex/p77-text-layout@1");
    expect(layout.revisionHash).toBe(REVISION_HASH);
    expect(layout.spans).toHaveLength(1);

    const span = layout.spans[0] as LayoutParagraphSpan;
    expect(span.revisionHash).toBe(REVISION_HASH);
    expect(span.text).toBe(FULL_PARAGRAPH);
    expect(span.pageStart).toBe(1);
    expect(span.pageEnd).toBe(2);
    expect(span.columnIndex).toBe(0);
    expect(span.readingOrderIndex).toBe(0);
    expect(span.headingPath).toEqual(INHERITED_HEADING_PATH);
    expect(span.headingOccurrence).toBe(1);
    expect(typeof span.spanId).toBe("string");
    expect(span.spanId.length).toBeGreaterThan(0);
    expect(typeof span.spanDigest).toBe("string");
    expect(span.spanDigest.length).toBeGreaterThan(0);
  });

  test("locates the exact cross-page paragraph with inherited heading path and page span", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION_HASH,
      pages: MULTI_PAGE_LAYOUT,
    });
    const expectedSpan = layout.spans[0] as LayoutParagraphSpan;

    const result: ParagraphLocateResult = locateParagraphAcrossPages(
      layout,
      FULL_PARAGRAPH,
      { headingPath: INHERITED_HEADING_PATH },
    );

    expect(result.found).toBe(true);
    expect(result.ambiguous).toBe(false);
    expect(result.reason).toBe("cross_page_match");
    expect(result.span).not.toBeNull();
    expect(result.span?.spanId).toBe(expectedSpan.spanId);
    expect(result.span?.text).toBe(FULL_PARAGRAPH);
    expect(result.span?.pageStart).toBe(1);
    expect(result.span?.pageEnd).toBe(2);
    expect(result.span?.headingPath).toEqual(INHERITED_HEADING_PATH);
    expect(result.matchingSpanIds).toEqual([expectedSpan.spanId]);
  });
});
