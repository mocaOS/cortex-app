/**
 * Wave 27H — multi-window, quote-anchored excerpting and fair recall packing.
 *
 * The legacy `extractQueryFocusedExcerpt` kept one window; these tests pin the
 * upgrade: a verbatim belief quote with zero lexical query overlap survives, a
 * decision at char 4 000 and its follow-up at char 15 000 both survive, and a
 * 10-session recall pack at `maxTokens = 2000` keeps all ten sessions (with
 * their headers and late-session needles) instead of returning the first one.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_EXCERPT_MAX_CHARS,
  estimateTokensCount,
  extractMultiWindowExcerpt,
  packRecallItems,
} from "../src/excerpt.ts";
import { extractQueryFocusedExcerpt } from "../src/reranker.ts";

const FILLER_UNIT =
  "The team reviewed ordinary logistics and scheduling notes for the quarter. ";

const NEEDLE = "polyrhythmic calibration ledger";

/** Builds an exactly `length`-char neutral document with in-place insertions. */
function buildPaddedDocument(
  length: number,
  insertions: ReadonlyArray<{ at: number; text: string }>,
): string {
  let text = FILLER_UNIT.repeat(Math.ceil(length / FILLER_UNIT.length)).slice(0, length);
  for (const insertion of insertions) {
    expect(insertion.at + insertion.text.length).toBeLessThanOrEqual(length);
    text =
      text.slice(0, insertion.at) +
      insertion.text +
      text.slice(insertion.at + insertion.text.length);
  }
  expect(text.length).toBe(length);
  return text;
}

interface SessionRow {
  id: string;
  content: string;
  header: string;
}

/** A realistic 18k-char session: stable header up front, needle near the end. */
function buildLongSession(index: number): SessionRow {
  const header = `## Session ${String(index).padStart(2, "0")} — weekly planning notes\nRecorded for the team archive on day ${index}.\n`;
  const contentLength = 18_000;
  const bodyLength = contentLength - header.length;
  const survivalNote = `Late in the session the group agreed on the ${NEEDLE} decision.`;
  const content =
    header +
    buildPaddedDocument(bodyLength, [
      { at: bodyLength - 600, text: survivalNote },
    ]);
  expect(content.length).toBe(contentLength);
  return { id: `session-${index}`, content, header };
}

describe("estimateTokensCount / defaults", () => {
  test("uses a four-chars-per-token estimate with a one-token floor", () => {
    expect(DEFAULT_EXCERPT_MAX_CHARS).toBe(3_200);
    expect(estimateTokensCount("")).toBe(1);
    expect(estimateTokensCount("a")).toBe(1);
    expect(estimateTokensCount("abcd")).toBe(1);
    expect(estimateTokensCount("abcde")).toBe(2);
    expect(estimateTokensCount("x".repeat(4_000))).toBe(1_000);
  });
});

