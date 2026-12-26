import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  P77_TEXT_LAYOUT_SCHEMA,
  extractVersionedTextLayout,
  locateParagraphAcrossPages,
  type LayoutParagraphSpan,
} from "../src/p77-text-layout.ts";

const REVISION = "rev-text-layout-1";

function expectedDigest(span: LayoutParagraphSpan): string {
  const payload = {
    revisionHash: span.revisionHash,
    pageStart: span.pageStart,
    pageEnd: span.pageEnd,
    columnIndex: span.columnIndex,
    readingOrderIndex: span.readingOrderIndex,
    headingPath: span.headingPath,
    headingOccurrence: span.headingOccurrence,
    text: span.text,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

describe("extractVersionedTextLayout", () => {
  test("emits schema, revision and deterministic reading order across sorted pages and columns", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        {
          pageNumber: 2,
          columns: ["# Chapter Two\n\nLater text.", "## Sidebar\n\nSide note."],
        },
        {
          pageNumber: 1,
          columns: ["# Chapter One\n\nOpening text.", "## Aside\n\nColumn two text."],
        },
      ],
    });

    expect(layout.schema).toBe(P77_TEXT_LAYOUT_SCHEMA);
    expect(layout.revisionHash).toBe(REVISION);
    expect(layout.spans.map((span) => span.text)).toEqual([
      "Opening text.",
      "Column two text.",
      "Later text.",
      "Side note.",
    ]);
    expect(layout.spans.map((span) => span.columnIndex)).toEqual([0, 1, 0, 1]);
    expect(layout.spans.map((span) => span.pageStart)).toEqual([1, 1, 2, 2]);
    expect(layout.spans.map((span) => span.readingOrderIndex)).toEqual([0, 1, 2, 3]);
    expect(layout.spans[0]?.headingPath).toEqual(["Chapter One"]);
    expect(layout.spans[1]?.headingPath).toEqual(["Chapter One", "Aside"]);
    expect(layout.spans[2]?.headingPath).toEqual(["Chapter Two"]);
    expect(layout.spans[3]?.headingPath).toEqual(["Chapter Two", "Sidebar"]);
  });

  test("inherits heading paths across page breaks", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        { pageNumber: 1, columns: ["# Methods\n\nFirst paragraph."] },
        { pageNumber: 2, columns: ["## Setup\n\nSecond paragraph."] },
      ],
    });

    expect(layout.spans[0]?.headingPath).toEqual(["Methods"]);
    expect(layout.spans[1]?.headingPath).toEqual(["Methods", "Setup"]);
    expect(layout.spans[1]?.headingOccurrence).toBe(1);
  });

  test("tracks heading occurrence and reports duplicate headings", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        {
          pageNumber: 1,
          columns: ["# Notes\n\nFirst note.\n\n# Notes\n\nSecond note."],
        },
        {
          pageNumber: 2,
          columns: ["## Detail\n\nDetail one.\n\n## Detail\n\nDetail two."],
        },
      ],
    });

    expect(layout.spans.map((span) => span.headingOccurrence)).toEqual([1, 2, 1, 2]);
    expect(layout.duplicateHeadingsDetected).toEqual(["Notes", "Notes > Detail"]);
  });

  test("merges a paragraph split across a page boundary", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        {
          pageNumber: 1,
          columns: ["# Findings\n\nThe quick brown fox jumps over"],
        },
        {
          pageNumber: 2,
          columns: ["the lazy dog."],
        },
      ],
    });

    expect(layout.spans).toHaveLength(1);
    const span = layout.spans[0];
    expect(span?.text).toBe("The quick brown fox jumps over the lazy dog.");
    expect(span?.pageStart).toBe(1);
    expect(span?.pageEnd).toBe(2);
    expect(span?.columnIndex).toBe(0);
    expect(span?.headingPath).toEqual(["Findings"]);
    expect(span?.headingOccurrence).toBe(1);
    expect(span?.readingOrderIndex).toBe(0);
  });

  test("does not merge when prior paragraph has terminal punctuation or next page opens with a heading", () => {
    const withPunctuation = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        { pageNumber: 1, columns: ["Complete sentence."] },
        { pageNumber: 2, columns: ["Next page paragraph."] },
      ],
    });
    expect(withPunctuation.spans).toHaveLength(2);
    expect(withPunctuation.spans[0]?.pageEnd).toBe(1);

    const withHeading = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        { pageNumber: 1, columns: ["Trailing clause without stop"] },
        { pageNumber: 2, columns: ["## Continued\n\nHeading interrupts."] },
      ],
    });
    expect(withHeading.spans).toHaveLength(2);
    expect(withHeading.spans[0]?.text).toBe("Trailing clause without stop");
    expect(withHeading.spans[0]?.pageEnd).toBe(1);
    expect(withHeading.spans[1]?.pageStart).toBe(2);
  });

  test("computes deterministic span ids and sha256 digests over the documented fields", () => {
    const input = {
      revisionHash: REVISION,
      pages: [
        { pageNumber: 1, columns: ["# Intro\n\nAlpha paragraph."] },
        { pageNumber: 2, columns: ["Beta paragraph."] },
      ],
    };
    const first = extractVersionedTextLayout(input);
    const second = extractVersionedTextLayout(input);

    expect(first.spans.map((span) => span.spanId)).toEqual(second.spans.map((span) => span.spanId));
    expect(first.spans.map((span) => span.spanDigest)).toEqual(
      second.spans.map((span) => span.spanDigest),
    );
    for (const span of first.spans) {
      expect(span.spanDigest).toHaveLength(64);
      expect(span.spanDigest).toBe(expectedDigest(span));
      expect(span.spanId).toBe(`span-${span.spanDigest.slice(0, 16)}`);
    }
    expect(new Set(first.spans.map((span) => span.spanId)).size).toBe(first.spans.length);
  });
});

