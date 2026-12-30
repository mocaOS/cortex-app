import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  checkExcerptCoverage,
  findQuoteSpans,
  type QuoteSpan,
  type ReturnedExcerpt,
} from "../src/p52-spans.ts";
import {
  buildVerifiedRevisionCitation,
  type RevisionCitationInput,
} from "../src/p77-revision-citations.ts";

const ENCODER = new TextEncoder();
const FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isUtf8CodePointBoundary(bytes: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset > bytes.length) return false;
  if (offset === 0 || offset === bytes.length) return true;
  const byte = bytes[offset]!;
  return (byte & 0xc0) !== 0x80;
}

function assertSpanIsOnCodePointBoundaries(text: string, quote: string, span: QuoteSpan): void {
  const bytes = ENCODER.encode(text);
  expect(isUtf8CodePointBoundary(bytes, span.utf8ByteStart)).toBe(true);
  expect(isUtf8CodePointBoundary(bytes, span.utf8ByteEnd)).toBe(true);
  const decoded = FATAL_DECODER.decode(bytes.slice(span.utf8ByteStart, span.utf8ByteEnd));
  expect(decoded).toBe(quote);
  expect(text.slice(span.utf16Start, span.utf16End)).toBe(decoded);
}

function assertNoSpanSplitsCodePoint(text: string, quote: string): QuoteSpan[] {
  const spans = findQuoteSpans(text, quote);
  for (const span of spans) assertSpanIsOnCodePointBoundaries(text, quote, span);
  return spans;
}

describe("p104-26 UTF-8 span boundary negative controls", () => {
  const emoji = "📄";
  const text = `${emoji} Allowance: 4 hours`;
  const quote = "Allowance: 4 hours";
  const lowSurrogate = emoji[1]!;
  const highSurrogate = emoji[0]!;

  test("matched control: a quote after a 4-byte emoji or 3-byte CJK char yields aligned spans", () => {
    const emojiSpans = assertNoSpanSplitsCodePoint(text, quote);
    expect(emojiSpans).toHaveLength(1);
    expect(emojiSpans[0]?.utf8ByteStart).toBe(5);
    expect(emojiSpans[0]?.utf8ByteEnd).toBe(ENCODER.encode(text).length);
    expect(emojiSpans[0]?.utf16Start).toBe(emoji.length + 1);

    const cjkText = "中 Allowance: 4 hours";
    const cjkBytes = ENCODER.encode(cjkText);
    expect(Array.from(cjkBytes.slice(0, 3))).toEqual([0xe4, 0xb8, 0xad]);
    expect(isUtf8CodePointBoundary(cjkBytes, 1)).toBe(false);
    expect(isUtf8CodePointBoundary(cjkBytes, 2)).toBe(false);
    const cjkSpans = assertNoSpanSplitsCodePoint(cjkText, quote);
    expect(cjkSpans).toHaveLength(1);
    expect(cjkSpans[0]?.utf8ByteStart).toBe(4);
    const charSpans = assertNoSpanSplitsCodePoint("中中", "中");
    expect(charSpans.map((span) => [span.utf8ByteStart, span.utf8ByteEnd])).toEqual([
      [0, 3],
      [3, 6],
    ]);

    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "aligned",
          quote,
          scopeId: "scope-unicode",
          evidenceId: "ev-unicode",
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [{ id: "ev-unicode", scopeId: "scope-unicode", content: text }],
    });
    expect(coverage.ok).toBe(true);
    expect(coverage.requirements[0]?.covered).toBe(true);
  });

  test("counterexample: a quote starting on the low surrogate (mid-emoji) must be rejected", () => {
    const splitQuote = `${lowSurrogate} Allowance: 4 hours`;
    expect(text.slice(1)).toBe(splitQuote);
    const spans = assertNoSpanSplitsCodePoint(text, splitQuote);
    expect(spans).toHaveLength(0);

    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        { id: "split-start", quote: splitQuote, scopeId: "scope-emoji", evidenceId: "ev-emoji" },
      ],
      excerpts: [{ id: "ev-emoji", scopeId: "scope-emoji", content: text }],
    });
    expect(coverage.ok).toBe(false);
    expect(coverage.demote).toBe(true);
    expect(coverage.missing).toContain("split-start");
    expect(coverage.requirements[0]?.covered).toBe(false);
  });

  test("counterexample: a quote ending on the high surrogate (mid-emoji) must be rejected", () => {
    const splitQuote = highSurrogate;
    const spans = assertNoSpanSplitsCodePoint(text, splitQuote);
    expect(spans).toHaveLength(0);

    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        { id: "split-end", quote: splitQuote, scopeId: "scope-emoji", evidenceId: "ev-emoji" },
      ],
      excerpts: [{ id: "ev-emoji", scopeId: "scope-emoji", content: text }],
    });
    expect(coverage.ok).toBe(false);
    expect(coverage.demote).toBe(true);
    expect(coverage.requirements[0]?.covered).toBe(false);
  });
});