describe("extractMultiWindowExcerpt", () => {
  test("returns short documents verbatim", () => {
    const document = buildPaddedDocument(500, [
      { at: 200, text: NEEDLE },
    ]);
    expect(
      extractMultiWindowExcerpt(NEEDLE, document, 3_200),
    ).toBe(document);
    expect(extractMultiWindowExcerpt(NEEDLE, document, 500)).toBe(document);
  });

  test("returns the plain prefix when no query term and no quote matches", () => {
    const document = buildPaddedDocument(5_000, []);
    const excerpt = extractMultiWindowExcerpt(
      "zzzzz nonexistenttoken",
      document,
      1_000,
    );
    expect(excerpt).toBe(document.slice(0, 1_000));
  });

  test("anchors a verbatim belief quote even with zero lexical query overlap", () => {
    const quote =
      "We keep relearning that the bottleneck is never the model, it is the review loop.";
    const document = buildPaddedDocument(6_000, [{ at: 3_000, text: quote }]);

    const excerpt = extractMultiWindowExcerpt(
      "where does approval latency originate",
      document,
      1_500,
      { quotes: [quote] },
    );

    // "approval", "latency" and "originate" appear nowhere in the document.
    const lowered = document.toLowerCase();
    expect(lowered).not.toContain("approval");
    expect(lowered).not.toContain("latency");
    expect(lowered).not.toContain("originate");
    expect(excerpt).toContain(quote);
    expect(excerpt.length).toBeLessThanOrEqual(1_500);
    // The quote sits past the prefix, so the legacy fallback would miss it.
    expect(excerpt).not.toBe(document.slice(0, 1_500));
    expect(extractQueryFocusedExcerpt("approval latency originate", document, 1_500)).not.toContain(
      "bottleneck is never the model",
    );
  });

  test("captures two separate query matches 11 000 chars apart", () => {
    const alpha = "ALPHA quantum telemetry snapshot";
    const beta = "BETA quantum telemetry snapshot";
    const document = buildPaddedDocument(20_000, [
      { at: 4_000, text: alpha },
      { at: 15_000, text: beta },
    ]);

    const excerpt = extractMultiWindowExcerpt("quantum telemetry", document, 3_200);

    expect(excerpt).toContain(alpha);
    expect(excerpt).toContain(beta);
    expect(excerpt.length).toBeLessThanOrEqual(3_200);
    expect(excerpt.split("\n...\n").length).toBe(3); // header + 2 windows
  });

  test("matches or exceeds the legacy single-window excerpt on one-hit docs", () => {
    const session = buildLongSession(3);
    const document = session.content;

    const legacy = extractQueryFocusedExcerpt(NEEDLE, document, 1_600);
    const upgraded = extractMultiWindowExcerpt(NEEDLE, document, 1_600);

    expect(legacy).toContain(NEEDLE);
    expect(upgraded).toContain(NEEDLE);
    expect(upgraded).toContain("## Session 03");
    expect(upgraded.length).toBeLessThanOrEqual(1_600);
  });

  test("expands a lone window to the full remaining body budget", () => {
    const document = buildPaddedDocument(6_000, [
      { at: 2_400, text: NEEDLE },
    ]);
    const excerpt = extractMultiWindowExcerpt(NEEDLE, document, 3_200);

    expect(excerpt).toContain(NEEDLE);
    // header (≤ 220) + separator (5) + a ~3k body, not two half windows.
    expect(excerpt.split("\n...\n").length).toBe(2);
    expect(excerpt.length).toBeGreaterThan(2_600);
  });
});

