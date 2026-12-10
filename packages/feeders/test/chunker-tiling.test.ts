/**
 * Wave 30 Slice H — explicit chunker tiling invariant.
 *
 * `verifyChunkTiling()` makes the implicit promise of `chunkMarkdown()` — that
 * `minChars` coalescing never silently drops a substantive line — observable
 * and testable. These tests pin that normal, coalesced and fenced documents
 * tile completely, and that artificially dropped or out-of-order chunks are
 * reported rather than hidden.
 */

import { describe, expect, test } from "bun:test";

import { assertChunkTiling, chunkMarkdown, verifyChunkTiling } from "../src/index.ts";

const HANDBOOK = [
  "# Aurora Gateway handbook", // 1
  "", // 2
  "> Source: https://example.org/aurora", // 3
  "", // 4
  "---", // 5
  "", // 6
  "Aurora Gateway routes payment batches to Frankfurt each night.", // 7
  "", // 8
  "The gateway retries failed settlements three times before parking them.", // 9
  "", // 10
  "## Settlement queue", // 11
  "", // 12
  "Operators watch the settlement queue from the Frankfurt dashboard.", // 13
  "", // 14
  "Each batch carries a signed manifest of ledger entries.", // 15
].join("\n");

const FENCED = [
  "# Install", // 1
  "", // 2
  "Short intro about installing Aurora Gateway.", // 3
  "", // 4
  "```bash", // 5
  "# not a heading inside a fence", // 6
  "aurora-gateway install --region frankfurt", // 7
  "```", // 8
  "", // 9
  "## Configure", // 10
  "", // 11
  "Configuring the gateway is a short step.", // 12
  "", // 13
  "```yaml", // 14
  "gateway:", // 15
  "  region: frankfurt", // 16
  "```", // 17
  "", // 18
  "Final paragraph with enough words to be substantive but still short overall.", // 19
].join("\n");

describe("verifyChunkTiling", () => {
  test("normal one-chunk-per-paragraph documents tile completely", () => {
    const chunks = chunkMarkdown("upload://handbook.md", HANDBOOK);
    const report = verifyChunkTiling(HANDBOOK, chunks);
    expect(report).toEqual({
      ok: true,
      missingLines: [],
      outOfOrderChunks: [],
      coverageRatio: 1,
    });
  });

  test("minChars-coalesced documents still cover every substantive line", () => {
    const chunks = chunkMarkdown("upload://handbook.md", HANDBOOK, { minChars: 450 });
    expect(chunks.length).toBeLessThan(9);
    const report = verifyChunkTiling(HANDBOOK, chunks);
    expect(report.ok).toBe(true);
    expect(report.missingLines).toEqual([]);
    expect(report.coverageRatio).toBe(1);
  });

  test("fenced documents treat heading-like lines inside fences as body lines", () => {
    const chunks = chunkMarkdown("upload://code.md", FENCED);
    const report = verifyChunkTiling(FENCED, chunks);
    expect(report.ok).toBe(true);
    expect(report.coverageRatio).toBe(1);
    // Line 6 is a `#` line inside a fence and must be covered by the fence chunk.
    expect(chunks.some((chunk) => chunk.startLine <= 6 && chunk.endLine >= 6)).toBe(true);
  });

  test("minChars-coalesced fenced documents stay fully tiled", () => {
    const chunks = chunkMarkdown("upload://code.md", FENCED, { minChars: 450 });
    const report = verifyChunkTiling(FENCED, chunks);
    expect(report.ok).toBe(true);
    expect(report.missingLines).toEqual([]);
  });

  test("detects artificially dropped chunks and reports the missing lines", () => {
    const chunks = chunkMarkdown("upload://handbook.md", HANDBOOK);
    const dropped = chunks.filter((chunk) => chunk.startLine !== 7);
    const report = verifyChunkTiling(HANDBOOK, dropped);
    expect(report.ok).toBe(false);
    // Line 7 was the dropped paragraph; no other chunk may claim it.
    expect(report.missingLines).toEqual([7]);
    expect(report.coverageRatio).toBeLessThan(1);
    expect(report.outOfOrderChunks).toEqual([]);
  });

  test("detects out-of-order chunks", () => {
    const chunks = chunkMarkdown("upload://handbook.md", HANDBOOK);
    const swapped = [...chunks];
    const first = swapped[0]!;
    swapped[0] = swapped[swapped.length - 1]!;
    swapped[swapped.length - 1] = first;
    const report = verifyChunkTiling(HANDBOOK, swapped);
    expect(report.ok).toBe(false);
    expect(report.outOfOrderChunks.length).toBeGreaterThan(0);
  });

  test("detects chunks whose range is inverted", () => {
    const chunks = chunkMarkdown("upload://handbook.md", HANDBOOK);
    const inverted = chunks.map((chunk, index) =>
      index === 0 ? { ...chunk, startLine: 10, endLine: 2 } : chunk,
    );
    const report = verifyChunkTiling(HANDBOOK, inverted);
    expect(report.ok).toBe(false);
    expect(report.outOfOrderChunks).toContain(0);
  });

  test("an empty document has nothing to cover", () => {
    const report = verifyChunkTiling("\n\n", []);
    expect(report.ok).toBe(true);
    expect(report.coverageRatio).toBe(1);
    expect(report.missingLines).toEqual([]);
  });
});

