/**
 * Independent positive control for span bindings across parent evidence and
 * page/row/media locators. No production helper is copied: offsets are
 * re-checked by slicing the original UTF-8 bytes and by string/code-point
 * slices.
 */

import { describe, expect, test } from "bun:test";

import {
  checkExcerptCoverage,
  findQuoteSpans,
  type QuoteSpan,
  type ReturnedExcerpt,
} from "../src/p52-spans.ts";
import { quoteWindows } from "../src/quote-windows.ts";
import {
  extractEvidenceLocator,
  verifyEvidenceLocator,
  type EvidenceLocator,
} from "../src/evidence-locator.ts";
import {
  buildVerifiedRevisionCitation,
  P77_REVISION_CITATIONS_SCHEMA,
} from "../src/p77-revision-citations.ts";

const SCOPE_ID = "scope:104-18-spans-positive";
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const PAGE_HASH = "a".repeat(64);
const ROW_HASH = "b".repeat(64);
const MEDIA_HASH = "c".repeat(64);
const IMAGE_SHA = "d".repeat(64);

const PAGE_EVIDENCE_ID = "ev-104-18-page";
const ROW_EVIDENCE_ID = "ev-104-18-row";
const MEDIA_EVIDENCE_ID = "ev-104-18-media";

const REPEATED_QUOTE = "Genehmigung 4 Stunden";
const OVERLAP_LEFT_QUOTE = "Prüfung: Genehmigung 4";
const ROW_QUOTE = "2 Stunden";
const MEDIA_QUOTE = "Freigabe 4 Stunden";

const PAGE_PARENT =
  "## Page 2\n## Genehmigung\n📄 Prüfung: Genehmigung 4 Stunden.\nWiederholung: Genehmigung 4 Stunden.\n";
const ROW_PARENT = [
  "## Forecast 2027",
  "| Item | Plan | Notes |",
  "| --- | --- | --- |",
  "| Prüfung | 4 Stunden | 😀 Zeile zwei |",
  "| Reserve | 2 Stunden | Zeile drei |",
  "",
].join("\n");
const MEDIA_PARENT =
  "## Page 4\n📷 Bildunterschrift: Freigabe 4 Stunden auf Folie vier.\n";

interface ReSlice {
  bytes: string;
  utf16: string;
  codePoints: string;
}

/** Independently re-slice one span from the original UTF-8 bytes. */
function reSliceSpan(content: string, span: QuoteSpan): ReSlice {
  const raw = Buffer.from(content, "utf8");
  expect(span.utf8ByteStart).toBe(
    UTF8_ENCODER.encode(content.slice(0, span.utf16Start)).byteLength,
  );
  expect(span.utf8ByteEnd).toBe(
    UTF8_ENCODER.encode(content.slice(0, span.utf16End)).byteLength,
  );
  expect(span.utf8ByteStart).toBeLessThan(span.utf8ByteEnd);
  const bytes = UTF8_DECODER.decode(
    raw.subarray(span.utf8ByteStart, span.utf8ByteEnd),
  );
  const utf16 = content.slice(span.utf16Start, span.utf16End);
  const codePoints = Array.from(content)
    .slice(span.codePointStart, span.codePointEnd)
    .join("");
  expect(bytes).toBe(utf16);
  expect(codePoints).toBe(utf16);
  return { bytes, utf16, codePoints };
}

function bindingKey(evidenceId: string, span: QuoteSpan): string {
  return `${evidenceId}:${span.utf8ByteStart}:${span.utf8ByteEnd}`;
}

interface LocatorCase {
  evidenceId: string;
  contentHash: string;
  content: string;
  quote: string;
  locator: EvidenceLocator;
  expectedKind: EvidenceLocator["kind"];
  expectedCoordinates: Record<string, unknown>;
}

