/**
 * P98-20 answer calibration — independent positive control.
 * Pure in-memory receipt fixtures; no filesystem, network or model calls.
 */

import { describe, expect, test } from "bun:test";

import { verifyAnswerCalibrationReceipt } from "../src/p98-answer-audit.ts";
const VALID = {
  readerId: "reader-pinned-1",
  judgeId: "judge-independent-1",
  promptHash: "a1".repeat(32),
  humanPassCount: 30,
  humanFailCount: 30,
  tpr: 0.9,
  tnr: 0.85,
  orderSwapDelta: 0.029,
  strictEmptyCount: 8,
  readerRefusalCount: 3,
  totalNegativeCount: 30,
} as const;

describe("verifyAnswerCalibrationReceipt positive control", () => {
  test("accepts a pinned calibration at exact sample and metric floors", () => {
    const result = verifyAnswerCalibrationReceipt({ ...VALID });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("rejects reader refusals counted as strict empty", () => {
    const result = verifyAnswerCalibrationReceipt({
      ...VALID,
      strictEmptyCount: VALID.totalNegativeCount,
      readerRefusalCount: 4,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join(" ")).toMatch(
      /strictEmptyCount|readerRefusalCount|totalNegativeCount|strict empty/i,
    );
  });

  test("accepts separate strict-empty and refusal counts within negatives", () => {
    const result = verifyAnswerCalibrationReceipt({
      ...VALID,
      strictEmptyCount: 12,
      readerRefusalCount: 3,
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test.each([
    ["humanPassCount", { humanPassCount: 29 }],
    ["humanFailCount", { humanFailCount: 29 }],
    ["tpr", { tpr: 0.899 }],
    ["tnr", { tnr: 0.849 }],
    ["orderSwapDelta", { orderSwapDelta: 0.03 }],
  ] as const)("rejects %s below its floor", (field, patch) => {
    const result = verifyAnswerCalibrationReceipt({ ...VALID, ...patch });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.join(" ").toLowerCase()).toContain(field.toLowerCase());
  });
});
