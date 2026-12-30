import { describe, expect, test } from "bun:test";
import {
  P106_SCALE_THRESHOLDS,
  P106_SCALE_VERIFY_SCHEMA,
  runScaleVerification,
} from "../src/p106-scale-verify.ts";

describe("Wave 106 Lane 8 scale verification fast mode", () => {
  test("runs fast multi-start, two-process, paced and footprint checks", async () => {
    const result = await runScaleVerification({
      fast: true,
      seed: 11,
      footprint: { rowCounts: [16], selectivities: [0.5], maxSlabBytes: 16 * 1024 * 1024 },
    });
    expect(result.schema).toBe(P106_SCALE_VERIFY_SCHEMA);
    expect(result.ok).toBe(true);
    expect(result.fastPreviewOk).toBe(true);
    expect(result.fitClaim).toBe(false);
    expect(result.fitReasons).toContain("paced_window_below_contract");
    expect(result.paced.fastPreviewOk).toBe(true);
    expect(result.paced.fitClaim).toBe(false);
    expect(result.paced.fitReasons).toContain("paced_window_below_contract");
    expect(result.starts.runs.length).toBeGreaterThanOrEqual(1);
    expect(result.starts.parityOk).toBe(true);
    expect(result.starts.maxScoreDelta).toBeLessThanOrEqual(
      P106_SCALE_THRESHOLDS.maxScoreDelta,
    );
    expect(result.twoProcess.lostWrites).toBe(0);
    expect(result.twoProcess.staleHitCount).toBe(0);
    expect(result.twoProcess.coldReferenceParity).toBe(true);
    expect(result.paced.recovered).toBe(true);
    expect(result.paced.timedOutReads).toBe(0);
    expect(result.footprint.fitClaim).toBe(true);
    expect(result.checks.every((check) => check.ok)).toBe(true);
  }, 20_000);
});
