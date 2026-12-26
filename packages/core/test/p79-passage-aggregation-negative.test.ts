/**
 * Independent negative/failure controls for passage aggregation on long documents.
 *
 * Imports only the frozen contract from "../src/p79-passage-aggregation.ts" and
 * proves that repeated boilerplate across passage windows is demoted
 * (`boilerplateDemoted: true`) so a boilerplate-heavy window NEVER beats a clean
 * unique-field window:
 *   1. Raising boilerplateRatio on identical window text strictly lowers both
 *      maxPScore and pooledContextualScore and flips boilerplateDemoted.
 *   2. A boilerplate-heavy document never beats a clean unique-field document.
 *   3. Inside a mixed document, repeated boilerplate windows never beat the
 *      clean unique-field window; bestWindowIndex selects the unique field.
 *   4. Adding more repeated boilerplate windows cannot overtake the clean
 *      unique-field document.
 *   5. Builder-produced windows stay bounded and preserve the demotion outcome
 *      when scored end-to-end.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_PASSAGE_AGGREGATION_SCHEMA,
  buildContextualPassageWindows,
  scorePassageAggregation,
  type DocumentAggregationResult,
  type PassageWindow,
} from "../src/p79-passage-aggregation.ts";

const QUERY_TOKENS = [
  "fiduciary",
  "disclosure",
  "helios",
  "aurora",
  "zephyr",
] as const;

const BOILERPLATE_TEXT = "fiduciary disclosure fiduciary disclosure";
const UNIQUE_FIELD_TAGS = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "zeta",
  "eta",
  "theta",
] as const;

function uniqueFieldTexts(count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const tag = UNIQUE_FIELD_TAGS[index % UNIQUE_FIELD_TAGS.length]!;
    return `helios aurora zephyr ${tag} record`;
  });
}

function makeWindows(
  docId: string,
  texts: readonly string[],
  boilerplateRatio: number | readonly number[],
  titlePrefix = "Record",
): PassageWindow[] {
  let cursor = 0;
  return texts.map((text, windowIndex) => {
    const startChar = cursor;
    const endChar = startChar + text.length;
    cursor = endChar;
    const ratio = Array.isArray(boilerplateRatio)
      ? (boilerplateRatio[windowIndex] ?? 0)
      : boilerplateRatio;
    return {
      docId,
      windowIndex,
      startChar,
      endChar,
      titlePrefix,
      text,
      boilerplateRatio: ratio,
    };
  });
}

function assertResultShape(
  result: DocumentAggregationResult,
  docId: string,
  windowCount: number,
): void {
  expect(result.schema).toBe(P79_PASSAGE_AGGREGATION_SCHEMA);
  expect(result.schema).toBe("cortex/p79-passage-aggregation@1");
  expect(result.docId).toBe(docId);
  expect(Number.isFinite(result.maxPScore)).toBe(true);
  expect(Number.isFinite(result.pooledContextualScore)).toBe(true);
  expect(Number.isInteger(result.bestWindowIndex)).toBe(true);
  expect(result.bestWindowIndex).toBeGreaterThanOrEqual(0);
  expect(result.bestWindowIndex).toBeLessThan(windowCount);
  expect(typeof result.boilerplateDemoted).toBe("boolean");
  expect(Array.isArray(result.windowScores)).toBe(true);
  expect(result.windowScores.length).toBe(windowCount);
  for (const score of result.windowScores) {
    expect(Number.isFinite(score)).toBe(true);
  }
}

function assertBuiltWindowShape(
  windows: readonly PassageWindow[],
  docId: string,
  sourceLength: number,
  maxWindows: number,
): void {
  expect(Array.isArray(windows)).toBe(true);
  expect(windows.length).toBeGreaterThan(0);
  expect(windows.length).toBeLessThanOrEqual(maxWindows);
  for (let index = 0; index < windows.length; index += 1) {
    const window = windows[index]!;
    expect(window.docId).toBe(docId);
    expect(Number.isInteger(window.windowIndex)).toBe(true);
    expect(window.windowIndex).toBe(index);
    expect(Number.isInteger(window.startChar)).toBe(true);
    expect(Number.isInteger(window.endChar)).toBe(true);
    expect(window.startChar).toBeGreaterThanOrEqual(0);
    expect(window.endChar).toBeGreaterThan(window.startChar);
    expect(window.endChar).toBeLessThanOrEqual(sourceLength);
    expect(typeof window.titlePrefix).toBe("string");
    expect(window.titlePrefix.length).toBeGreaterThan(0);
    expect(typeof window.text).toBe("string");
    expect(window.text.length).toBeGreaterThan(0);
    expect(window.boilerplateRatio).toBeGreaterThanOrEqual(0);
    expect(window.boilerplateRatio).toBeLessThanOrEqual(1);
  }
}

function assertBoilerplateNeverBeatsClean(
  boilerplate: DocumentAggregationResult,
  clean: DocumentAggregationResult,
): void {
  expect(boilerplate.boilerplateDemoted).toBe(true);
  expect(clean.boilerplateDemoted).toBe(false);
  expect(clean.maxPScore).toBeGreaterThan(boilerplate.maxPScore);
  expect(clean.pooledContextualScore).toBeGreaterThan(
    boilerplate.pooledContextualScore,
  );
}

describe("p79-passage-aggregation independent negative controls", () => {
  test("frozen passage aggregation schema constant is exact", () => {
    expect(P79_PASSAGE_AGGREGATION_SCHEMA).toBe(
      "cortex/p79-passage-aggregation@1",
    );
  });

  test("high boilerplateRatio demotes otherwise identical window text", () => {
    const texts = [
      "fiduciary disclosure alpha record",
      "fiduciary disclosure beta record",
      "fiduciary disclosure gamma record",
    ];
    const boilerplate = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows("doc-ratio-high", texts, 0.95),
    });
    const clean = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows("doc-ratio-low", texts, 0.05),
    });

    assertResultShape(boilerplate, "doc-ratio-high", 3);
    assertResultShape(clean, "doc-ratio-low", 3);
    expect(boilerplate.boilerplateDemoted).toBe(true);
    expect(clean.boilerplateDemoted).toBe(false);
    expect(clean.maxPScore).toBeGreaterThan(boilerplate.maxPScore);
    expect(clean.pooledContextualScore).toBeGreaterThan(
      boilerplate.pooledContextualScore,
    );
  });

  test("repeated boilerplate document never beats clean unique-field document", () => {
    const boilerplate = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows(
        "doc-boilerplate-heavy",
        Array.from({ length: 4 }, () => BOILERPLATE_TEXT),
        0.95,
      ),
    });
    const clean = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows(
        "doc-clean-unique-field",
        uniqueFieldTexts(4),
        0.02,
      ),
    });

    assertResultShape(boilerplate, "doc-boilerplate-heavy", 4);
    assertResultShape(clean, "doc-clean-unique-field", 4);
    expect(clean.maxPScore).toBeGreaterThan(0);
    assertBoilerplateNeverBeatsClean(boilerplate, clean);
  });

  test("idfMap does not neutralize boilerplate demotion", () => {
    const idfMap = {
      fiduciary: 1,
      disclosure: 1,
      helios: 1,
      aurora: 1,
      zephyr: 1,
    } as const;
    const boilerplate = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows(
        "doc-boilerplate-idf",
        Array.from({ length: 3 }, () => BOILERPLATE_TEXT),
        0.95,
      ),
      idfMap,
    });
    const clean = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows("doc-clean-idf", uniqueFieldTexts(3), 0.02),
      idfMap,
    });

    assertResultShape(boilerplate, "doc-boilerplate-idf", 3);
    assertResultShape(clean, "doc-clean-idf", 3);
    assertBoilerplateNeverBeatsClean(boilerplate, clean);
  });

  test("mixed document selects clean unique-field window over repeated boilerplate windows", () => {
    const pureBoilerplate = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows(
        "doc-pure-boilerplate",
        Array.from({ length: 3 }, () => BOILERPLATE_TEXT),
        0.95,
      ),
    });
    const mixed = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows(
        "doc-mixed-unique-field",
        [
          BOILERPLATE_TEXT,
          BOILERPLATE_TEXT,
          BOILERPLATE_TEXT,
          "helios aurora zephyr unique field",
        ],
        [0.95, 0.95, 0.95, 0.02],
      ),
    });

    assertResultShape(pureBoilerplate, "doc-pure-boilerplate", 3);
    assertResultShape(mixed, "doc-mixed-unique-field", 4);
    expect(pureBoilerplate.boilerplateDemoted).toBe(true);
    expect(mixed.boilerplateDemoted).toBe(true);
    expect(mixed.bestWindowIndex).toBe(3);
    for (let index = 0; index < 3; index += 1) {
      expect(mixed.windowScores[3]).toBeGreaterThan(mixed.windowScores[index]!);
    }
    expect(mixed.maxPScore).toBeGreaterThan(pureBoilerplate.maxPScore);
    expect(mixed.pooledContextualScore).toBeGreaterThan(
      pureBoilerplate.pooledContextualScore,
    );
  });

  test("more repeated boilerplate windows still never beat the clean unique-field document", () => {
    const clean = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: makeWindows("doc-clean-reference", uniqueFieldTexts(8), 0.02),
    });
    assertResultShape(clean, "doc-clean-reference", 8);
    expect(clean.boilerplateDemoted).toBe(false);

    for (const count of [1, 2, 4, 8] as const) {
      const boilerplate = scorePassageAggregation({
        queryTokens: QUERY_TOKENS,
        windows: makeWindows(
          `doc-boilerplate-${count}`,
          Array.from({ length: count }, () => BOILERPLATE_TEXT),
          0.95,
        ),
      });
      assertResultShape(boilerplate, `doc-boilerplate-${count}`, count);
      assertBoilerplateNeverBeatsClean(boilerplate, clean);
    }
  });

  test("builder windows stay bounded and preserve demotion end-to-end", () => {
    const title = "Long Filing";
    const boilerplateText = Array.from(
      { length: 30 },
      () => BOILERPLATE_TEXT,
    ).join(" ");
    const cleanText = Array.from({ length: 30 }, (_, index) => {
      const base = uniqueFieldTexts(1)[0]!;
      return `${base} segment${index}`;
    }).join(" ");

    const boilerplateWindows = buildContextualPassageWindows({
      docId: "doc-built-boilerplate",
      title,
      text: boilerplateText,
      windowChars: 120,
      overlapChars: 20,
      maxWindows: 6,
    });
    const cleanWindows = buildContextualPassageWindows({
      docId: "doc-built-clean",
      title,
      text: cleanText,
      windowChars: 120,
      overlapChars: 20,
      maxWindows: 6,
    });

    assertBuiltWindowShape(
      boilerplateWindows,
      "doc-built-boilerplate",
      boilerplateText.length,
      6,
    );
    assertBuiltWindowShape(
      cleanWindows,
      "doc-built-clean",
      cleanText.length,
      6,
    );
    expect(boilerplateWindows.length).toBeGreaterThan(1);
    expect(cleanWindows.length).toBeGreaterThan(1);

    const boilerplate = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: boilerplateWindows.map((window) => ({
        ...window,
        boilerplateRatio: 0.95,
      })),
    });
    const clean = scorePassageAggregation({
      queryTokens: QUERY_TOKENS,
      windows: cleanWindows.map((window) => ({
        ...window,
        boilerplateRatio: 0.02,
      })),
    });

    assertResultShape(boilerplate, "doc-built-boilerplate", boilerplateWindows.length);
    assertResultShape(clean, "doc-built-clean", cleanWindows.length);
    assertBoilerplateNeverBeatsClean(boilerplate, clean);

    const bounded = buildContextualPassageWindows({
      docId: "doc-bounded",
      title,
      text: boilerplateText,
      windowChars: 80,
      overlapChars: 10,
      maxWindows: 2,
    });
    const expanded = buildContextualPassageWindows({
      docId: "doc-expanded",
      title,
      text: boilerplateText,
      windowChars: 80,
      overlapChars: 10,
      maxWindows: 64,
    });
    assertBuiltWindowShape(bounded, "doc-bounded", boilerplateText.length, 2);
    expect(bounded.length).toBe(2);
    expect(expanded.length).toBeGreaterThan(bounded.length);
  });
});
