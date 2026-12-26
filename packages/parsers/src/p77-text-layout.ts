/**
 * Versioned structural text layout extraction and paragraph location.
 *
 * Pages are read in ascending `pageNumber` order and, within each page,
 * columns left-to-right. Markdown headings (`#`, `##`, `###`) define an
 * inherited `headingPath` that carries across page breaks. Paragraphs split
 * across a page boundary are merged when the prior page ends without terminal
 * punctuation and the next page opens with a continuation paragraph.
 */

import { createHash } from "node:crypto";

export const P77_TEXT_LAYOUT_SCHEMA = "cortex/p77-text-layout@1" as const;

export interface LayoutPageInput {
  pageNumber: number;
  columns: readonly string[];
}

export interface LayoutParagraphSpan {
  spanId: string;
  revisionHash: string;
  pageStart: number;
  pageEnd: number;
  columnIndex: number;
  readingOrderIndex: number;
  headingPath: string[];
  headingOccurrence: number;
  text: string;
  spanDigest: string;
}

export interface LayoutExtractionResult {
  schema: typeof P77_TEXT_LAYOUT_SCHEMA;
  revisionHash: string;
  spans: LayoutParagraphSpan[];
  duplicateHeadingsDetected: string[];
}

export interface ParagraphLocateResult {
  found: boolean;
  ambiguous: boolean;
  span: LayoutParagraphSpan | null;
  matchingSpanIds: string[];
  reason: "exact_match" | "cross_page_match" | "ambiguous_duplicate" | "not_found";
}

type ParsedBlock =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string };

interface WorkingSpan {
  revisionHash: string;
  pageStart: number;
  pageEnd: number;
  columnIndex: number;
  headingPath: string[];
  headingOccurrence: number;
  text: string;
}

interface HeadingFrame {
  level: number;
  text: string;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function parseColumn(content: string): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  const lines = content.split(/\r?\n/);
  let paragraphLines: string[] = [];

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return;
    const text = collapseWhitespace(paragraphLines.join(" "));
    paragraphLines = [];
    if (text.length > 0) blocks.push({ kind: "paragraph", text });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      flushParagraph();
      continue;
    }
    const headingMatch = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      flushParagraph();
      const hashes = headingMatch[1] ?? "";
      const headingText = collapseWhitespace(headingMatch[2] ?? "");
      if (headingText.length > 0) {
        blocks.push({ kind: "heading", level: hashes.length, text: headingText });
      }
      continue;
    }
    paragraphLines.push(line);
  }
  flushParagraph();
  return blocks;
}

function headingKey(path: readonly string[]): string {
  return path.join(" > ");
}

function endsWithTerminalPunctuation(text: string): boolean {
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) return false;
  const last = trimmed[trimmed.length - 1] ?? "";
  return last === "." || last === "!" || last === "?";
}

