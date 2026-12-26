/**
 * Independent positive control for long-document passage aggregation.
 *
 * Imports only the frozen consumer surface from
 * `../src/p79-passage-aggregation.ts`. A query combines terms from the
 * contextual document title with two evidence terms straddling a window
 * boundary. Overlapping windows recover the complete match and score it
 * positively through both MaxP and pooled contextual aggregation.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_PASSAGE_AGGREGATION_SCHEMA,
  buildContextualPassageWindows,
  scorePassageAggregation,
  type DocumentAggregationResult,
  type PassageWindow,
} from "../src/p79-passage-aggregation.ts";

const DOC_ID = "doc:p79-long-document";
const TITLE = "Helios Cobalt Ledger";
const TITLE_TOKENS = ["helios", "cobalt", "ledger"] as const;
const TERM_A = "zircon";
const TERM_B = "quartz";
const WINDOW_CHARS = 240;
const OVERLAP_CHARS = 60;
const MAX_WINDOWS = 8;
const FILLER_LENGTH = 900;

const FILLER_WORDS = [
  "amber",
  "birch",
  "cedar",
  "delta",
  "ember",
  "fjord",
  "grove",
  "harbor",
  "ivory",
  "juniper",
  "kelp",
  "lagoon",
  "maple",
  "nectar",
  "orchid",
  "prairie",
  "ripple",
  "spruce",
  "thistle",
  "umber",
] as const;

function buildUniqueFiller(length: number): string {
  const pieces: string[] = [];
  let total = 0;
  let index = 0;
  while (total < length) {
    const token = `${FILLER_WORDS[index % FILLER_WORDS.length]}${String(
      index + 1,
    ).padStart(4, "0")}`;
    pieces.push(token);
    total += token.length + 1;
    index += 1;
  }
  return pieces.join(" ").slice(0, length);
}

function buildDocumentText(): { text: string; boundary: number } {
  const probeText = buildUniqueFiller(FILLER_LENGTH);
  const probeWindows = buildContextualPassageWindows({
    docId: DOC_ID,
    title: TITLE,
    text: probeText,
    windowChars: WINDOW_CHARS,
    overlapChars: OVERLAP_CHARS,
    maxWindows: MAX_WINDOWS,
  });

  expect(probeWindows.length).toBeGreaterThanOrEqual(3);
  const boundary = probeWindows[0]!.endChar;
  const nextStart = probeWindows[1]!.startChar;
  expect(nextStart).toBeLessThan(boundary);
  expect(boundary - nextStart).toBeGreaterThanOrEqual(TERM_A.length + 2);

  const filler = buildUniqueFiller(FILLER_LENGTH);
  const termAStart = boundary - TERM_A.length;
  const termBEnd = boundary + 1 + TERM_B.length;
  const text =
    filler.slice(0, termAStart - 1) +
    " " +
    TERM_A +
    " " +
    TERM_B +
    " " +
    filler.slice(termBEnd + 1);

  expect(text.slice(termAStart, boundary)).toBe(TERM_A);
  expect(text.slice(boundary + 1, termBEnd)).toBe(TERM_B);
  expect(text[termAStart - 1]).toBe(" ");
  expect(text[boundary]).toBe(" ");
  expect(text[termBEnd]).toBe(" ");
  expect(text.length).toBe(FILLER_LENGTH);
  return { text, boundary };
}

describe("p79 passage aggregation positive control", () => {
  test("overlapping windows recover evidence spanning a boundary with contextual title match", () => {
    const { text, boundary } = buildDocumentText();

    const windows: PassageWindow[] = buildContextualPassageWindows({
      docId: DOC_ID,
      title: TITLE,
      text,
      windowChars: WINDOW_CHARS,
      overlapChars: OVERLAP_CHARS,
      maxWindows: MAX_WINDOWS,
    });

    expect(windows.length).toBeGreaterThanOrEqual(3);
    expect(windows[0]!.startChar).toBe(0);
    expect(windows[windows.length - 1]!.endChar).toBe(text.length);
    expect(windows[1]!.startChar).toBeLessThan(windows[0]!.endChar);

    for (let index = 0; index < windows.length; index += 1) {
      const window = windows[index]!;
      expect(window.docId).toBe(DOC_ID);
      expect(window.windowIndex).toBe(index);
      expect(Number.isInteger(window.startChar)).toBe(true);
      expect(Number.isInteger(window.endChar)).toBe(true);
      expect(window.startChar).toBeGreaterThanOrEqual(0);
      expect(window.endChar).toBeGreaterThan(window.startChar);
      expect(window.endChar).toBeLessThanOrEqual(text.length);
      expect(window.titlePrefix.toLowerCase()).toContain(TITLE.toLowerCase());
      expect(Number.isFinite(window.boilerplateRatio)).toBe(true);
      expect(window.boilerplateRatio).toBeGreaterThanOrEqual(0);
      expect(window.boilerplateRatio).toBeLessThanOrEqual(1);
    }

    expect(
      windows.some(
        (window, index) =>
          index > 0 && window.startChar < windows[index - 1]!.endChar,
      ),
    ).toBe(true);

    const firstWindow = windows[0]!;
    expect(firstWindow.endChar).toBeGreaterThanOrEqual(boundary);
    expect(firstWindow.text.toLowerCase()).toContain(TERM_A);
    expect(firstWindow.text.toLowerCase()).not.toContain(TERM_B);

    const crossingWindow = windows.find(
      (window) =>
        window.text.toLowerCase().includes(TERM_A) &&
        window.text.toLowerCase().includes(TERM_B),
    );
    expect(crossingWindow).toBeDefined();
    if (crossingWindow === undefined) {
      throw new Error(
        "expected an overlapping window containing both boundary evidence terms",
      );
    }
    expect(crossingWindow.startChar).toBeLessThan(boundary);
    expect(crossingWindow.endChar).toBeGreaterThan(
      boundary + 1 + TERM_B.length,
    );
    expect(crossingWindow.titlePrefix.toLowerCase()).toContain(
      TITLE.toLowerCase(),
    );

    const queryTokens = [...TITLE_TOKENS, TERM_A, TERM_B];
    const idfMap: Record<string, number> = {
      helios: 2.4,
      cobalt: 2.1,
      ledger: 1.8,
      [TERM_A]: 3.2,
      [TERM_B]: 2.9,
    };

    const result: DocumentAggregationResult = scorePassageAggregation({
      queryTokens,
      windows,
      idfMap,
    });

    expect(P79_PASSAGE_AGGREGATION_SCHEMA).toBe(
      "cortex/p79-passage-aggregation@1",
    );
    expect(result.schema).toBe(P79_PASSAGE_AGGREGATION_SCHEMA);
    expect(result.docId).toBe(DOC_ID);
    expect(Number.isFinite(result.maxPScore)).toBe(true);
    expect(result.maxPScore).toBeGreaterThan(0);
    expect(Number.isFinite(result.pooledContextualScore)).toBe(true);
    expect(result.pooledContextualScore).toBeGreaterThan(0);
    expect(result.windowScores.length).toBe(windows.length);

    for (const score of result.windowScores) {
      expect(Number.isFinite(score)).toBe(true);
      expect(score).toBeGreaterThanOrEqual(0);
    }
    expect(Number.isInteger(result.bestWindowIndex)).toBe(true);
    expect(result.bestWindowIndex).toBeGreaterThanOrEqual(0);
    expect(result.bestWindowIndex).toBeLessThan(windows.length);
    expect(result.boilerplateDemoted).toBe(false);

    const bestWindow = windows[result.bestWindowIndex]!;
    expect(bestWindow.text.toLowerCase()).toContain(TERM_A);
    expect(bestWindow.text.toLowerCase()).toContain(TERM_B);
    expect(result.windowScores[result.bestWindowIndex]!).toBeGreaterThan(0);

    const repeat = scorePassageAggregation({ queryTokens, windows, idfMap });
    expect(repeat).toEqual(result);
  });

  test("contextual title prefix alone yields a positive title-term match", () => {
    const text = buildUniqueFiller(FILLER_LENGTH);
    expect(text.toLowerCase()).not.toContain("helios");
    expect(text.toLowerCase()).not.toContain("cobalt");
    expect(text.toLowerCase()).not.toContain("ledger");

    const windows = buildContextualPassageWindows({
      docId: DOC_ID,
      title: TITLE,
      text,
      windowChars: WINDOW_CHARS,
      overlapChars: OVERLAP_CHARS,
      maxWindows: MAX_WINDOWS,
    });
    expect(windows.length).toBeGreaterThanOrEqual(2);
    for (const window of windows) {
      expect(window.titlePrefix.toLowerCase()).toContain(TITLE.toLowerCase());
    }

    const result = scorePassageAggregation({
      queryTokens: [...TITLE_TOKENS],
      windows,
      idfMap: { helios: 3.1, cobalt: 2.7, ledger: 2.3 },
    });

    expect(result.schema).toBe(P79_PASSAGE_AGGREGATION_SCHEMA);
    expect(result.docId).toBe(DOC_ID);
    expect(result.maxPScore).toBeGreaterThan(0);
    expect(result.pooledContextualScore).toBeGreaterThan(0);
    expect(result.windowScores.length).toBe(windows.length);
    expect(result.windowScores.some((score) => score > 0)).toBe(true);
  });
});
