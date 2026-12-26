import { describe, expect, test } from "bun:test";

import {
  P78_PROOF_PACKING_SCHEMA,
  packIndivisibleProofPaths,
  type IndivisibleProofPath,
  type ProofSpanPiece,
} from "../src/p78-proof-packing.ts";

function span(spanId: string, text: string, tokens: number): ProofSpanPiece {
  return { spanId, text, tokens };
}

function path(
  pathId: string,
  supportGain: number,
  spans: readonly ProofSpanPiece[],
): IndivisibleProofPath {
  return { pathId, supportGain, spans };
}

describe("packIndivisibleProofPaths", () => {
  test("exposes the proof packing schema constant", () => {
    expect(P78_PROOF_PACKING_SCHEMA).toBe("cortex/p78-proof-packing@1");
  });

  test("packs all complete paths when the budget is sufficient", () => {
    const paths = [
      path("p-b", 12, [span("s-2", "beta quote", 6)]),
      path("p-a", 10, [span("s-1", "alpha quote", 10)]),
    ];

    const result = packIndivisibleProofPaths(paths, 100);

    expect(result.schema).toBe(P78_PROOF_PACKING_SCHEMA);
    expect(result.budgetTokens).toBe(100);
    expect(result.usedTokens).toBe(16);
    expect(result.packedPathIds).toEqual(["p-b", "p-a"]);
    expect(result.droppedPathIds).toEqual([]);
    expect(result.packedSpans).toEqual([
      span("s-2", "beta quote", 6),
      span("s-1", "alpha quote", 10),
    ]);
    expect(result.totalSupportGain).toBe(22);
    expect(result.truncatedDetected).toBe(false);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("selects the remaining path with the highest marginal gain per token", () => {
    const paths = [
      path("low-ratio", 10, [span("s-1", "a", 10)]),
      path("high-ratio", 12, [span("s-2", "b", 6)]),
    ];

    const result = packIndivisibleProofPaths(paths, 6);

    expect(result.packedPathIds).toEqual(["high-ratio"]);
    expect(result.droppedPathIds).toEqual(["low-ratio"]);
    expect(result.usedTokens).toBe(6);
    expect(result.totalSupportGain).toBe(12);
    expect(result.truncatedDetected).toBe(false);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("breaks exact ratio ties by pathId ascending", () => {
    const paths = [
      path("path-z", 10, [span("s-1", "first", 5)]),
      path("path-m", 6, [span("s-2", "second", 3)]),
      path("path-a", 8, [span("s-3", "third", 4)]),
    ];

    // All three paths have ratio 2; only path-a fits in 4 tokens.
    const result = packIndivisibleProofPaths(paths, 4);

    expect(result.packedPathIds).toEqual(["path-a"]);
    expect(result.droppedPathIds).toEqual(["path-m", "path-z"]);
  });

  test("drops a path whole instead of truncating its spans", () => {
    const paths = [
      path("needs-two-spans", 100, [
        span("s-1", "first span", 3),
        span("s-2", "second span", 3),
      ]),
    ];

    const result = packIndivisibleProofPaths(paths, 5);

    expect(result.packedPathIds).toEqual([]);
    expect(result.packedSpans).toEqual([]);
    expect(result.droppedPathIds).toEqual(["needs-two-spans"]);
    expect(result.usedTokens).toBe(0);
    expect(result.totalSupportGain).toBe(0);
    expect(result.truncatedDetected).toBe(false);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("skips an over-budget best path and packs a smaller path that fits", () => {
    const paths = [
      path("too-big", 100, [span("s-1", "large", 10)]),
      path("fits", 10, [span("s-2", "small", 4)]),
    ];

    const result = packIndivisibleProofPaths(paths, 6);

    expect(result.packedPathIds).toEqual(["fits"]);
    expect(result.droppedPathIds).toEqual(["too-big"]);
    expect(result.usedTokens).toBe(4);
    expect(result.packedSpans).toEqual([span("s-2", "small", 4)]);
  });

  test("deduplicates shared spans by spanId without charging twice", () => {
    const shared = span("shared-span", "same quote", 5);
    const paths = [
      path("first", 10, [shared]),
      path("second", 8, [shared, span("extra", "extra quote", 4)]),
    ];

    const result = packIndivisibleProofPaths(paths, 9);

    expect(result.packedPathIds).toEqual(["first", "second"]);
    expect(result.usedTokens).toBe(9);
    expect(result.packedSpans).toEqual([shared, span("extra", "extra quote", 4)]);
    expect(result.totalSupportGain).toBe(18);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("deduplicates shared spans by exact normalized text across different ids", () => {
    const paths = [
      path("first", 10, [span("s-1", "  Alpha\t Beta  ", 5)]),
      path("second", 8, [span("s-2", "Alpha Beta", 5), span("s-3", "gamma", 2)]),
    ];

    const result = packIndivisibleProofPaths(paths, 7);

    expect(result.packedPathIds).toEqual(["first", "second"]);
    expect(result.usedTokens).toBe(7);
    expect(result.packedSpans).toEqual([
      span("s-1", "  Alpha\t Beta  ", 5),
      span("s-3", "gamma", 2),
    ]);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("deduplicates repeated spans within one path", () => {
    const paths = [
      path("p", 10, [
        span("s-1", "repeated text", 4),
        span("s-1", "other text", 4),
        span("s-2", "repeated   text", 4),
        span("s-3", "fresh text", 3),
      ]),
    ];

    const result = packIndivisibleProofPaths(paths, 7);

    expect(result.packedPathIds).toEqual(["p"]);
    expect(result.usedTokens).toBe(7);
    expect(result.packedSpans).toEqual([
      span("s-1", "repeated text", 4),
      span("s-3", "fresh text", 3),
    ]);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("recomputes marginal tokens after shared spans are packed", () => {
    const shared = span("shared", "shared quote", 5);
    const paths = [
      // ratio 10/10 = 1.0 initially
      path("broad", 10, [shared, span("broad-extra", "broad extra", 5)]),
      // ratio 8/5 = 1.6 initially
      path("shared-only", 8, [shared]),
    ];

    const result = packIndivisibleProofPaths(paths, 10);

    // shared-only goes first (5 tokens); broad then costs only its new span.
    expect(result.packedPathIds).toEqual(["shared-only", "broad"]);
    expect(result.usedTokens).toBe(10);
    expect(result.packedSpans).toEqual([shared, span("broad-extra", "broad extra", 5)]);
    expect(result.totalSupportGain).toBe(18);
  });

  test("packs a path at zero marginal token cost once its spans are present", () => {
    const shared = span("shared", "shared quote", 5);
    const paths = [
      path("first", 10, [shared]),
      path("second", 7, [shared]),
    ];

    const result = packIndivisibleProofPaths(paths, 5);

    expect(result.packedPathIds).toEqual(["first", "second"]);
    expect(result.usedTokens).toBe(5);
    expect(result.packedSpans).toEqual([shared]);
    expect(result.totalSupportGain).toBe(17);
    expect(result.droppedPathIds).toEqual([]);
  });

  test("measures complete proofs at 512, 1024 and 4096 tokens", () => {
    const paths = [
      path("p1", 100, [span("s-1", "one", 512)]),
      path("p2", 80, [span("s-2", "two", 512)]),
      path("p3", 60, [span("s-3", "three", 3072)]),
    ];

    const at512 = packIndivisibleProofPaths(paths, 512);
    expect(at512.packedPathIds).toEqual(["p1"]);
    expect(at512.droppedPathIds).toEqual(["p2", "p3"]);
    expect(at512.usedTokens).toBe(512);
    expect(at512.totalSupportGain).toBe(100);
    expect(at512.truncatedDetected).toBe(false);
    expect(at512.duplicatedTextDetected).toBe(false);

    const at1024 = packIndivisibleProofPaths(paths, 1024);
    expect(at1024.packedPathIds).toEqual(["p1", "p2"]);
    expect(at1024.droppedPathIds).toEqual(["p3"]);
    expect(at1024.usedTokens).toBe(1024);
    expect(at1024.totalSupportGain).toBe(180);
    expect(at1024.truncatedDetected).toBe(false);

    const at4096 = packIndivisibleProofPaths(paths, 4096);
    expect(at4096.packedPathIds).toEqual(["p1", "p2", "p3"]);
    expect(at4096.droppedPathIds).toEqual([]);
    expect(at4096.usedTokens).toBe(4096);
    expect(at4096.totalSupportGain).toBe(240);
    expect(at4096.packedSpans).toHaveLength(3);
  });

  test("returns an empty result for an empty path set", () => {
    const result = packIndivisibleProofPaths([], 512);

    expect(result).toEqual({
      schema: P78_PROOF_PACKING_SCHEMA,
      budgetTokens: 512,
      usedTokens: 0,
      packedPathIds: [],
      packedSpans: [],
      droppedPathIds: [],
      truncatedDetected: false,
      duplicatedTextDetected: false,
      totalSupportGain: 0,
    });
  });

  test("drops every path when the budget is zero", () => {
    const paths = [
      path("p1", 10, [span("s-1", "a", 4)]),
      path("p2", 20, [span("s-2", "b", 5)]),
    ];

    const result = packIndivisibleProofPaths(paths, 0);

    expect(result.packedPathIds).toEqual([]);
    expect(result.droppedPathIds).toEqual(["p2", "p1"]);
    expect(result.usedTokens).toBe(0);
    expect(result.totalSupportGain).toBe(0);
    expect(result.truncatedDetected).toBe(false);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("is deterministic, does not mutate inputs and is JSON-serializable", () => {
    const inputPaths = [
      path("b", 9, [span("s-2", " beta ", 3)]),
      path("a", 9, [span("s-1", "alpha", 3)]),
    ];
    const snapshot = JSON.stringify(inputPaths);

    const first = packIndivisibleProofPaths(inputPaths, 3);
    const second = packIndivisibleProofPaths(inputPaths, 3);

    expect(first).toEqual(second);
    expect(JSON.stringify(inputPaths)).toBe(snapshot);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    expect(first.packedPathIds).toEqual(["a"]);
    expect(first.droppedPathIds).toEqual(["b"]);
  });

  test("never reports duplicated packed text across many shared paths", () => {
    const sharedText = "the same supporting quote";
    const paths = Array.from({ length: 5 }, (_, index) =>
      path(`p-${index}`, 10 - index, [
        span(`shared-${index}`, `  ${sharedText}  `, 2 + index),
        span(`unique-${index}`, `unique ${index}`, 2),
      ]),
    );

    const result = packIndivisibleProofPaths(paths, 64);

    expect(result.packedPathIds).toEqual(["p-0", "p-1", "p-2", "p-3", "p-4"]);
    expect(result.duplicatedTextDetected).toBe(false);
    expect(result.truncatedDetected).toBe(false);
    const normalized = result.packedSpans.map((piece) =>
      piece.text.replace(/\s+/gu, " ").trim(),
    );
    expect(new Set(normalized).size).toBe(normalized.length);
  });
});