function locatorCases(): LocatorCase[] {
  const pageLocator = extractEvidenceLocator({
    content: PAGE_PARENT,
    sourceUri: "docs://board/approval.pdf",
    contentHash: PAGE_HASH,
    metadata: { pageNumber: 2, section: "Genehmigung" },
  });
  const rowLocator = extractEvidenceLocator({
    content: ROW_PARENT,
    sourceUri: "docs://board/forecast.xlsx",
    contentHash: ROW_HASH,
    metadata: {
      sheet: "Forecast 2027",
      row: 3,
      column: "B",
      tableIndex: 0,
    },
  });
  const mediaLocator = extractEvidenceLocator({
    content: MEDIA_PARENT,
    sourceUri: "vision://docs/board/slide4.png#captions",
    contentHash: MEDIA_HASH,
    metadata: {
      imageSha256: IMAGE_SHA,
      mediaName: "slide4.png",
      parentSourceUri: "docs://board/deck.pdf",
      pageNumber: 4,
    },
  });
  return [
    {
      evidenceId: PAGE_EVIDENCE_ID,
      contentHash: PAGE_HASH,
      content: PAGE_PARENT,
      quote: REPEATED_QUOTE,
      locator: pageLocator,
      expectedKind: "page",
      expectedCoordinates: { page: 2, section: "Genehmigung" },
    },
    {
      evidenceId: ROW_EVIDENCE_ID,
      contentHash: ROW_HASH,
      content: ROW_PARENT,
      quote: ROW_QUOTE,
      locator: rowLocator,
      expectedKind: "table_cell",
      expectedCoordinates: {
        sheet: "Forecast 2027",
        row: 3,
        column: "B",
        cellRange: "B3",
      },
    },
    {
      evidenceId: MEDIA_EVIDENCE_ID,
      contentHash: MEDIA_HASH,
      content: MEDIA_PARENT,
      quote: MEDIA_QUOTE,
      locator: mediaLocator,
      expectedKind: "image",
      expectedCoordinates: {
        mediaName: "slide4.png",
        imageSha256: IMAGE_SHA,
        page: 4,
        derivedCaption: true,
      },
    },
  ];
}

