import { describe, expect, test } from "bun:test";

import {
  P79_PASSAGE_AGGREGATION_SCHEMA,
  buildContextualPassageWindows,
  scorePassageAggregation,
  type DocumentAggregationResult,
  type PassageWindow,
} from "../src/p79-passage-aggregation.ts";

function manualWindow(overrides: Partial<PassageWindow> = {}): PassageWindow {
  return {
    docId: "doc-1",
    windowIndex: 0,
    startChar: 0,
    endChar: 10,
    titlePrefix: "",
    text: "",
    boilerplateRatio: 0,
    ...overrides,
  };
}

describe("buildContextualPassageWindows", () => {
  test("slides overlapping windows using stride windowChars - overlapChars", () => {
    const words = Array.from({ length: 120 }, (_, index) => `token${index}`).join(" ");
    const windows = buildContextualPassageWindows({
      docId: "doc-slide",
      title: "  Study Title  ",
      text: words,
      windowChars: 100,
      overlapChars: 40,
      maxWindows: 10,
    });

    expect(windows.length).toBeGreaterThan(1);
    expect(windows.length).toBeLessThanOrEqual(10);

    for (let index = 0; index < windows.length; index += 1) {
      const window = windows[index]!;
      expect(window.docId).toBe("doc-slide");
      expect(window.windowIndex).toBe(index);
      expect(window.titlePrefix).toBe("Study Title");
      expect(window.endChar).toBe(Math.min(words.length, window.startChar + 100));
      expect(window.endChar - window.startChar).toBeLessThanOrEqual(100);
      expect(window.text).toBe(words.slice(window.startChar, window.endChar));
    }

    for (let index = 1; index < windows.length; index += 1) {
      expect(windows[index]!.startChar - windows[index - 1]!.startChar).toBe(60);
      expect(windows[index]!.startChar).toBeLessThan(windows[index - 1]!.endChar);
    }
  });

  test("captures evidence spanning two adjacent window boundaries in an overlapping window", () => {
    const evidence = "needle evidence";
    const text = `${"a".repeat(112)} ${evidence} ${"c".repeat(150)}`;
    const windows = buildContextualPassageWindows({
      docId: "doc-span",
      text,
      windowChars: 120,
      overlapChars: 40,
      maxWindows: 10,
    });

    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(windows[0]!.startChar).toBe(0);
    expect(windows[0]!.endChar).toBe(120);
    expect(windows[1]!.startChar).toBe(80);

    expect(windows[0]!.text.includes(evidence)).toBe(false);
    const spanningWindowIndex = windows.findIndex((window) => window.text.includes(evidence));
    expect(spanningWindowIndex).toBe(1);

    const result = scorePassageAggregation({
      queryTokens: ["needle", "evidence"],
      windows,
    });
    expect(result.bestWindowIndex).toBe(spanningWindowIndex);
    expect(result.maxPScore).toBeCloseTo(
      1 - 0.65 * windows[spanningWindowIndex]!.boilerplateRatio,
      10,
    );
    expect(result.maxPScore).toBeGreaterThan(0.8);
  });

  test("caps the window count and handles short, empty and overlapping inputs", () => {
    expect(buildContextualPassageWindows({ docId: "d", text: "" })).toEqual([]);
    expect(
      buildContextualPassageWindows({
        docId: "d",
        text: "x".repeat(100),
        windowChars: 10,
        overlapChars: 0,
        maxWindows: 0,
      }),
    ).toEqual([]);

    const short = buildContextualPassageWindows({ docId: "short", text: "tiny document" });
    expect(short).toHaveLength(1);
    expect(short[0]!.startChar).toBe(0);
    expect(short[0]!.endChar).toBe("tiny document".length);
    expect(short[0]!.text).toBe("tiny document");
    expect(short[0]!.titlePrefix).toBe("");

    const capped = buildContextualPassageWindows({
      docId: "capped",
      text: "abcdefghij".repeat(10),
      windowChars: 10,
      overlapChars: 0,
      maxWindows: 3,
    });
    expect(capped).toHaveLength(3);
    expect(capped.map((window) => window.startChar)).toEqual([0, 10, 20]);

    const denseOverlap = buildContextualPassageWindows({
      docId: "dense",
      text: "abcdef",
      windowChars: 3,
      overlapChars: 5,
      maxWindows: 10,
    });
    expect(denseOverlap.map((window) => window.startChar)).toEqual([0, 1, 2, 3]);
    expect(denseOverlap.map((window) => window.endChar)).toEqual([3, 4, 5, 6]);
  });

  test("computes cross-window boilerplate ratio from tokens repeated in at least half of windows", () => {
    const blockA = "shared alpha beta uuuuu";
    const blockB = "shared alpha beta vvvvv";
    const blockC = "shared alpha beta wwwww";
    expect(blockA.length).toBe(23);
    expect(blockB.length).toBe(23);
    expect(blockC.length).toBe(23);

    const text = `${blockA} ${blockB} ${blockC}`;
    const windows = buildContextualPassageWindows({
      docId: "doc-boilerplate",
      text,
      windowChars: 24,
      overlapChars: 0,
      maxWindows: 10,
    });

    expect(windows).toHaveLength(3);
    expect(windows.map((window) => window.text.trim())).toEqual([blockA, blockB, blockC]);
    for (const window of windows) {
      expect(window.boilerplateRatio).toBeCloseTo(3 / 4, 10);
    }
  });

  test("uses internal n-gram repetition when fewer than three windows exist", () => {
    const repeated = buildContextualPassageWindows({
      docId: "doc-internal",
      text: "header footer header footer header footer unique",
      windowChars: 400,
      overlapChars: 120,
    });
    expect(repeated).toHaveLength(1);
    expect(repeated[0]!.boilerplateRatio).toBeCloseTo(6 / 7, 10);
    expect(repeated[0]!.boilerplateRatio).toBeGreaterThanOrEqual(0.4);

    const distinct = buildContextualPassageWindows({
      docId: "doc-internal-clean",
      text: "alpha beta gamma delta",
      windowChars: 400,
      overlapChars: 120,
    });
    expect(distinct).toHaveLength(1);
    expect(distinct[0]!.boilerplateRatio).toBe(0);

    const block = "alpha beta gamma delta";
    expect(block.length).toBe(22);
    const twoWindows = buildContextualPassageWindows({
      docId: "doc-two",
      text: `${block} ${block}`,
      windowChars: 23,
      overlapChars: 0,
    });
    expect(twoWindows).toHaveLength(2);
    // With only two windows, shared tokens (50% of windows) are not treated as
    // cross-window boilerplate; internal n-gram repetition is unique here.
    expect(twoWindows.every((window) => window.boilerplateRatio === 0)).toBe(true);
  });
});

