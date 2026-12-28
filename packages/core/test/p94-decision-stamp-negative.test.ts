/** p94-30 negative checks: decision stamps must match identity, be unexpired, and clear Youden J >= 0.05, or fall back. */
import { describe, expect, test } from "bun:test";
import { verifyDecisionCalibrationStamp, type DecisionCostMeter } from "../src/decision.ts";

const NOW = 1_800_000_000_000;
const policy = {
  modelId: "triage-small", task: "merge-triage", calibrationId: "cal-2026-12",
  calibratedAtMs: NOW - 10 * 60_000, maxAgeMs: 60 * 60_000, tpr: 0.9, tnr: 0.88,
};
const actual = {
  modelId: "triage-small", task: "merge-triage", calibrationId: "cal-2026-12", nowMs: NOW,
};

describe("p94-30 decision calibration stamps", () => {
  test("valid calibrated stamp passes, including exact max-age boundary", () => {
    const ok = verifyDecisionCalibrationStamp(policy, actual);
    expect(ok.valid).toBe(true);
    expect(ok.reason).toBeUndefined();
    const edge = verifyDecisionCalibrationStamp(policy, { ...actual, nowMs: policy.calibratedAtMs + policy.maxAgeMs });
    expect(edge.valid).toBe(true);
  });

  test("just-expired stamp forces deterministic fallback", () => {
    const stale = verifyDecisionCalibrationStamp(policy, { ...actual, nowMs: policy.calibratedAtMs + policy.maxAgeMs + 1 });
    expect(stale.valid).toBe(false);
    expect(stale.reason).toMatch(/expir|stale|age/i);
  });

  test("model, task and calibration mismatches fail", () => {
    const crossTask = verifyDecisionCalibrationStamp(policy, { ...actual, task: "contradiction-check" });
    expect(crossTask.valid).toBe(false);
    expect(crossTask.reason).toBeTruthy();
    for (const diff of [{ modelId: "other-model" }, { task: "contradiction-check" }, { calibrationId: "cal-other" }]) {
      const v = verifyDecisionCalibrationStamp(policy, { ...actual, ...diff });
      expect(v.valid).toBe(false);
      expect(v.reason).toBeTruthy();
    }
    const uncalibrated = verifyDecisionCalibrationStamp(
      { ...policy, calibrationId: undefined }, { ...actual, calibrationId: undefined },
    );
    expect(uncalibrated.valid).toBe(false);
  });

  test("low or missing Youden J fails; J=0.05 passes", () => {
    const low = verifyDecisionCalibrationStamp({ ...policy, tpr: 0.5, tnr: 0.54 }, actual); // J=0.04
    expect(low.valid).toBe(false);
    expect(low.reason).toMatch(/youden|calibrat|j/i);
    expect(verifyDecisionCalibrationStamp({ ...policy, tpr: 0.52, tnr: 0.53 }, actual).valid).toBe(true);
    expect(verifyDecisionCalibrationStamp({ ...policy, tpr: undefined, tnr: undefined }, actual).valid).toBe(false);
  });

  test("invalid stamp records a fallback in DecisionCostMeter", () => {
    const meter: DecisionCostMeter = { calls: 1, inputTokens: 120, outputTokens: 30, savedCalls: 0, fallbacks: 0 };
    const v = verifyDecisionCalibrationStamp(policy, { ...actual, nowMs: NOW + 120 * 60_000 });
    if (!v.valid) meter.fallbacks += 1;
    else meter.savedCalls += 1;
    expect(meter).toEqual({ calls: 1, inputTokens: 120, outputTokens: 30, savedCalls: 0, fallbacks: 1 });
  });
});