describe("p104-26 stale parent contentHash/revision negative controls", () => {
  const parentText = "Grant record v1: Allowance 4 hours. Approver: Alice.";
  const mutatedText = "Grant record v1: Allowance 4 hours. Approver: Mallory.";
  const quote = "Allowance 4 hours";
  const parentHash = sha256(parentText);
  const mutatedHash = sha256(mutatedText);

  test("matched control: fresh digest-bound parent and re-hashed mutated text both cover", () => {
    expect(parentHash).not.toBe(mutatedHash);
    const parentCoverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "parent",
          quote,
          scopeId: "scope-rev",
          evidenceId: "ev-rev",
          contentHash: parentHash,
          sourceContent: parentText,
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [
        { id: "ev-rev", scopeId: "scope-rev", contentHash: parentHash, content: parentText },
      ],
    });
    expect(parentCoverage.ok).toBe(true);
    expect(parentCoverage.requirements[0]?.covered).toBe(true);

    const rebasedCoverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "mutated-current",
          quote,
          scopeId: "scope-rev",
          evidenceId: "ev-rev",
          contentHash: mutatedHash,
          sourceContent: mutatedText,
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [
        { id: "ev-rev", scopeId: "scope-rev", contentHash: mutatedHash, content: mutatedText },
      ],
    });
    expect(rebasedCoverage.ok).toBe(true);
    expect(rebasedCoverage.requirements[0]?.covered).toBe(true);
  });

  test("counterexample: excerpt carrying stale parent contentHash over mutated text must withhold proof", () => {
    const stale: ReturnedExcerpt = {
      id: "ev-rev",
      scopeId: "scope-rev",
      contentHash: parentHash,
      content: mutatedText,
    };
    expect(sha256(stale.content)).toBe(mutatedHash);
    expect(stale.contentHash).toBe(parentHash);
    expect(stale.contentHash).not.toBe(sha256(stale.content));

    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "stale-parent",
          quote,
          scopeId: "scope-rev",
          evidenceId: "ev-rev",
          contentHash: parentHash,
          sourceContent: parentText,
          value: "4",
          unit: "hours",
        },
      ],
      excerpts: [stale],
    });
    expect(coverage.ok).toBe(false);
    expect(coverage.demote).toBe(true);
    expect(coverage.missing).toContain("stale-parent");
    expect(coverage.requirements[0]?.covered).toBe(false);
  });

  test("counterexample: stale revision citation withholds quote; fresh active revision returns it", () => {
    const base: RevisionCitationInput = {
      evidenceId: "ev-rev",
      scopeId: "scope-rev",
      sourceId: "source:grant",
      revisionHash: parentHash,
      activeRevisionHash: mutatedHash,
      quote,
      coordinates: { page: 1, line: 1 },
    };
    const stale = buildVerifiedRevisionCitation(base);
    expect(stale.valid).toBe(false);
    expect(stale.staleCurrentDetected).toBe(true);
    expect(stale.quote).toBeNull();
    expect(stale.reasons).toContain("stale_revision");

    const fresh = buildVerifiedRevisionCitation({ ...base, revisionHash: mutatedHash });
    expect(fresh.valid).toBe(true);
    expect(fresh.staleCurrentDetected).toBe(false);
    expect(fresh.quote).toBe(quote);
  });

  test("field-level stale contentHash mismatch still withholds", () => {
    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        { id: "field-stale", quote, scopeId: "scope-rev", evidenceId: "ev-rev", contentHash: parentHash },
      ],
      excerpts: [
        { id: "ev-rev", scopeId: "scope-rev", contentHash: mutatedHash, content: mutatedText },
      ],
    });
    expect(coverage.ok).toBe(false);
    expect(coverage.reason).toBe("source_mismatch");
  });
});