describe("chunkMarkdown verifyTiling option", () => {
  test("is off by default and accepted without changing output", () => {
    const plain = chunkMarkdown("upload://handbook.md", HANDBOOK);
    const verified = chunkMarkdown("upload://handbook.md", HANDBOOK, { verifyTiling: true });
    expect(verified).toEqual(plain);
  });

  test("accepts minChars-coalesced and fenced documents", () => {
    expect(() =>
      chunkMarkdown("upload://handbook.md", HANDBOOK, { minChars: 450, verifyTiling: true }),
    ).not.toThrow();
    expect(() =>
      chunkMarkdown("upload://code.md", FENCED, { minChars: 450, verifyTiling: true }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Review regressions: multi-blank coalescing, long-line splits, fail-closed.
// ---------------------------------------------------------------------------

const DOUBLE_BLANK = [
  "# Heading", // 1
  "", // 2
  "First short paragraph.", // 3
  "", // 4
  "", // 5
  "Second short paragraph.", // 6
  "", // 7
  "", // 8
  "Third short paragraph.", // 9
  "", // 10
].join("\n");

const LONG_LINE_DOC = `# Long line\n\n${"z".repeat(6000)}\n\nFollowing paragraph.\n`;

describe("coalescing and long-line tiling regressions", () => {
  test("3 short paragraphs separated by 2 blank lines coalesce without drift", () => {
    const chunks = chunkMarkdown("upload://double.md", DOUBLE_BLANK, {
      minChars: 450,
      verifyTiling: true,
    });
    expect(chunks.length).toBe(1);
    expect(chunks[0]!.startLine).toBe(3);
    expect(chunks[0]!.endLine).toBe(9);
    const report = verifyChunkTiling(DOUBLE_BLANK, chunks);
    expect(report.ok).toBe(true);
    expect(report.missingLines).toEqual([]);
    expect(report.coverageRatio).toBe(1);
  });

  test("a 6,000-character line splits into same-line chunks without throwing", () => {
    const chunks = chunkMarkdown("upload://long.md", LONG_LINE_DOC, { verifyTiling: true });
    expect(chunks.length).toBeGreaterThan(1);
    const longPieces = chunks.filter((chunk) => chunk.startLine === 3);
    expect(longPieces.length).toBeGreaterThan(1);
    for (const piece of longPieces) {
      expect(piece.startLine).toBe(3);
      expect(piece.endLine).toBe(3);
      expect(piece.content.length).toBeLessThanOrEqual(1800);
    }
    const report = verifyChunkTiling(LONG_LINE_DOC, chunks);
    expect(report.ok).toBe(true);
    expect(report.outOfOrderChunks).toEqual([]);
    expect(report.coverageRatio).toBe(1);
    // The following paragraph still tiles on its own line.
    expect(chunks.some((chunk) => chunk.startLine === 5 && chunk.endLine === 5)).toBe(true);
  });

  test("fail-closed assertion throws on dropped and inverted spans", () => {
    const chunks = chunkMarkdown("upload://handbook.md", HANDBOOK);
    const dropped = chunks.filter((chunk) => chunk.startLine !== 7);
    expect(() => assertChunkTiling(HANDBOOK, dropped)).toThrow(/tiling invariant violated/);
    expect(() => assertChunkTiling(HANDBOOK, dropped)).toThrow(/missing lines \[7\]/);

    const inverted = chunks.map((chunk, index) =>
      index === 0 ? { ...chunk, startLine: 10, endLine: 2 } : chunk,
    );
    expect(() => assertChunkTiling(HANDBOOK, inverted)).toThrow(/out-of-order chunks \[0\]/);
    const report = verifyChunkTiling(HANDBOOK, inverted);
    expect(report.outOfOrderChunks).toContain(0);
    // Inverted spans cover nothing: line 3 is no longer claimed by chunk 0.
    expect(report.missingLines).toContain(3);
  });

  test("normal, coalesced and long-line documents pass the fail-closed assertion", () => {
    expect(() => assertChunkTiling(HANDBOOK, chunkMarkdown("u://h.md", HANDBOOK))).not.toThrow();
    expect(() =>
      assertChunkTiling(
        DOUBLE_BLANK,
        chunkMarkdown("u://d.md", DOUBLE_BLANK, { minChars: 450 }),
      ),
    ).not.toThrow();
    expect(() =>
      assertChunkTiling(LONG_LINE_DOC, chunkMarkdown("u://l.md", LONG_LINE_DOC)),
    ).not.toThrow();
  });
});