function computeSpanDigest(span: Omit<LayoutParagraphSpan, "spanId" | "spanDigest">): string {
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

export function extractVersionedTextLayout(input: {
  revisionHash: string;
  pages: readonly LayoutPageInput[];
}): LayoutExtractionResult {
  const { revisionHash, pages } = input;
  const sortedPages = [...pages].sort((a, b) => a.pageNumber - b.pageNumber);

  const headingStack: HeadingFrame[] = [];
  const headingCounts = new Map<string, number>();
  const duplicateHeadingsDetected: string[] = [];
  const duplicateSet = new Set<string>();
  const workingSpans: WorkingSpan[] = [];

  let lastSpan: WorkingSpan | null = null;
  let lastSpanEndedPage = false;
  let lastSpanWasParagraph = false;
  let pendingPageBoundary = false;

  for (const page of sortedPages) {
    let firstBlockOfPage = true;
    for (let columnIndex = 0; columnIndex < page.columns.length; columnIndex++) {
      const column = page.columns[columnIndex] ?? "";
      const blocks = parseColumn(column);
      for (const block of blocks) {
        if (block.kind === "heading") {
          while (headingStack.length > 0) {
            const top = headingStack[headingStack.length - 1];
            if (top && top.level >= block.level) headingStack.pop();
            else break;
          }
          headingStack.push({ level: block.level, text: block.text });
          const path = headingStack.map((frame) => frame.text);
          const key = headingKey(path);
          const nextCount = (headingCounts.get(key) ?? 0) + 1;
          headingCounts.set(key, nextCount);
          if (nextCount > 1 && !duplicateSet.has(key)) {
            duplicateSet.add(key);
            duplicateHeadingsDetected.push(key);
          }
          firstBlockOfPage = false;
          pendingPageBoundary = false;
          lastSpanWasParagraph = false;
          continue;
        }

        const currentHeadingPath = headingStack.map((frame) => frame.text);
        const currentKey = headingKey(currentHeadingPath);
        const headingOccurrence = headingCounts.get(currentKey) ?? 1;

        const canMerge =
          pendingPageBoundary &&
          lastSpan !== null &&
          lastSpanWasParagraph &&
          lastSpanEndedPage &&
          !endsWithTerminalPunctuation(lastSpan.text) &&
          firstBlockOfPage;

        if (canMerge && lastSpan) {
          lastSpan.text = `${lastSpan.text} ${block.text}`.trim();
          lastSpan.pageEnd = Math.max(lastSpan.pageEnd + 1, page.pageNumber);
          lastSpanEndedPage = true;
          firstBlockOfPage = false;
          pendingPageBoundary = false;
          continue;
        }

        const span: WorkingSpan = {
          revisionHash,
          pageStart: page.pageNumber,
          pageEnd: page.pageNumber,
          columnIndex,
          headingPath: [...currentHeadingPath],
          headingOccurrence,
          text: block.text,
        };
        workingSpans.push(span);
        lastSpan = span;
        lastSpanEndedPage = true;
        lastSpanWasParagraph = true;
        firstBlockOfPage = false;
        pendingPageBoundary = false;
      }
    }
    pendingPageBoundary = true;
  }

  const spans: LayoutParagraphSpan[] = workingSpans.map((working, readingOrderIndex) => {
    const base = {
      spanId: "",
      revisionHash: working.revisionHash,
      pageStart: working.pageStart,
      pageEnd: working.pageEnd,
      columnIndex: working.columnIndex,
      readingOrderIndex,
      headingPath: [...working.headingPath],
      headingOccurrence: working.headingOccurrence,
      text: working.text,
      spanDigest: "",
    };
    const spanDigest = computeSpanDigest({
      revisionHash: base.revisionHash,
      pageStart: base.pageStart,
      pageEnd: base.pageEnd,
      columnIndex: base.columnIndex,
      readingOrderIndex: base.readingOrderIndex,
      headingPath: base.headingPath,
      headingOccurrence: base.headingOccurrence,
      text: base.text,
    });
    base.spanDigest = spanDigest;
    base.spanId = `span-${spanDigest.slice(0, 16)}`;
    return base;
  });

  return {
    schema: P77_TEXT_LAYOUT_SCHEMA,
    revisionHash,
    spans,
    duplicateHeadingsDetected,
  };
}

function normalizeForMatch(value: string): string {
  return collapseWhitespace(value);
}

function sameHeadingPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function locateParagraphAcrossPages(
  layout: LayoutExtractionResult,
  queryText: string,
  options?: { headingPath?: readonly string[] },
): ParagraphLocateResult {
  const normalizedQuery = normalizeForMatch(queryText);
  if (normalizedQuery.length === 0) {
    return {
      found: false,
      ambiguous: false,
      span: null,
      matchingSpanIds: [],
      reason: "not_found",
    };
  }

  const headingFilter = options?.headingPath;
  const matches = layout.spans.filter((span) => {
    if (headingFilter && !sameHeadingPath(span.headingPath, headingFilter)) {
      return false;
    }
    return normalizeForMatch(span.text).includes(normalizedQuery);
  });

  const matchingSpanIds = matches.map((span) => span.spanId);

  if (matches.length === 0) {
    return {
      found: false,
      ambiguous: false,
      span: null,
      matchingSpanIds,
      reason: "not_found",
    };
  }

  if (matches.length >= 2) {
    return {
      found: false,
      ambiguous: true,
      span: null,
      matchingSpanIds,
      reason: "ambiguous_duplicate",
    };
  }

  const span = matches[0] ?? null;
  return {
    found: true,
    ambiguous: false,
    span,
    matchingSpanIds,
    reason: span && span.pageEnd > span.pageStart ? "cross_page_match" : "exact_match",
  };
}