describe("scorePassageAggregation", () => {
  test("scores contextual title prefix and body tokens as unique query-term coverage", () => {
    const window = manualWindow({
      titlePrefix: "oncology",
      text: "patient record",
    });

    const titleOnly = scorePassageAggregation({ queryTokens: ["oncology"], windows: [window] });
    expect(titleOnly.maxPScore).toBeCloseTo(1, 10);
    expect(titleOnly.bestWindowIndex).toBe(0);

    const both = scorePassageAggregation({
      queryTokens: ["oncology", "patient"],
      windows: [window],
    });
    expect(both.maxPScore).toBeCloseTo(1, 10);

    const missing = scorePassageAggregation({ queryTokens: ["cardiology"], windows: [window] });
    expect(missing.maxPScore).toBe(0);
    expect(missing.pooledContextualScore).toBe(0);

    const built = buildContextualPassageWindows({
      docId: "doc-title",
      title: "Oncology Protocol",
      text: "patient record with details",
    });
    const builtScore = scorePassageAggregation({
      queryTokens: ["protocol", "record"],
      windows: built,
    });
    expect(builtScore.maxPScore).toBeCloseTo(1, 10);
  });

  test("weights unique query terms by idfMap and deduplicates repeated query tokens", () => {
    const windows = [
      manualWindow({ windowIndex: 0, text: "hepcidin trial" }),
      manualWindow({ windowIndex: 1, text: "common marker" }),
    ];
    const result: DocumentAggregationResult = scorePassageAggregation({
      queryTokens: ["hepcidin", "common", "common"],
      windows,
      idfMap: { hepcidin: 10, common: 1 },
    });

    expect(result.schema).toBe(P79_PASSAGE_AGGREGATION_SCHEMA);
    expect(result.docId).toBe("doc-1");
    expect(result.windowScores).toHaveLength(2);
    expect(result.windowScores[0]).toBeCloseTo(10 / 11, 10);
    expect(result.windowScores[1]).toBeCloseTo(1 / 11, 10);
    expect(result.maxPScore).toBeCloseTo(10 / 11, 10);
    expect(result.bestWindowIndex).toBe(0);
    expect(result.pooledContextualScore).toBeCloseTo(0.7 * (10 / 11) + 0.3 * (1 / 11), 10);

    const deduped = scorePassageAggregation({
      queryTokens: ["alpha", "alpha", "beta"],
      windows: [manualWindow({ text: "beta only" })],
    });
    expect(deduped.windowScores[0]).toBeCloseTo(0.5, 10);
  });

  test("damps boilerplate windows and prevents repeated boilerplate displacing a unique field", () => {
    const windows = [
      manualWindow({
        windowIndex: 0,
        startChar: 0,
        endChar: 18,
        text: "shared boilerplate",
        boilerplateRatio: 0.8,
      }),
      manualWindow({
        windowIndex: 1,
        startChar: 18,
        endChar: 38,
        text: "unique field 8842",
        boilerplateRatio: 0.1,
      }),
    ];
    const result = scorePassageAggregation({
      queryTokens: ["shared", "unique"],
      windows,
    });

    expect(result.windowScores[0]).toBeCloseTo(0.5 * (1 - 0.65 * 0.8), 10);
    expect(result.windowScores[1]).toBeCloseTo(0.5 * (1 - 0.65 * 0.1), 10);
    expect(result.bestWindowIndex).toBe(1);
    expect(result.maxPScore).toBeCloseTo(0.5 * (1 - 0.65 * 0.1), 10);
    expect(result.maxPScore).toBeGreaterThan(result.windowScores[0]!);
    expect(result.boilerplateDemoted).toBe(true);
    expect(result.pooledContextualScore).toBeCloseTo(
      0.7 * result.windowScores[1]! + 0.3 * result.windowScores[0]!,
      10,
    );
  });

  test("demotes repeated boilerplate windows in an end-to-end built document", () => {
    const boilerplateBlock = "shared clause alpha beta";
    const uniqueBlock = "zxqv patient code fields";
    expect(boilerplateBlock.length).toBe(24);
    expect(uniqueBlock.length).toBe(24);

    const windows = buildContextualPassageWindows({
      docId: "doc-field",
      title: "Record",
      text: `${boilerplateBlock} ${boilerplateBlock} ${uniqueBlock}`,
      windowChars: 25,
      overlapChars: 0,
      maxWindows: 10,
    });
    expect(windows).toHaveLength(3);
    expect(windows[0]!.boilerplateRatio).toBe(1);
    expect(windows[1]!.boilerplateRatio).toBe(1);
    expect(windows[2]!.boilerplateRatio).toBe(0);

    const result = scorePassageAggregation({
      queryTokens: ["shared", "zxqv"],
      windows,
      idfMap: { shared: 1, zxqv: 10 },
    });

    expect(result.boilerplateDemoted).toBe(true);
    expect(result.bestWindowIndex).toBe(2);
    expect(windows[result.bestWindowIndex]!.text).toContain("zxqv");
    expect(result.windowScores[2]).toBeCloseTo(10 / 11, 10);
    expect(result.windowScores[0]).toBeCloseTo((1 / 11) * (1 - 0.65), 10);
    expect(result.maxPScore).toBeGreaterThan(result.windowScores[0]!);
  });

  test("flags boilerplateDemoted at the 0.4 ratio threshold and clamps damping", () => {
    const below = scorePassageAggregation({
      queryTokens: ["alpha"],
      windows: [manualWindow({ text: "alpha", boilerplateRatio: 0.39 })],
    });
    expect(below.boilerplateDemoted).toBe(false);

    const atThreshold = scorePassageAggregation({
      queryTokens: ["alpha"],
      windows: [manualWindow({ text: "alpha", boilerplateRatio: 0.4 })],
    });
    expect(atThreshold.boilerplateDemoted).toBe(true);
    expect(atThreshold.windowScores[0]).toBeCloseTo(1 - 0.65 * 0.4, 10);

    const clamped = scorePassageAggregation({
      queryTokens: ["alpha"],
      windows: [manualWindow({ text: "alpha", boilerplateRatio: 1.5 })],
    });
    expect(clamped.windowScores[0]).toBeCloseTo(0.35, 10);
    expect(clamped.boilerplateDemoted).toBe(true);
  });

  test("computes pooled score from the top two windows and breaks ties by earliest window", () => {
    const windows = [
      manualWindow({ windowIndex: 0, text: "alpha beta" }),
      manualWindow({ windowIndex: 1, text: "alpha" }),
      manualWindow({ windowIndex: 2, text: "alpha" }),
    ];
    const result = scorePassageAggregation({
      queryTokens: ["alpha", "beta"],
      windows,
    });

    expect(result.windowScores).toEqual([1, 0.5, 0.5]);
    expect(result.maxPScore).toBeCloseTo(1, 10);
    expect(result.bestWindowIndex).toBe(0);
    expect(result.pooledContextualScore).toBeCloseTo(0.7 * 1 + 0.3 * 0.5, 10);
    expect(result.boilerplateDemoted).toBe(false);

    const tie = scorePassageAggregation({
      queryTokens: ["alpha"],
      windows: [
        manualWindow({ windowIndex: 0, text: "alpha" }),
        manualWindow({ windowIndex: 1, text: "alpha" }),
      ],
    });
    expect(tie.windowScores).toEqual([1, 1]);
    expect(tie.bestWindowIndex).toBe(0);
    expect(tie.pooledContextualScore).toBeCloseTo(1, 10);

    const single = scorePassageAggregation({
      queryTokens: ["alpha"],
      windows: [manualWindow({ text: "alpha" })],
    });
    expect(single.maxPScore).toBeCloseTo(1, 10);
    expect(single.pooledContextualScore).toBeCloseTo(0.7, 10);
  });

  test("handles empty windows and empty queries deterministically", () => {
    const empty = scorePassageAggregation({ queryTokens: ["alpha"], windows: [] });
    expect(empty.schema).toBe(P79_PASSAGE_AGGREGATION_SCHEMA);
    expect(empty.docId).toBe("");
    expect(empty.maxPScore).toBe(0);
    expect(empty.pooledContextualScore).toBe(0);
    expect(empty.bestWindowIndex).toBe(-1);
    expect(empty.boilerplateDemoted).toBe(false);
    expect(empty.windowScores).toEqual([]);

    const noQuery = scorePassageAggregation({
      queryTokens: [],
      windows: [
        manualWindow({ windowIndex: 0, text: "alpha" }),
        manualWindow({ windowIndex: 1, text: "beta" }),
      ],
    });
    expect(noQuery.windowScores).toEqual([0, 0]);
    expect(noQuery.maxPScore).toBe(0);
    expect(noQuery.pooledContextualScore).toBe(0);
    expect(noQuery.bestWindowIndex).toBe(0);
  });
});
