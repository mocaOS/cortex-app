// p93-21 positive consumer for proposed ../src/quote-windows.ts (binder-owned).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quoteWindows } from "../src/quote-windows.ts";

const dirs: string[] = [];
const readTemp = (content: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-quote-windows-"));
  dirs.push(dir);
  const file = join(dir, "parent.txt");
  writeFileSync(file, content, "utf8");
  return readFileSync(file, "utf8");
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("quoteWindows positive consumer", () => {
  test("exact-fit two-span proof round-trips; one byte short returns []", () => {
    const parent = readTemp("intro 🧊 café → one; 東京 → two outro");
    const spans = [{ start: 9, end: 19 }, { start: 21, end: 29 }];
    const windows = quoteWindows(parent, spans, 27);
    expect(windows).toEqual([
      { start: 9, end: 19, text: "café → one" },
      { start: 21, end: 29, text: "東京 → two" },
    ]);
    const raw = Buffer.from(parent, "utf8");
    for (const window of windows) {
      expect(parent.slice(window.start, window.end)).toBe(window.text);
      const byteStart = Buffer.byteLength(parent.slice(0, window.start), "utf8");
      expect(raw.subarray(byteStart, byteStart + Buffer.byteLength(window.text)).toString("utf8")).toBe(window.text);
    }
    expect(Buffer.byteLength("café → one" + "東京 → two", "utf8")).toBe(27);
    expect(quoteWindows(parent, spans, 26)).toEqual([]);
  });

  test("sorts and merges overlapping and touching spans on one parent", () => {
    const spans = [{ start: 6, end: 9 }, { start: 0, end: 2 }, { start: 2, end: 4 }, { start: 3, end: 5 }];
    const windows = quoteWindows("abcdefghij", spans, 12);
    expect(windows).toEqual([
      { start: 0, end: 5, text: "abcde" },
      { start: 6, end: 9, text: "ghi" },
    ]);
    const totalBytes = windows.reduce((sum, w) => sum + Buffer.byteLength(w.text, "utf8"), 0);
    expect(totalBytes).toBeLessThanOrEqual(12);
  });

  test("rejects invalid UTF-16 boundaries", () => {
    const text = "🧊 café";
    expect(() => quoteWindows(text, [{ start: 0, end: 1 }], 64)).toThrow();
    expect(() => quoteWindows(text, [{ start: 1, end: 3 }], 64)).toThrow();
    expect(() => quoteWindows(text, [{ start: 3, end: 2 }], 64)).toThrow();
  });
});
