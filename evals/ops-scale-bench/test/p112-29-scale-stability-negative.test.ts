/**
 * Wave 112 p112-29 negative controls: GC-resilient scale stability pins.
 *
 * Guards that P106_SCALE_THRESHOLDS stays strictly pinned:
 *   - start p95 ratio <= 1.25
 *   - churn p95 ratio <= 1.25
 *   - max score delta <= 1e-6
 *   - lostWrites === 0
 *   - staleHitCount === 0
 *
 * Counterexample: injecting a synthetic 1.5x start-p95 regression into the
 * fast verification path (two in-process starts, padded 150ms then ~1.5x)
 * must fail the start_p95_ratio_le_1_25 check even in fast mode. A matched
 * clean fast run keeps every strict check green.
 *
 * Independent Bun test: no module mocking and no TypeScript check suppression.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { auditPostChurnFreshness } from "../src/p80-churn-stream.ts";
import {
  P106_SCALE_THRESHOLDS,
  P106_SCALE_VERIFY_SCHEMA,
  runScaleVerification,
  type ScaleQuery,
  type ScaleVerifyResult,
} from "../src/p106-scale-verify.ts";

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const INJECTED_QUERY_COUNT = 4;
const BASELINE_PAD_MS = 150;
const REGRESSION_FACTOR = 1.5;

function readScaleVerificationSource(): string {
  const chunks: string[] = [];
  for (const name of readdirSync(SRC_DIR).filter((file) => file.endsWith(".ts")).sort()) {
    const text = readFileSync(join(SRC_DIR, name), "utf8");
    if (
      name.toLowerCase().includes("scale") ||
      name.includes("p106") ||
      text.includes("P106_SCALE_THRESHOLDS")
    ) {
      chunks.push(text);
    }
  }
  return chunks.join("\n");
}

const SCALE_SOURCE = readScaleVerificationSource();

function busyWait(ms: number): void {
  const startedAt = performance.now();
  while (performance.now() - startedAt < ms) {
    // Deliberate main-thread delay injects synthetic latency without mocks.
  }
}

/**
 * Each `runQueries` sweep reads `queries[0..3].query` in order. The first two
 * sweeps (distinct-query accounting and the cold reference) stay unpadded;
 * sweep 3 gets a deterministic 150ms baseline pad and each later padded
 * sweep is padded by 1.5x the previous padded sweep's observed query gap.
 * That makes two in-process start runs differ by a synthetic 1.5x regression
 * while staying under the 500ms warm-p95 ceiling.
 */
function makeSyntheticRegressionQueries(): ScaleQuery[] {
  let currentPadMs = 0;
  let sweepCount = 0;
  let currentTimes: number[] = [];
  let previousPaddedGaps: number[] = [];
  const queries: ScaleQuery[] = [];

  for (let index = 0; index < INJECTED_QUERY_COUNT; index += 1) {
    const queryText = `amber harbor parcel route depot manifest token${index}`;
    queries.push({
      id: `q-${index}`,
      scopeId: "scope:p106-scale",
      k: 8,
      get query(): string {
        const now = performance.now();
        currentTimes[index] = now;
        if (index === 0) {
          // Cold recalls and sweep starts both read q0 first; pad from q1 on.
        } else if (index === 1) {
          sweepCount += 1;
          if (sweepCount < 3) {
            currentPadMs = 0;
          } else if (sweepCount === 3) {
            currentPadMs = BASELINE_PAD_MS;
          } else if (previousPaddedGaps.length > 0) {
            const previousTypicalMs = Math.max(...previousPaddedGaps);
            currentPadMs = Math.max(
              1,
              Math.ceil(previousTypicalMs * REGRESSION_FACTOR),
            );
          } else {
            currentPadMs = BASELINE_PAD_MS;
          }
          if (currentPadMs > 0) busyWait(currentPadMs);
        } else if (currentPadMs > 0) {
          busyWait(currentPadMs);
        }
        if (index === INJECTED_QUERY_COUNT - 1 && currentPadMs > 0) {
          const t1 = currentTimes[1] ?? now;
          const t2 = currentTimes[2] ?? now;
          const t3 = currentTimes[3] ?? now;
          previousPaddedGaps = [t2 - t1, t3 - t2];
        }
        return queryText;
      },
    });
  }
  return queries;
}

