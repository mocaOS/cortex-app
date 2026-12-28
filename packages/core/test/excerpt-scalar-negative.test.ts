/**
 * p93-28 negative consumer checks for excerpt.ts: scalar-safe slicing and
 * verbatim native-script quote anchoring in multi-window excerpts.
 */
import { describe, expect, test } from "bun:test";
import { extractMultiWindowExcerpt } from "../src/excerpt.ts";

function expectScalarSafe(text: string): void {
  expect(text).not.toContain("\uFFFD");
  // TextEncoder replaces lone surrogates; UTF-8 round-trip exposes any split pair.
  expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
}

describe("p93-28 excerpt scalar-safe slicing and native quotes", () => {
  test("multi-window slices and prefix fallback never split emoji surrogate pairs", () => {
    const doc =
      `${"😀".repeat(20)}\n` +
      `${"配送ルート冷蔵 route 🚚 ".repeat(18)}\n`;
    expect(doc.length).toBeGreaterThan(99);
    const matched = extractMultiWindowExcerpt("route", doc, 99);
    expect(matched.length).toBeLessThanOrEqual(99);
    expectScalarSafe(matched);
    expect(matched).toContain("冷蔵");

    const fallback = extractMultiWindowExcerpt(
      "zzzzz",
      `東京${"📦".repeat(55)}`,
      99,
    );
    expect(fallback.length).toBeLessThanOrEqual(99);
    expectScalarSafe(fallback);
    expect(fallback).toContain("東京");
  });

  test("native quote stays verbatim and translated or broken quotes are not anchors", () => {
    const nativeQuote = "冷蔵便は緑ルート🚚へ";
    const translatedQuote = "Refrigerated parcels go to the green route";
    const brokenQuote = "冷蔵便は緑ルート\uD83Dへ";
    const doc =
      `# 配送計画 🚚\n` +
      `${"📦 ".repeat(12)}${nativeQuote} ${"配送メモ route 🚚 ".repeat(12)}`;
    expect(doc.length).toBeGreaterThan(220);
    const excerpt = extractMultiWindowExcerpt("route", doc, 220, {
      quotes: [translatedQuote, brokenQuote, nativeQuote],
      maxWindows: 2,
    });
    expect(excerpt.length).toBeLessThanOrEqual(220);
    expectScalarSafe(excerpt);
    expect(excerpt).toContain(nativeQuote);
    expect(excerpt).not.toContain(translatedQuote);
    expect(excerpt).not.toContain("Refrigerated");
  });

  test("case-folded quote lookup preserves verbatim quote after expanding character", () => {
    const sourceQuote = "ALPHA 冷蔵🚚ルート";
    const doc =
      `İzmir ${"x".repeat(22)}${sourceQuote} ${"y".repeat(240)} tail`;
    expect(doc.length).toBeGreaterThan(240);
    const excerpt = extractMultiWindowExcerpt("irrelevanttoken", doc, 240, {
      quotes: ["alpha 冷蔵🚚ルート"],
    });
    expectScalarSafe(excerpt);
    expect(excerpt).toContain(sourceQuote);
  });
});
