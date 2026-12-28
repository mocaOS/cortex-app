/**
 * Independent negative controls for packing decisive quote windows.
 *
 * Consumes only the proposed contract in "../src/quote-windows.ts": UTF-16
 * input offsets, UTF-8 byte cost, whole-unit withholding, and boundary checks.
 */

import { describe, expect, test } from "bun:test";

import { quoteWindows } from "../src/quote-windows.ts";

describe("quoteWindows negative controls", () => {
  test("exact UTF-8 fit returns whole window; one byte short returns nothing", () => {
    const text = "A😀B";
    const span = { start: 1, end: 3 };
    expect(Buffer.byteLength(text.slice(span.start, span.end), "utf8")).toBe(4);
    expect(quoteWindows(text, [span], 4)).toEqual([{ ...span, text: "😀" }]);
    expect(quoteWindows(text, [span], 3)).toEqual([]);

    const ascii = "ship on Friday";
    const quote = { start: 8, end: 14 };
    expect(quoteWindows(ascii, [quote], 6)).toEqual([
      { ...quote, text: "Friday" },
    ]);
    expect(quoteWindows(ascii, [quote], 5)).toEqual([]);
  });

  test("multiple spans on one parent sort and merge overlap/touch atomically", () => {
    const text = "ABCDEFGHIJ";
    const spans = [
      { start: 8, end: 10 },
      { start: 2, end: 5 },
      { start: 0, end: 3 },
      { start: 6, end: 8 },
    ];
    const expected = [
      { start: 0, end: 5, text: "ABCDE" },
      { start: 6, end: 10, text: "GHIJ" },
    ];
    expect(quoteWindows(text, spans, 9)).toEqual(expected);
    expect(quoteWindows(text, spans, 8)).toEqual([]);
  });

  test("rejects boundaries inside a surrogate pair and invalid ranges", () => {
    const text = "A😀B";
    const bad = [
      { start: 1, end: 2 },
      { start: 2, end: 3 },
      { start: 0, end: 5 },
      { start: 3, end: 2 },
    ];
    for (const span of bad) {
      expect(() => quoteWindows(text, [span], 16)).toThrow();
    }
    expect(quoteWindows(text, [{ start: 0, end: 1 }, { start: 3, end: 4 }], 2)).toEqual([
      { start: 0, end: 1, text: "A" },
      { start: 3, end: 4, text: "B" },
    ]);
    expect(quoteWindows(text, [{ start: 0, end: 1 }, { start: 3, end: 4 }], 1)).toEqual([]);
  });
});