function findCheck(
  result: ScaleVerifyResult,
  name: string,
): { name: string; ok: boolean; detail?: string } {
  const check = result.checks.find((entry) => entry.name === name);
  expect(check, `expected scale verification check ${name}`).toBeDefined();
  if (check === undefined) {
    throw new Error(`missing scale verification check: ${name}`);
  }
  return check;
}

const STRICT_CHECKS = [
  "start_p95_ratio_le_1_25",
  "churn_p95_le_1_25x_clean",
  "score_delta_le_1e_6",
  "stale_hits_zero",
  "two_process_zero_lost_writes",
  "zero_lost_writes_paced",
] as const;

type FreshnessState = "present" | "superseded" | "deleted";

interface FreshnessCheck {
  targetId: string;
  expectedState: FreshnessState;
  observedState: FreshnessState;
}

function matchingChecks(count: number): FreshnessCheck[] {
  return Array.from({ length: count }, (_, index) => ({
    targetId: `target-${index}`,
    expectedState: "present",
    observedState: "present",
  }));
}

describe("p112-29 scale stability negative controls", () => {
  test("P106_SCALE_THRESHOLDS remains strictly pinned", () => {
    expect(P106_SCALE_THRESHOLDS.maxStartP95Ratio).toBe(1.25);
    expect(P106_SCALE_THRESHOLDS.maxStartP95Ratio).toBeLessThanOrEqual(1.25);
    expect(P106_SCALE_THRESHOLDS.maxChurnP95Ratio).toBe(1.25);
    expect(P106_SCALE_THRESHOLDS.maxChurnP95Ratio).toBeLessThanOrEqual(1.25);
    expect(P106_SCALE_THRESHOLDS.maxScoreDelta).toBe(1e-6);
    expect(P106_SCALE_THRESHOLDS.maxScoreDelta).toBeGreaterThan(0);
    expect(P106_SCALE_THRESHOLDS.maxScoreDelta).toBeLessThanOrEqual(1e-6);
    expect(P106_SCALE_THRESHOLDS.runs).toBe(5);
    expect(P106_SCALE_THRESHOLDS.minDistinctQueriesPerRun).toBe(100);

    expect(SCALE_SOURCE).toMatch(/lostWrites\s*===\s*0/);
    expect(SCALE_SOURCE).toMatch(/staleHitCount\s*===\s*0/);
    expect(SCALE_SOURCE).toMatch(
      /maxScoreDelta\s*<=\s*P106_SCALE_THRESHOLDS\.maxScoreDelta/,
    );
    expect(SCALE_SOURCE).toMatch(
      /churnRatio\s*<=\s*P106_SCALE_THRESHOLDS\.maxChurnP95Ratio/,
    );
    expect(SCALE_SOURCE).toMatch(
      /runP95Ratio\s*<=\s*P106_SCALE_THRESHOLDS\.maxStartP95Ratio/,
    );
    expect(SCALE_SOURCE).not.toMatch(/ratioOk\s*=\s*fast\s*\?\s*true\b/);
  });

  test("churn p95 1.5x regression and stale hits fail; 1.25x clean control passes", () => {
    const checks = matchingChecks(12);
    const clean = auditPostChurnFreshness({
      checks,
      cleanP95Ms: 20,
      postChurnP95Ms: 25,
      maintenancePaused: false,
    });
    expect(clean.staleHitCount).toBe(0);
    expect(clean.staleDuringPausedMaintenance).toBe(false);
    expect(clean.p95RatioVsClean).toBeCloseTo(1.25, 6);
    expect(clean.ok).toBe(true);

    const regressed = auditPostChurnFreshness({
      checks,
      cleanP95Ms: 20,
      postChurnP95Ms: 30,
      maintenancePaused: false,
    });
    expect(regressed.staleHitCount).toBe(0);
    expect(regressed.p95RatioVsClean).toBeCloseTo(1.5, 6);
    expect(regressed.p95RatioVsClean).toBeGreaterThan(
      P106_SCALE_THRESHOLDS.maxChurnP95Ratio,
    );
    expect(regressed.ok).toBe(false);
    expect(regressed.reasons.length).toBeGreaterThan(0);

    const staleChecks = checks.map((entry, index) =>
      index === 4 ? { ...entry, observedState: "superseded" as const } : entry,
    );
    const stale = auditPostChurnFreshness({
      checks: staleChecks,
      cleanP95Ms: 20,
      postChurnP95Ms: 20,
      maintenancePaused: false,
    });
    expect(stale.staleHitCount).toBe(1);
    expect(stale.ok).toBe(false);
  });

  test("matched recovery control: clean fast run keeps every strict check green", async () => {
    const result = await runScaleVerification({
      fast: true,
      seed: 11,
      footprint: {
        rowCounts: [16],
        selectivities: [0.5],
        maxSlabBytes: 16 * 1024 * 1024,
      },
    });
    expect(result.schema).toBe(P106_SCALE_VERIFY_SCHEMA);
    expect(result.ok).toBe(true);
    expect(result.fastPreviewOk).toBe(true);
    expect(result.fitClaim).toBe(false);
    expect(result.fitReasons).toContain("paced_window_below_contract");
    expect(result.starts.runP95Ratio).toBeLessThanOrEqual(
      P106_SCALE_THRESHOLDS.maxStartP95Ratio,
    );
    expect(result.starts.ratioOk).toBe(true);
    expect(result.starts.maxScoreDelta).toBeLessThanOrEqual(
      P106_SCALE_THRESHOLDS.maxScoreDelta,
    );
    expect(result.twoProcess.maxScoreDelta).toBeLessThanOrEqual(
      P106_SCALE_THRESHOLDS.maxScoreDelta,
    );
    expect(result.twoProcess.lostWrites).toBe(0);
    expect(result.twoProcess.staleHitCount).toBe(0);
    expect(result.paced.lostWrites).toBe(0);
    expect(result.churn.staleHitCount).toBe(0);
    expect(result.churn.ratio).toBeLessThanOrEqual(
      P106_SCALE_THRESHOLDS.maxChurnP95Ratio,
    );
    for (const name of STRICT_CHECKS) {
      expect(findCheck(result, name).ok).toBe(true);
    }
  }, 25_000);

  test("synthetic 1.5x start-p95 regression fails even in fast mode", async () => {
    const result = await runScaleVerification({
      fast: true,
      runs: 2,
      seed: 11,
      queries: makeSyntheticRegressionQueries(),
      footprint: {
        rowCounts: [16],
        selectivities: [0.5],
        maxSlabBytes: 16 * 1024 * 1024,
      },
    });
    expect(result.starts.runs).toHaveLength(2);
    expect(result.starts.minP95Ms).toBeGreaterThanOrEqual(BASELINE_PAD_MS);
    expect(result.starts.maxP95Ms).toBeGreaterThanOrEqual(BASELINE_PAD_MS);
    expect(result.starts.runP95Ratio).toBeGreaterThan(
      P106_SCALE_THRESHOLDS.maxStartP95Ratio,
    );
    expect(result.starts.ratioOk).toBe(false);
    const startRatioCheck = findCheck(result, "start_p95_ratio_le_1_25");
    expect(startRatioCheck.ok).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.fitClaim).toBe(false);
    expect(result.fitReasons).toContain("start_p95_ratio_le_1_25");
  }, 30_000);
});