describe("packRecallItems", () => {
  test("returns short candidates 100% verbatim with excerptedCount 0", () => {
    const candidates = [
      { id: "a", content: "A short belief about review loops." },
      { id: "b", content: "Another short note about calibration." },
      { id: "c", content: "A third tiny candidate." },
    ];

    const result = packRecallItems(candidates, {
      query: "review loops",
      k: 5,
      maxTokens: 500,
    });

    expect(result.items).toEqual(candidates);
    expect(result.excerptedCount).toBe(0);
    expect(result.usedTokens).toBe(
      candidates.reduce((sum, item) => sum + estimateTokensCount(item.content), 0),
    );
  });

  test("packs all ten 18k-char sessions within 2000 tokens, headers and needles intact", () => {
    const candidates = Array.from({ length: 10 }, (_value, index) =>
      buildLongSession(index + 1),
    );

    const result = packRecallItems(candidates, {
      query: NEEDLE,
      k: 10,
      maxTokens: 2_000,
    });

    expect(result.items.length).toBe(10);
    expect(result.usedTokens).toBeLessThanOrEqual(2_000);
    expect(result.excerptedCount).toBe(10);
    result.items.forEach((item, index) => {
      const expected = candidates[index];
      expect(expected).toBeDefined();
      expect(item.id).toBe(expected!.id);
      expect(item.content).toContain(expected!.header);
      expect(item.content).toContain(NEEDLE);
      expect(item.content.length).toBeLessThan(expected!.content.length);
      expect(item.content).toContain("\n...\n");
    });
  });

  test("quote-anchored packing of many sessions keeps the verbatim quote", () => {
    const quote =
      "Approval is slow because every change waits for the security review.";
    const sessions = Array.from({ length: 6 }, (_value, index) => {
      const header = `## Session ${index} — incident review\n`;
      const body = buildPaddedDocument(9_000, [
        { at: 7_500, text: quote },
      ]);
      return { id: `s-${index}`, content: header + body };
    });
    const quotesById = new Map(
      sessions.map((session) => [session.id, [quote]] as const),
    );

    const result = packRecallItems(sessions, {
      query: "why does change management take so long",
      k: 6,
      maxTokens: 1_200,
      quotesById,
    });

    expect(result.items.length).toBeGreaterThan(1);
    expect(result.usedTokens).toBeLessThanOrEqual(1_200);
    for (const item of result.items) {
      expect(item.content).toContain(quote);
    }
  });

  test("fullContent preserves legacy break-when-full behaviour", () => {
    const candidates = Array.from({ length: 3 }, (_value, index) => ({
      id: `doc-${index}`,
      content: `DOC${index}-` + "filler ".repeat(400),
    }));

    // First item alone exceeds the budget: verbatim slice, then stop.
    const sliced = packRecallItems(candidates, {
      query: "filler",
      k: 3,
      maxTokens: 50,
      fullContent: true,
    });
    expect(sliced.items.length).toBe(1);
    expect(sliced.items[0]?.content.length).toBe(200);
    expect(sliced.items[0]?.content).toBe(candidates[0]?.content.slice(0, 200));
    expect(sliced.usedTokens).toBe(50);
    expect(sliced.excerptedCount).toBe(1);

    // Two 80-char items fit; the third no longer does, so packing stops there.
    const small = Array.from({ length: 3 }, (_value, index) => ({
      id: `small-${index}`,
      content: `${index}:`.padEnd(80, "x"),
    }));
    const partial = packRecallItems(small, {
      query: "small",
      k: 3,
      maxTokens: 45,
      fullContent: true,
    });
    expect(partial.items.map((item) => item.id)).toEqual(["small-0", "small-1"]);
    expect(partial.usedTokens).toBe(40);
    expect(partial.excerptedCount).toBe(0);
  });

  test("k=1 excerpts a single long candidate instead of returning a bare slice", () => {
    const session = buildLongSession(7);

    const result = packRecallItems([session], {
      query: NEEDLE,
      k: 1,
      maxTokens: 400,
    });

    expect(result.items.length).toBe(1);
    expect(result.usedTokens).toBeLessThanOrEqual(400);
    expect(result.excerptedCount).toBe(1);
    expect(result.items[0]?.content).toContain("## Session 07");
    expect(result.items[0]?.content).toContain(NEEDLE);
    expect(result.items[0]?.content.length).toBeLessThanOrEqual(1_600);
  });

  test("fair path keeps short items verbatim and still fits the token budget", () => {
    const short = {
      id: "short",
      content: "Short note: " + "a".repeat(150),
    };
    const longA = {
      id: "long-a",
      content: "LONGA-" + "ordinary logistics ".repeat(300),
    };
    const longB = {
      id: "long-b",
      content: "LONGB-" + "ordinary logistics ".repeat(300),
    };

    const result = packRecallItems([short, longA, longB], {
      query: "ordinary logistics",
      k: 3,
      maxTokens: 200,
    });

    expect(result.items.length).toBe(3);
    expect(result.items[0]?.content).toBe(short.content);
    expect(result.usedTokens).toBeLessThanOrEqual(200);
    const total = result.items.reduce(
      (sum, item) => sum + estimateTokensCount(item.content),
      0,
    );
    expect(result.usedTokens).toBe(total);
  });

  test("respects k and returns an empty pack for no candidates", () => {
    const empty = packRecallItems([], { query: "q", k: 5, maxTokens: 100 });
    expect(empty).toEqual({ items: [], usedTokens: 0, excerptedCount: 0 });

    const candidates = Array.from({ length: 4 }, (_value, index) => ({
      id: `c-${index}`,
      content: `candidate ${index} `.repeat(10),
    }));
    const limited = packRecallItems(candidates, {
      query: "candidate",
      k: 2,
      maxTokens: 500,
    });
    expect(limited.items.map((item) => item.id)).toEqual(["c-0", "c-1"]);
  });
});
