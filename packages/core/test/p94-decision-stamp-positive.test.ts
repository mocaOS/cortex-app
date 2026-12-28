import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyDecisionCalibrationStamp, type DecisionCostMeter } from "../src/decision.ts";

type Policy = Parameters<typeof verifyDecisionCalibrationStamp>[0];
const scratch = mkdtempSync(join(tmpdir(), "p94-decision-stamp-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function loadPolicy(overrides: Partial<Policy> = {}): Policy {
  const path = join(scratch, "calibration-policy.json");
  const policy: Policy = { modelId: "triage-v1", task: "merge-triage", calibrationId: "cal-2026-12",
    calibratedAtMs: 1_000, maxAgeMs: 1_000, tpr: 0.9, tnr: 0.85, ...overrides };
  writeFileSync(path, JSON.stringify(policy));
  return JSON.parse(readFileSync(path, "utf8")) as Policy;
}

const actual = { modelId: "triage-v1", task: "merge-triage", calibrationId: "cal-2026-12", nowMs: 1_750 };

describe("decision calibration stamp", () => {
  test("accepts fresh matching calibrated triage including J=0.05 floor", () => {
    expect(verifyDecisionCalibrationStamp(loadPolicy(), actual).valid).toBe(true);
    const floor = loadPolicy({ tpr: 0.55, tnr: 0.5 });
    expect(verifyDecisionCalibrationStamp(floor, { ...actual, nowMs: 1_100 }).valid).toBe(true);
  });

  test("rejects expired stamp with reason", () => {
    const stamp = verifyDecisionCalibrationStamp(loadPolicy(), { ...actual, nowMs: 2_001 });
    expect(stamp.valid).toBe(false);
    expect(stamp.reason?.length ?? 0).toBeGreaterThan(0);
  });

  test("rejects model, task and calibration mismatches", () => {
    const policy = loadPolicy();
    const mismatches = [
      { modelId: "triage-v2" },
      { task: "refresh-priority" },
      { calibrationId: "cal-other" },
      { calibrationId: undefined },
    ];
    for (const mismatch of mismatches) {
      const stamp = verifyDecisionCalibrationStamp(policy, { ...actual, ...mismatch, nowMs: 1_100 });
      expect(stamp.valid).toBe(false);
      expect(stamp.reason?.length ?? 0).toBeGreaterThan(0);
    }
  });

  test("rejects low Youden J and routes valid stamps to saved calls, invalid to fallback", () => {
    const lowJ = loadPolicy({ tpr: 0.6, tnr: 0.4 });
    const fresh = loadPolicy();
    const meter: DecisionCostMeter = { calls: 0, inputTokens: 0, outputTokens: 0, savedCalls: 0, fallbacks: 0 };
    const triage = (policy: Policy) => {
      const ok = verifyDecisionCalibrationStamp(policy, { ...actual, nowMs: 1_100 }).valid;
      meter.calls += ok ? 1 : 0;
      meter.savedCalls += ok ? 1 : 0;
      meter.fallbacks += ok ? 0 : 1;
      return ok ? "model" : "fallback";
    };
    expect(triage(fresh)).toBe("model");
    expect(triage(lowJ)).toBe("fallback");
    expect(meter).toEqual({ calls: 1, inputTokens: 0, outputTokens: 0, savedCalls: 1, fallbacks: 1 });
  });
});
