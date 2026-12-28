/**
 * P98 answer-calibration receipt negative controls.
 * Independent consumer suite: a valid pinned calibration passes, while a
 * reader refusal counted as a strict empty answer is rejected.
 */
import { describe, expect, test } from "bun:test";
import { verifyAnswerCalibrationReceipt } from "../src/p98-answer-audit.ts";

type Receipt = Parameters<typeof verifyAnswerCalibrationReceipt>[0];

function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    readerId: "reader-v1",
    judgeId: "judge-v1",
    promptHash: "a".repeat(64),
    humanPassCount: 60,
    humanFailCount: 40,
    tpr: 0.92,
    tnr: 0.88,
    orderSwapDelta: 0.01,
    strictEmptyCount: 24,
    readerRefusalCount: 6,
    totalNegativeCount: 30,
    ...overrides,
  };
}

function expectRejected(overrides: Partial<Receipt>): void {
  const result = verifyAnswerCalibrationReceipt(makeReceipt(overrides));
  expect(result.ok).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
}

describe("p98 answer calibration negative controls", () => {
  test("accepts valid calibration with refusals separate from strict empty", () => {
    const result = verifyAnswerCalibrationReceipt(makeReceipt());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("rejects reader refusals counted as strict empty answers", () => {
    // 30 strict-empty + 6 refusals exceeds 30 negatives: refusals were folded in.
    expectRejected({
      strictEmptyCount: 30,
      readerRefusalCount: 6,
      totalNegativeCount: 30,
    });
  });

  test("rejects calibration below the minimum human sample size", () => {
    expectRejected({ humanPassCount: 29, humanFailCount: 30 });
    expectRejected({ humanPassCount: 60, humanFailCount: 29 });
  });

  test("rejects calibration below the TPR, TNR or order-swap thresholds", () => {
    expectRejected({ tpr: 0.89 });
    expectRejected({ tnr: 0.84 });
    expectRejected({ orderSwapDelta: 0.03 });
  });
});
