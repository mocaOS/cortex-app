/**
 * Independent negative/failure controls for indivisible proof packing.
 *
 * Consumes only the frozen symbols from "../src/p78-proof-packing.ts".
 * Proves that an over-budget proof path is dropped as one indivisible whole
 * (no partial span truncation and truncatedDetected stays false), and that
 * two proof paths sharing a supporting span serialize its text only once
 * (duplicatedTextDetected stays false).
 */

import { describe, expect, test } from "bun:test";

import {
  P78_PROOF_PACKING_SCHEMA,
  packIndivisibleProofPaths,
  type IndivisibleProofPath,
  type ProofPackingResult,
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

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("packIndivisibleProofPaths negative controls", () => {
  test("an over-budget path is dropped wholesale, never truncated to fit", () => {
    const oversized = path("path-oversized", 0.99, [
      span("span-over-a", "OVERSIZED-FIRST-SPAN-SENTINEL", 6),
      span("span-over-b", "OVERSIZED-SECOND-SPAN-SENTINEL", 5),
    ]);
    const fitting = path("path-fitting", 0.4, [
      span("span-fit-a", "FITTING-FIRST-SPAN-SENTINEL", 1),
      span("span-fit-b", "FITTING-SECOND-SPAN-SENTINEL", 2),
    ]);

    const result: ProofPackingResult = packIndivisibleProofPaths(
      [oversized, fitting],
      10,
    );

    expect(result.schema).toBe(P78_PROOF_PACKING_SCHEMA);
    expect(result.budgetTokens).toBe(10);
    expect(result.droppedPathIds).toContain("path-oversized");
    expect(result.packedPathIds).not.toContain("path-oversized");
    expect(result.packedPathIds).toContain("path-fitting");

    // No span from the oversized path survived, and none was shortened.
    const packedSpanIds = result.packedSpans.map((piece) => piece.spanId);
    expect(packedSpanIds).not.toContain("span-over-a");
    expect(packedSpanIds).not.toContain("span-over-b");
    expect(packedSpanIds.sort()).toEqual(["span-fit-a", "span-fit-b"]);

    // Every packed span matches an original span exactly (no partial tokens/text).
    const originals = new Map<string, ProofSpanPiece>(
      [...oversized.spans, ...fitting.spans].map((piece) => [
        piece.spanId,
        piece,
      ]),
    );
    for (const piece of result.packedSpans) {
      expect(piece).toEqual(originals.get(piece.spanId)!);
    }

    // The oversized path's text is absent from the serialized payload.
    const serialized = JSON.stringify(result.packedSpans);
    expect(occurrences(serialized, "OVERSIZED-FIRST-SPAN-SENTINEL")).toBe(0);
    expect(occurrences(serialized, "OVERSIZED-SECOND-SPAN-SENTINEL")).toBe(0);

    expect(result.usedTokens).toBe(3);
    expect(result.usedTokens).toBeLessThanOrEqual(result.budgetTokens);
    expect(result.totalSupportGain).toBeCloseTo(0.4, 10);
    expect(result.truncatedDetected).toBe(false);
  });

  test("a path one token over budget packs zero spans and reports no truncation", () => {
    const barelyOversized = path("path-barely-over", 0.8, [
      span("span-bare-a", "BARELY-OVER-A-SENTINEL", 4),
      span("span-bare-b", "BARELY-OVER-B-SENTINEL", 6),
    ]);

    const result = packIndivisibleProofPaths([barelyOversized], 9);

    expect(result.schema).toBe(P78_PROOF_PACKING_SCHEMA);
    expect(result.budgetTokens).toBe(9);
    expect(result.packedPathIds).toEqual([]);
    expect(result.packedSpans).toEqual([]);
    expect(result.droppedPathIds).toContain("path-barely-over");
    expect(result.usedTokens).toBe(0);
    expect(result.totalSupportGain).toBe(0);
    expect(result.truncatedDetected).toBe(false);
    expect(result.duplicatedTextDetected).toBe(false);
  });

  test("two paths sharing a supporting span serialize its text only once", () => {
    const sharedText =
      "SHARED-SUPPORTING-SPAN-SENTINEL renewal requires written notice";
    const shared = span("span-shared", sharedText, 4);

    const first = path("path-first", 0.7, [
      shared,
      span("span-unique-first", "UNIQUE-FIRST-PATH-SENTINEL", 2),
    ]);
    const second = path("path-second", 0.6, [
      shared,
      span("span-unique-second", "UNIQUE-SECOND-PATH-SENTINEL", 2),
    ]);

    // Unique-token budget (4 + 2 + 2 = 8) is smaller than the naive
    // duplicated total (12), so both paths fit only if the shared span is
    // serialized once.
    const result = packIndivisibleProofPaths([first, second], 8);

    expect(result.schema).toBe(P78_PROOF_PACKING_SCHEMA);
    expect(result.budgetTokens).toBe(8);
    expect(result.packedPathIds).toContain("path-first");
    expect(result.packedPathIds).toContain("path-second");
    expect(result.droppedPathIds).toEqual([]);

    const sharedSpans = result.packedSpans.filter(
      (piece) => piece.spanId === "span-shared",
    );
    expect(sharedSpans).toHaveLength(1);
    expect(sharedSpans[0]?.text).toBe(sharedText);

    const sharedTextSpans = result.packedSpans.filter(
      (piece) => piece.text === sharedText,
    );
    expect(sharedTextSpans).toHaveLength(1);
    expect(occurrences(JSON.stringify(result.packedSpans), sharedText)).toBe(1);

    // Unique supporting spans from each path remain present exactly once.
    expect(
      result.packedSpans.filter(
        (piece) => piece.spanId === "span-unique-first",
      ),
    ).toHaveLength(1);
    expect(
      result.packedSpans.filter(
        (piece) => piece.spanId === "span-unique-second",
      ),
    ).toHaveLength(1);

    expect(result.duplicatedTextDetected).toBe(false);
    expect(result.usedTokens).toBe(8);
    expect(result.usedTokens).toBeLessThanOrEqual(result.budgetTokens);
    expect(result.truncatedDetected).toBe(false);
    expect(result.totalSupportGain).toBeCloseTo(1.3, 10);
  });
});