describe("p104-18 span bindings positive control", () => {
  test("two distinct spans from the same parent keep distinct UTF-8 byte bindings, including repeated words and overlaps", () => {
    // Repeated identical words at different offsets in one parent.
    const repeated = findQuoteSpans(PAGE_PARENT, REPEATED_QUOTE);
    expect(repeated).toHaveLength(2);
    expect(repeated[0]?.occurrence).toBe(0);
    expect(repeated[1]?.occurrence).toBe(1);
    expect(repeated[0]?.utf16Start).toBe(PAGE_PARENT.indexOf(REPEATED_QUOTE));
    expect(repeated[1]?.utf16Start).toBe(PAGE_PARENT.lastIndexOf(REPEATED_QUOTE));
    expect(repeated[0]?.utf8ByteStart).toBeGreaterThan(0);
    expect(repeated[1]?.utf8ByteStart).toBeGreaterThan(
      repeated[0]?.utf8ByteStart ?? -1,
    );
    expect(bindingKey(PAGE_EVIDENCE_ID, repeated[0]!)).not.toBe(
      bindingKey(PAGE_EVIDENCE_ID, repeated[1]!),
    );
    expect(reSliceSpan(PAGE_PARENT, repeated[0]!).bytes).toBe(REPEATED_QUOTE);
    expect(reSliceSpan(PAGE_PARENT, repeated[1]!).bytes).toBe(REPEATED_QUOTE);

    // Distinct overlapping spans from the same parent (the shared "Genehmigung 4"
    // characters belong to both quotes).
    const left = findQuoteSpans(PAGE_PARENT, OVERLAP_LEFT_QUOTE);
    const right = repeated;
    expect(left).toHaveLength(1);
    const leftSpan = left[0]!;
    const rightSpan = right[0]!;
    expect(leftSpan.utf8ByteStart).toBeLessThan(rightSpan.utf8ByteEnd);
    expect(rightSpan.utf8ByteStart).toBeLessThan(leftSpan.utf8ByteEnd);
    expect(reSliceSpan(PAGE_PARENT, leftSpan).bytes).toBe(OVERLAP_LEFT_QUOTE);
    expect(reSliceSpan(PAGE_PARENT, rightSpan).bytes).toBe(REPEATED_QUOTE);

    // Overlapping identical occurrences are all retained in ascending order.
    const overlapText = "😀 aaaa";
    const overlapSpans = findQuoteSpans(overlapText, "aa");
    expect(overlapSpans.map((span) => span.utf16Start)).toEqual([3, 4, 5]);
    expect(overlapSpans.map((span) => span.occurrence)).toEqual([0, 1, 2]);
    expect(new Set(overlapSpans.map((span) => span.utf8ByteStart)).size).toBe(3);
    for (const span of overlapSpans) {
      expect(reSliceSpan(overlapText, span).bytes).toBe("aa");
    }

    // Coverage reports both occurrences for the same requirement and covers
    // both overlapping distinct quotes against the same parent identity.
    const excerpt: ReturnedExcerpt = {
      id: PAGE_EVIDENCE_ID,
      scopeId: SCOPE_ID,
      contentHash: PAGE_HASH,
      content: PAGE_PARENT,
    };
    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "repeat",
          quote: REPEATED_QUOTE,
          scopeId: SCOPE_ID,
          evidenceId: PAGE_EVIDENCE_ID,
          contentHash: PAGE_HASH,
          sourceContent: PAGE_PARENT,
        },
        {
          id: "overlap-left",
          quote: OVERLAP_LEFT_QUOTE,
          scopeId: SCOPE_ID,
          evidenceId: PAGE_EVIDENCE_ID,
          contentHash: PAGE_HASH,
          sourceContent: PAGE_PARENT,
        },
      ],
      excerpts: [excerpt],
    });
    expect(coverage.ok).toBe(true);
    expect(coverage.demote).toBe(false);
    expect(coverage.coveredCount).toBe(2);
    const repeatRequirement = coverage.requirements[0]!;
    expect(repeatRequirement.matches).toHaveLength(2);
    expect(repeatRequirement.matches[0]?.occurrence).toBe(0);
    expect(repeatRequirement.matches[1]?.occurrence).toBe(1);
    expect(
      new Set(repeatRequirement.matches.map((match) => match.utf8ByteStart)).size,
    ).toBe(2);
    for (const match of repeatRequirement.matches) {
      expect(reSliceSpan(PAGE_PARENT, match).bytes).toBe(REPEATED_QUOTE);
    }
    const leftMatch = coverage.requirements[1]!.match!;
    const rightMatch = repeatRequirement.match!;
    expect(reSliceSpan(PAGE_PARENT, leftMatch).bytes).toBe(OVERLAP_LEFT_QUOTE);
    expect(reSliceSpan(PAGE_PARENT, rightMatch).bytes).toBe(REPEATED_QUOTE);
    expect(leftMatch.utf8ByteStart).toBeLessThan(rightMatch.utf8ByteEnd);
    expect(rightMatch.utf8ByteStart).toBeLessThan(leftMatch.utf8ByteEnd);
  });

  test("overlapping and separate spans package without losing independently re-sliceable bindings", () => {
    const text = "prefix 😀 alpha beta gamma tail";
    const alpha = findQuoteSpans(text, "alpha beta")[0]!;
    const beta = findQuoteSpans(text, "beta gamma")[0]!;
    const tail = findQuoteSpans(text, "tail")[0]!;
    expect(reSliceSpan(text, alpha).bytes).toBe("alpha beta");
    expect(reSliceSpan(text, beta).bytes).toBe("beta gamma");
    expect(reSliceSpan(text, tail).bytes).toBe("tail");
    expect(bindingKey("parent", alpha)).not.toBe(bindingKey("parent", beta));

    const alphaWindow = { start: alpha.utf16Start, end: alpha.utf16End };
    const betaWindow = { start: beta.utf16Start, end: beta.utf16End };
    const tailWindow = { start: tail.utf16Start, end: tail.utf16End };
    const overlappingBytes =
      Buffer.byteLength("alpha beta gamma", "utf8");
    const merged = quoteWindows(text, [alphaWindow, betaWindow], overlappingBytes);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.text).toBe("alpha beta gamma");
    const raw = Buffer.from(text, "utf8");
    const mergedByteStart = UTF8_ENCODER.encode(
      text.slice(0, merged[0]?.start ?? 0),
    ).byteLength;
    expect(
      UTF8_DECODER.decode(
        raw.subarray(
          mergedByteStart,
          mergedByteStart +
            Buffer.byteLength(merged[0]?.text ?? "", "utf8"),
        ),
      ),
    ).toBe("alpha beta gamma");
    expect(quoteWindows(text, [alphaWindow, betaWindow], overlappingBytes - 1)).toEqual([]);

    const separate = quoteWindows(
      text,
      [alphaWindow, tailWindow],
      64,
    );
    expect(separate.map((window) => window.text)).toEqual(["alpha beta", "tail"]);
    for (const window of separate) {
      const startByte = UTF8_ENCODER.encode(
        text.slice(0, window.start),
      ).byteLength;
      expect(
        UTF8_DECODER.decode(raw.subarray(startByte, startByte + Buffer.byteLength(window.text, "utf8"))),
      ).toBe(window.text);
      expect(text.slice(window.start, window.end)).toBe(window.text);
    }
  });

  test("page, row and media locators from multiple parents each keep distinct verifiable byte-bound quote citations", () => {
    const cases = locatorCases();
    const indexedBindings = new Set<string>();
    const indexedLocators = new Set<string>();

    for (const fixture of cases) {
      // Locator extraction and independent verification keep the source
      // specific coordinates without borrowing a sibling parent.
      expect(fixture.locator.kind).toBe(fixture.expectedKind);
      expect(fixture.locator.contentHash).toBe(fixture.contentHash);
      for (const [key, value] of Object.entries(fixture.expectedCoordinates)) {
        expect(fixture.locator[key as keyof EvidenceLocator]).toEqual(value as never);
      }
      const verification = verifyEvidenceLocator(fixture.locator, {
        content: fixture.content,
        contentHash: fixture.contentHash,
        sourceUri: fixture.locator.sourceUri,
        metadata: {
          ...(fixture.evidenceId === PAGE_EVIDENCE_ID
            ? { pageNumber: 2, section: "Genehmigung" }
            : {}),
          ...(fixture.evidenceId === ROW_EVIDENCE_ID
            ? { sheet: "Forecast 2027", row: 3, column: "B", tableIndex: 0 }
            : {}),
          ...(fixture.evidenceId === MEDIA_EVIDENCE_ID
            ? {
                imageSha256: IMAGE_SHA,
                mediaName: "slide4.png",
                pageNumber: 4,
              }
            : {}),
        },
      });
      expect(verification).toEqual({ verified: true, reasons: [] });

      // Each quote has a nonzero byte offset after multibyte text and
      // re-slices exactly from this parent's original UTF-8 bytes.
      const spans = findQuoteSpans(fixture.content, fixture.quote);
      expect(spans.length).toBeGreaterThanOrEqual(1);
      for (const span of spans) {
        expect(span.utf8ByteStart).toBeGreaterThan(0);
        const sliced = reSliceSpan(fixture.content, span);
        expect(sliced.bytes).toBe(fixture.quote);
        expect(sliced.utf16).toBe(fixture.quote);
        expect(sliced.codePoints).toBe(fixture.quote);
        const key = bindingKey(fixture.evidenceId, span);
        expect(indexedBindings.has(key)).toBe(false);
        indexedBindings.add(key);
      }
      const span = spans[0]!;

      // The revision citation carries the distinct locator and exact byte
      // window, and the live excerpt coverage gate resolves it to the same
      // parent and byte binding.
      const coordinates = {
        ...fixture.locator,
        byteUnit: "utf8",
        utf8ByteStart: span.utf8ByteStart,
        utf8ByteEnd: span.utf8ByteEnd,
      };
      const citation = buildVerifiedRevisionCitation({
        evidenceId: fixture.evidenceId,
        scopeId: SCOPE_ID,
        sourceId: fixture.locator.sourceUri ?? fixture.evidenceId,
        revisionHash: `rev-${fixture.contentHash.slice(0, 8)}`,
        activeRevisionHash: `rev-${fixture.contentHash.slice(0, 8)}`,
        withdrawn: false,
        quote: fixture.quote,
        coordinates,
        requestedVisualProcessing: fixture.expectedKind === "image",
        visualProcessingUsed: fixture.expectedKind === "image",
      });
      expect(citation.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
      expect(citation.valid).toBe(true);
      expect(citation.staleCurrentDetected).toBe(false);
      expect(citation.unrequestedVisualBlocked).toBe(false);
      expect(citation.reasons).toEqual([]);
      expect(citation.evidenceId).toBe(fixture.evidenceId);
      expect(citation.sourceId).toBe(fixture.locator.sourceUri ?? fixture.evidenceId);
      expect(citation.quote).toBe(fixture.quote);
      expect(citation.coordinates).toEqual(coordinates);

      const coverage = checkExcerptCoverage({
        requiredQuotes: [
          {
            id: `${fixture.evidenceId}:quote`,
            quote: fixture.quote,
            scopeId: SCOPE_ID,
            evidenceId: fixture.evidenceId,
            contentHash: fixture.contentHash,
            sourceContent: fixture.content,
          },
        ],
        excerpts: [
          {
            id: fixture.evidenceId,
            scopeId: SCOPE_ID,
            contentHash: fixture.contentHash,
            content: fixture.content,
          },
        ],
      });
      expect(coverage.ok).toBe(true);
      expect(coverage.coveredCount).toBe(1);
      const match = coverage.requirements[0]?.match;
      expect(match?.evidenceId).toBe(fixture.evidenceId);
      expect(match?.scopeId).toBe(SCOPE_ID);
      expect(match?.contentHash).toBe(fixture.contentHash);
      expect(match?.utf8ByteStart).toBe(span.utf8ByteStart);
      expect(match?.utf8ByteEnd).toBe(span.utf8ByteEnd);
      expect(reSliceSpan(fixture.content, match!).bytes).toBe(fixture.quote);

      // A stale revision withholds the quote but keeps the distinct locator
      // coordinates so the caller can see which parent was checked.
      const stale = buildVerifiedRevisionCitation({
        evidenceId: fixture.evidenceId,
        scopeId: SCOPE_ID,
        sourceId: fixture.locator.sourceUri ?? fixture.evidenceId,
        revisionHash: `rev-${fixture.contentHash.slice(0, 8)}`,
        activeRevisionHash: `rev-newer-${fixture.contentHash.slice(0, 8)}`,
        withdrawn: false,
        quote: fixture.quote,
        coordinates,
        requestedVisualProcessing: fixture.expectedKind === "image",
        visualProcessingUsed: fixture.expectedKind === "image",
      });
      expect(stale.valid).toBe(false);
      expect(stale.staleCurrentDetected).toBe(true);
      expect(stale.quote).toBeNull();
      expect(stale.reasons).toEqual(["stale_revision"]);
      expect(stale.coordinates).toEqual(coordinates);

      const locatorSignature = JSON.stringify({
        kind: fixture.locator.kind,
        page: fixture.locator.page,
        sheet: fixture.locator.sheet,
        row: fixture.locator.row,
        column: fixture.locator.column,
        mediaName: fixture.locator.mediaName,
        imageSha256: fixture.locator.imageSha256,
      });
      expect(indexedLocators.has(locatorSignature)).toBe(false);
      indexedLocators.add(locatorSignature);
    }

    // All three parents are separate bindings and all three locators remain
    // distinct: page, row/cell and image/media.
    expect(cases).toHaveLength(3);
    expect(indexedBindings.size).toBeGreaterThanOrEqual(4);
    expect(indexedLocators.size).toBe(3);
    expect(new Set(cases.map((fixture) => fixture.locator.kind))).toEqual(
      new Set(["page", "table_cell", "image"]),
    );
    expect(cases[0]?.locator.page).toBe(2);
    expect(cases[1]?.locator.row).toBe(3);
    expect(cases[1]?.locator.column).toBe("B");
    expect(cases[2]?.locator.mediaName).toBe("slide4.png");
    expect(cases[2]?.locator.imageSha256).toBe(IMAGE_SHA);
    expect(cases[2]?.locator.derivedCaption).toBe(true);
  });
});