describe("locateParagraphAcrossPages", () => {
  test("returns exact_match when one span matches", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [{ pageNumber: 1, columns: ["# One\n\nAlpha paragraph."] }],
    });
    const result = locateParagraphAcrossPages(layout, "  Alpha   paragraph  ");
    expect(result.found).toBe(true);
    expect(result.ambiguous).toBe(false);
    expect(result.reason).toBe("exact_match");
    expect(result.span).toBe(layout.spans[0] ?? null);
    expect(result.matchingSpanIds).toEqual([layout.spans[0]?.spanId ?? ""]);
  });

  test("returns cross_page_match for a merged span", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        { pageNumber: 1, columns: ["A clause continues across"] },
        { pageNumber: 2, columns: ["the page boundary cleanly."] },
      ],
    });
    const result = locateParagraphAcrossPages(layout, "continues across the page boundary");
    expect(result.found).toBe(true);
    expect(result.ambiguous).toBe(false);
    expect(result.reason).toBe("cross_page_match");
    expect(result.span?.pageStart).toBe(1);
    expect(result.span?.pageEnd).toBe(2);
  });

  test("returns not_found for zero matches", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [{ pageNumber: 1, columns: ["Alpha paragraph."] }],
    });
    const result = locateParagraphAcrossPages(layout, "missing text");
    expect(result.found).toBe(false);
    expect(result.ambiguous).toBe(false);
    expect(result.span).toBeNull();
    expect(result.matchingSpanIds).toEqual([]);
    expect(result.reason).toBe("not_found");
  });

  test("returns ambiguous_duplicate for multiple matches and filters by headingPath", () => {
    const layout = extractVersionedTextLayout({
      revisionHash: REVISION,
      pages: [
        { pageNumber: 1, columns: ["# A\n\nRepeated phrase here."] },
        { pageNumber: 2, columns: ["# B\n\nRepeated phrase here."] },
      ],
    });

    const ambiguous = locateParagraphAcrossPages(layout, "Repeated phrase");
    expect(ambiguous.found).toBe(false);
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.span).toBeNull();
    expect(ambiguous.reason).toBe("ambiguous_duplicate");
    expect(ambiguous.matchingSpanIds).toEqual(layout.spans.map((span) => span.spanId));

    const filtered = locateParagraphAcrossPages(layout, "Repeated phrase", {
      headingPath: ["B"],
    });
    expect(filtered.found).toBe(true);
    expect(filtered.ambiguous).toBe(false);
    expect(filtered.reason).toBe("exact_match");
    expect(filtered.span?.headingPath).toEqual(["B"]);
    expect(filtered.matchingSpanIds).toEqual([layout.spans[1]?.spanId ?? ""]);

    const wrongHeading = locateParagraphAcrossPages(layout, "Repeated phrase", {
      headingPath: ["C"],
    });
    expect(wrongHeading.reason).toBe("not_found");
  });
});
