import { describe, expect, test } from "bun:test";

import { extractMultiWindowExcerpt } from "../src/excerpt.ts";

const MIXED_UNIT = "route parcel 混合 العربية 日本語 🚚✅";

function countLoneSurrogates(text: string): number {
  let lone = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) lone += 1;
  }
  return lone;
}

function expectScalarSafe(excerpt: string, maxChars: number): void {
  expect(excerpt.length).toBeGreaterThan(0);
  expect(excerpt.length).toBeLessThanOrEqual(maxChars);
  expect(countLoneSurrogates(excerpt)).toBe(0);
}

describe("extractMultiWindowExcerpt scalar-safe multilingual slicing", () => {
  test("keeps query-focused windows well-formed across emoji budgets", () => {
    const mixed = `## تقرير marshrut 调度 📦\n${MIXED_UNIT} `.repeat(13) + "end";
    const longToken = `${"x".repeat(45)}🚚${"y".repeat(45)}`;
    const packed =
      `## route report\nroute parcel ${longToken} ` +
      `日本語 العربية ${longToken} `.repeat(6);
    for (const document of [mixed, packed]) {
      for (let maxChars = 60; maxChars <= 390; maxChars += 1) {
        const excerpt = extractMultiWindowExcerpt("route parcel", document, maxChars);
        expectScalarSafe(excerpt, maxChars);
        expect(excerpt).not.toContain("\uFFFD");
      }
    }
  });

  test("keeps a mixed-script emoji quote verbatim without translation", () => {
    const quote = "القرار: refrigerated parcels go to Green 🟢✅";
    const document = `## report\n${MIXED_UNIT} `.repeat(8) + quote + ` ${MIXED_UNIT} `.repeat(10);
    for (let maxChars = 160; maxChars <= 300; maxChars += 4) {
      const excerpt = extractMultiWindowExcerpt(
        "where should parcels route",
        document,
        maxChars,
        { quotes: [quote] },
      );
      expectScalarSafe(excerpt, maxChars);
      expect(excerpt).toContain(quote);
      expect(excerpt).toContain("القرار");
      expect(excerpt).toContain("🟢✅");
    }
  });

  test("truncates an unmatched multilingual prefix at a scalar boundary", () => {
    const text = `混合 العربية 日本語 ✅ ${"مرحبا route 🚚".repeat(20)}`;
    const splitAt = text.indexOf("🚚") + 1;
    const excerpt = extractMultiWindowExcerpt("zzzzzz", text, splitAt);
    expectScalarSafe(excerpt, splitAt);
    expect(excerpt.length).toBeGreaterThanOrEqual(splitAt - 1);
    expect(excerpt).toBe(text.slice(0, excerpt.length));
  });
});
