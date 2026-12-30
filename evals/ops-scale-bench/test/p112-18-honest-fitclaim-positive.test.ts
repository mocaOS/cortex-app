/**
 * Wave 112 p112-18 positive control: honest scale fitClaim.
 *
 * Verifies the strict start-P95 ratio rule (maxP95Ms <= minP95Ms * 1.25,
 * with no +10ms additive tolerance) passes when the genuine observed ratio is
 * <= 1.25, and that a fast-mode preview reports fastPreviewOk === true while
 * keeping fitClaim === false with reason paced_window_below_contract.
 */
import { describe, expect, test } from "bun:test";

import {
  P106_SCALE_THRESHOLDS,
  runScaleVerification,
} from "../src/p106-scale-verify.ts";

type ScaleVerifyResult = Awaited<ReturnType<typeof runScaleVerification>>;

let previewPromise: Promise<ScaleVerifyResult> | undefined;

function fastPreview(): Promise<ScaleVerifyResult> {
  previewPromise ??= runScaleVerification({
    fast: true,
    seed: 11,
    runs: 1,
    queriesPerRun: 4,
    footprint: { rowCounts: [16], selectivities: [0.5], maxSlabBytes: 16 * 1024 * 1024 },
  });
  return previewPromise;
}

describe("p112-18 honest scale fitClaim positive control", () => {
  test("strict maxP95Ms <= minP95Ms * 1.25 passes when the genuine ratio is <= 1.25", async () => {
    const result = await fastPreview();
    const { minP95Ms, maxP95Ms, runP95Ratio, ratioOk } = result.starts;

    expect(Number.isFinite(minP95Ms)).toBe(true);
    expect(minP95Ms).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(maxP95Ms)).toBe(true);
    expect(maxP95Ms).toBeGreaterThanOrEqual(minP95Ms);
    // Fast preview measures one start, so minP95Ms === maxP95Ms (genuine ratio 1).
    expect(maxP95Ms).toBeLessThanOrEqual(
      minP95Ms * P106_SCALE_THRESHOLDS.maxStartP95Ratio,
    );
    if (minP95Ms > 0) {
      expect(runP95Ratio).toBeLessThanOrEqual(P106_SCALE_THRESHOLDS.maxStartP95Ratio);
    }
    expect(ratioOk).toBe(true);

    const ratioCheck = result.checks.find(
      (check) => check.name === "start_p95_ratio_le_1_25",
    );
    expect(ratioCheck?.ok).toBe(true);
  }, 30_000);

  test("fast preview reports fastPreviewOk === true while fitClaim stays false for paced_window_below_contract", async () => {
    const result = await fastPreview();

    expect(result.ok).toBe(true);
    expect(result.fastPreviewOk).toBe(true);

    expect(result.fitClaim).toBe(false);
    expect(result.fitReasons).toContain("paced_window_below_contract");

    expect(result.paced.fastPreviewOk).toBe(true);
    expect(result.paced.fitClaim).toBe(false);
    expect(result.paced.fitReasons).toContain("paced_window_below_contract");
    expect(result.paced.recovered).toBe(true);
    expect(result.paced.lostWrites).toBe(0);

    // The short preview window (10 events * 10ms = 100ms) is far below the
    // 1800s contract, so a full-contract fitClaim cannot be earned.
    expect(result.paced.eventsCount * result.paced.paceMs).toBeLessThan(
      P106_SCALE_THRESHOLDS.paceMs * P106_SCALE_THRESHOLDS.eventsCount,
    );
  }, 30_000);
});
