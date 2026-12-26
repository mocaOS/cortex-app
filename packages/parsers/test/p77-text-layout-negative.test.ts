/**
 * Independent negative/failure controls for versioned text layout.
 *
 * These cases prove that:
 * 1. Duplicating a heading and paragraph is surfaced through
 *    duplicateHeadingsDetected and makes locateParagraphAcrossPages withhold
 *    the match as ambiguous instead of guessing one occurrence.
 * 2. Reordering adjacent columns changes columnIndex and readingOrderIndex for
 *    both paragraphs and changes their spanDigest, so positional layout is
 *    bound into the span digest rather than only its text.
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

const REVISION_HASH = "rev-p77-26-text-layout";

const DUPLICATED_HEADING = "# Scope";
const DUPLICATED_PARAGRAPH = "Notice period is fourteen days.";

function duplicatedHeadingPages(): LayoutPageInput[] {
  return [
    {
      pageNumber: 1,
      columns: [`${DUPLICATED_HEADING}\n\n${DUPLICATED_PARAGRAPH}`],
    },
    {
      pageNumber: 2,
      columns: [`${DUPLICATED_HEADING}\n\n${DUPLICATED_PARAGRAPH}`],
    },
  ];
}

function layoutForSinglePageColumns(
  columns: readonly string[],
): LayoutExtractionResult {
  return extractVersionedTextLayout({
    revisionHash: REVISION_HASH,
    pages: [{ pageNumber: 1, columns }],
  });
}

function findSpanByText(
  layout: LayoutExtractionResult,
  text: string,
): LayoutParagraphSpan {
  const span = layout.spans.find((candidate) => candidate.text.includes(text));
  if (!span) {
    throw new Error(`Expected a span containing ${JSON.stringify(text)}`);
  }
  return span;
}

describe("p77-text-layout negative controls", () => {
  test("duplicating a heading and paragraph records duplicate headings and withholds the locator", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION_HASH,
      pages: duplicatedHeadingPages(),
    });

    expect(layout.schema).toBe(P77_TEXT_LAYOUT_SCHEMA);
    expect(layout.revisionHash).toBe(REVISION_HASH);
    expect(layout.duplicateHeadingsDetected.length).toBeGreaterThanOrEqual(1);
    expect(layout.spans.length).toBeGreaterThanOrEqual(2);

    const result: ParagraphLocateResult = locateParagraphAcrossPages(
      layout,
      DUPLICATED_PARAGRAPH,
    );

    expect(result.found).toBe(false);
    expect(result.ambiguous).toBe(true);
    expect(result.span).toBeNull();
    expect(result.reason).toBe("ambiguous_duplicate");
    expect(result.matchingSpanIds.length).toBeGreaterThanOrEqual(2);
  });

  test("reordering adjacent columns changes columnIndex, readingOrderIndex and spanDigest", () => {
    const left = "# Left\n\nAlpha paragraph text.";
    const right = "# Right\n\nBeta paragraph text.";

    const initial = layoutForSinglePageColumns([left, right]);
    const reordered = layoutForSinglePageColumns([right, left]);

    const initialAlpha = findSpanByText(initial, "Alpha paragraph text.");
    const reorderedAlpha = findSpanByText(reordered, "Alpha paragraph text.");
    const initialBeta = findSpanByText(initial, "Beta paragraph text.");
    const reorderedBeta = findSpanByText(reordered, "Beta paragraph text.");

    expect(initialAlpha.columnIndex).toBe(0);
    expect(initialBeta.columnIndex).toBe(1);
    expect(reorderedAlpha.columnIndex).toBe(1);
    expect(reorderedBeta.columnIndex).toBe(0);

    expect(reorderedAlpha.columnIndex).not.toBe(initialAlpha.columnIndex);
    expect(reorderedBeta.columnIndex).not.toBe(initialBeta.columnIndex);

    expect(reorderedAlpha.readingOrderIndex).not.toBe(
      initialAlpha.readingOrderIndex,
    );
    expect(reorderedBeta.readingOrderIndex).not.toBe(
      initialBeta.readingOrderIndex,
    );

    expect(reorderedAlpha.spanDigest).not.toBe(initialAlpha.spanDigest);
    expect(reorderedBeta.spanDigest).not.toBe(initialBeta.spanDigest);
    expect(initialAlpha.spanDigest).not.toBe(initialBeta.spanDigest);
  });
});
