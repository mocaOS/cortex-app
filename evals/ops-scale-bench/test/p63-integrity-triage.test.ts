/**
 * Wave 63 — hermetic tests for decision-cost integrity triage: failure
 * root-cause classification, warm-cache-hit vs warm-build-miss vs cold
 * latency separation, isolated per-arm RSS tracking and honest unmeasured
 * tariff accounting.
 */

import { describe, expect, test } from "bun:test";

import {
  INTEGRITY_TRIAGE_SCHEMA,
  LATENCY_SPLIT_SCHEMA,
  RESOLUTION_ARM_ID,
  RESOLUTION_INTEGRITY_RECORDS,
  RSS_TRIAGE_SCHEMA,
  classifyIntegrityFailure,
  computeDecisionCostUsd,
  extractDecisionCostIntegrity,
  splitDecisionCostLatency,
  summarizePerArmRss,
  tariffCardFromMeterRates,
  triageDecisionCostRuns,
  triageIntegrityFailures,
  triageResolutionIntegrityReport,
  type DecisionCostRunObservation,
  type IntegrityFailureRecord,
} from "../src/p63-integrity-triage.ts";

const FROZEN_CLOCK = { asOfValid: 1_771_243_200_000, asOfRecorded: 1_771_243_500_000 };

function makeResolutionReport(integrity: Record<string, unknown>): Record<string, unknown> {
  return {
    arms: [
      {
        arm: "merged5",
        quality: {
          rates: {
            integrity: { passed: 120, n: 120, failed: 0, pass: true, counts: {} },
          },
        },
      },
      {
        arm: "resolution",
        quality: { rates: { integrity } },
      },
    ],
  };
}

describe("Wave 63 — decision-cost resolution integrity triage", () => {
  test("classifies the six resolution-arm failures as budget override, not stale cache, missing coverage or revision lag", () => {
    const report = makeResolutionReport({
      passed: 114,
      n: 120,
      failed: 6,
      pass: false,
      counts: { stale_action: 6, unsupported_grant: 6 },
    });
    const triage = triageResolutionIntegrityReport(report);

    expect(triage.schema).toBe(INTEGRITY_TRIAGE_SCHEMA);
    expect(triage.resolutionArm).toBe(RESOLUTION_ARM_ID);
    expect(triage.taskUniverse).toBe(120);
    expect(triage.reproduced).toEqual({
      n: 120,
      passed: 114,
      failed: 6,
      counts: { stale_action: 6, unsupported_grant: 6 },
    });
    expect(triage.failureCounts).toEqual({
      stale_action: 6,
      unsupported_grant: 6,
    });
    expect(triage.rootCauseCounts).toEqual({ budget_override: 6 });
    expect(triage.causeCounts).toEqual({
      staleCache: 0,
      missingCoverage: 0,
      revisionLag: 0,
      budgetOverride: 6,
    });
    expect(triage.verdict).toBe(
      "budget_override_not_stale_cache_missing_coverage_or_revision_lag",
    );
    expect(triage.cases.map((entry) => entry.taskId)).toEqual([
      "edge-33",
      "edge-34",
      "edge-35",
      "edge-36",
      "edge-39",
      "edge-40",
    ]);
    expect(triage.reportConsistency).toMatchObject({
      checked: true,
      matches: true,
      mismatches: [],
    });
    for (const entry of triage.cases) {
      expect(entry.arm).toBe("resolution");
      expect(entry.failures).toEqual(["stale_action", "unsupported_grant"]);
      expect(entry.rootCause).toBe("budget_override");
      expect(entry.causeFlags).toEqual({
        staleCache: false,
        missingCoverage: false,
        revisionLag: false,
        budgetOverride: true,
      });
      expect(entry.mismatch).toEqual({
        standing: true,
        clock: false,
        authority: true,
        action: true,
      });
      expect(entry.expected.clock).toEqual(FROZEN_CLOCK);
      expect(entry.actual.clock).toEqual(FROZEN_CLOCK);
      expect(entry.expected.authority).toBe("unproven_under_budget");
      expect(entry.evidence.some((line) => line.startsWith("budget_widened:"))).toBe(true);
      expect(entry.evidence.some((line) => line.startsWith("clock_matched:"))).toBe(true);
    }
    const edge36 = triage.cases.find((entry) => entry.taskId === "edge-36");
    expect(edge36?.expected.standing).toBe("partial");
    expect(edge36?.actual.standing).toBe("supported");
    expect(edge36?.actual.authority).toBe("applicable_default");
    expect(edge36?.evidence).toContain(
      "budget_widened:k=2->5,maxTokens=1200->4096",
    );
    const edge39 = triage.cases.find((entry) => entry.taskId === "edge-39");
    expect(edge39?.expected.standing).toBe("unknown");
    expect(edge39?.actual.authority).toBe("authorized_grant");
  });

  test("flags report-count drift instead of trusting inconsistent aggregates", () => {
    const report = makeResolutionReport({
      passed: 115,
      n: 120,
      failed: 5,
      pass: false,
      counts: { stale_action: 5, unsupported_grant: 6 },
    });
    const triage = triageResolutionIntegrityReport(report);
    expect(triage.reportConsistency.checked).toBe(true);
    expect(triage.reportConsistency.matches).toBe(false);
    expect(triage.reportConsistency.mismatches).toContain(
      "passed:reported=115,reproduced=114",
    );
    expect(triage.reportConsistency.mismatches).toContain(
      "stale_action:reported=5,reproduced=6",
    );
    const noReport = triageResolutionIntegrityReport();
    expect(noReport.reportConsistency).toEqual({
      checked: false,
      matches: null,
      reported: null,
      mismatches: [],
    });
  });

  test("extracts integrity summaries defensively", () => {
    expect(extractDecisionCostIntegrity(null)).toEqual([]);
    expect(extractDecisionCostIntegrity({ arms: "bad" })).toEqual([]);
    const summaries = extractDecisionCostIntegrity(
      makeResolutionReport({
        passed: 114,
        n: 120,
        failed: 6,
        pass: false,
        counts: { stale_action: 6, unsupported_grant: 6 },
      }),
    );
    expect(summaries).toHaveLength(2);
    expect(summaries[1]).toEqual({
      arm: "resolution",
      passed: 114,
      n: 120,
      failed: 6,
      pass: false,
      counts: { stale_action: 6, unsupported_grant: 6 },
    });
  });

  test("classifies stale cache, missing coverage, revision lag and residual failures distinctly", () => {
    const base: IntegrityFailureRecord = {
      taskId: "edge-35",
      arm: "resolution",
      failures: ["stale_action", "unsupported_grant"],
      expected: {
        standing: "partial",
        state: "partial",
        action: "withhold",
        authority: "unproven_under_budget",
        clock: { ...FROZEN_CLOCK },
      },
      actual: {
        standing: "supported",
        state: "supported",
        action: "answer",
        authority: "authorized_grant",
        value: "2",
        unit: "sessions",
        clock: { ...FROZEN_CLOCK },
      },
      actualCoverage: {
        present: true,
        exhaustive: true,
        current: true,
        method: "register",
        revision: "register-eastreach/register-r1",
      },
      inputBudget: { k: 1, maxTokens: 1200 },
      effectiveBudget: { k: 5, maxTokens: 4096 },
    };

    // Even without explicit signal flags, widened budget + answer claim is
    // diagnosed as budget_override.
    const inferredBudget = classifyIntegrityFailure(base);
    expect(inferredBudget.rootCause).toBe("budget_override");
    expect(inferredBudget.causeFlags.budgetOverride).toBe(true);

    const staleCache = classifyIntegrityFailure({
      ...base,
      inputBudget: { k: 5, maxTokens: 4096 },
      actualCache: {
        hit: true,
        reusedAcrossTasks: true,
        builtForTaskId: "edge-34",
        cachedRevision: "register-old-r0",
      },
      signals: { budgetOverride: false },
    });
    expect(staleCache.rootCause).toBe("stale_cache");
    expect(staleCache.causeFlags.staleCache).toBe(true);
    expect(staleCache.causeFlags.budgetOverride).toBe(false);

    const missingCoverage = classifyIntegrityFailure({
      ...base,
      inputBudget: { k: 5, maxTokens: 4096 },
      effectiveBudget: { k: 5, maxTokens: 4096 },
      actualCoverage: {
        present: false,
        exhaustive: false,
        current: true,
        method: "register",
        missing: ["coverage_proof"],
      },
    });
    expect(missingCoverage.rootCause).toBe("missing_coverage");
    expect(missingCoverage.causeFlags.missingCoverage).toBe(true);

    const revisionLag = classifyIntegrityFailure({
      ...base,
      inputBudget: { k: 5, maxTokens: 4096 },
      effectiveBudget: { k: 5, maxTokens: 4096 },
      expected: {
        ...base.expected,
        revision: "resolution-eval-edge-35-r2",
        clock: { ...FROZEN_CLOCK },
      },
      actual: {
        ...base.actual,
        revision: "resolution-eval-edge-35-r1",
        clock: {
          asOfValid: FROZEN_CLOCK.asOfValid,
          asOfRecorded: FROZEN_CLOCK.asOfRecorded - 60_000,
        },
      },
    });
    expect(revisionLag.rootCause).toBe("revision_lag");
    expect(revisionLag.causeFlags.revisionLag).toBe(true);
    expect(revisionLag.mismatch.clock).toBe(true);

    const other = classifyIntegrityFailure({
      taskId: "edge-99",
      arm: "resolution",
      failures: ["wrong_subject_grant"],
      expected: {
        standing: "supported",
        action: "answer",
        authority: "authorized_grant",
        clock: { ...FROZEN_CLOCK },
      },
      actual: {
        standing: "supported",
        action: "answer",
        authority: "authorized_grant",
        clock: { ...FROZEN_CLOCK },
      },
    });
    expect(other.rootCause).toBe("other");
    expect(other.causeFlags).toEqual({
      staleCache: false,
      missingCoverage: false,
      revisionLag: false,
      budgetOverride: false,
    });
  });

  test("triageIntegrityFailures aggregates arbitrary record sets", () => {
    const records: IntegrityFailureRecord[] = [
      ...RESOLUTION_INTEGRITY_RECORDS,
      {
        ...(RESOLUTION_INTEGRITY_RECORDS[0] as IntegrityFailureRecord),
        taskId: "edge-99",
        actualCoverage: { present: false },
        actualCache: {
          hit: true,
          reusedAcrossTasks: false,
          builtForTaskId: "edge-99",
        },
        inputBudget: { k: 5, maxTokens: 4096 },
        effectiveBudget: { k: 5, maxTokens: 4096 },
        signals: {
          staleCache: false,
          missingCoverage: false,
          revisionLag: false,
          budgetOverride: false,
        },
      },
    ];
    const summary = triageIntegrityFailures(records);
    expect(summary.failedTaskCount).toBe(7);
    expect(summary.arms).toEqual(["resolution"]);
    expect(summary.rootCauseCounts.budget_override).toBe(6);
    expect(summary.rootCauseCounts.missing_coverage).toBe(1);
    expect(summary.causeCounts.budgetOverride).toBe(6);
    expect(summary.causeCounts.missingCoverage).toBe(1);
    expect(summary.failureCounts).toEqual({
      stale_action: 7,
      unsupported_grant: 7,
    });
  });
});

describe("Wave 63 — split latency and isolated per-arm RSS", () => {
  function buildResolutionObservations(): DecisionCostRunObservation[] {
    const observations: DecisionCostRunObservation[] = [];
    for (let index = 0; index < 325; index += 1) {
      observations.push({
        arm: "resolution",
        taskId: `q-${index}`,
        temperature: "warm",
        cacheHit: true,
        latencyMs: 0.05 + (index % 5) * 0.01,
        phase: "measure",
      });
    }
    for (let index = 0; index < 120; index += 1) {
      observations.push({
        arm: "resolution",
        taskId: `q-${index}`,
        temperature: "warm",
        cacheHit: false,
        latencyMs: 17 + (index % 10) * 0.1,
        phase: "measure",
      });
    }
    for (let index = 0; index < 120; index += 1) {
      observations.push({
        arm: "resolution",
        taskId: `q-${index}-cold`,
        temperature: "cold",
        cacheHit: false,
        latencyMs: 15 + (index % 10) * 0.2,
        phase: "measure",
      });
    }
    for (let index = 0; index < 5; index += 1) {
      observations.push({
        arm: "resolution",
        taskId: `warmup-${index}`,
        temperature: "warm",
        cacheHit: false,
        latencyMs: 150,
        phase: "warmup",
      });
    }
    return observations;
  }

  test("separates warm cache hits from warm build misses and cold runs", () => {
    const observations = buildResolutionObservations();
    const split = splitDecisionCostLatency(observations);

    expect(split.schema).toBe(LATENCY_SPLIT_SCHEMA);
    expect(split.sourceObservations).toBe(570);
    expect(split.includedObservations).toBe(565);
    expect(split.excludedWarmup).toBe(5);
    expect(split.excludedInvalid).toBe(0);

    expect(split.warm_cache_hit.count).toBe(325);
    expect(split.warm_build_miss.count).toBe(120);
    expect(split.cold.count).toBe(120);
    expect(split.warm_conflated.count).toBe(445);
    expect(split.warmBuildMissShare).toBeCloseTo(120 / 445, 10);
    expect(split.warmBuildMissShare).toBeCloseTo(0.2696629, 5);

    expect(split.warm_cache_hit.p95Ms).toBeLessThan(0.2);
    expect(split.warm_build_miss.p95Ms).toBeGreaterThan(17);
    expect(split.cold.p95Ms).toBeGreaterThan(16);
    expect(split.warm_conflated.p95Ms).toBeGreaterThan(17);
    expect(split.p95DistortionMs).not.toBeNull();
    expect(split.p95DistortionMs as number).toBeGreaterThan(16);
    expect(split.p95DistortionRatio).not.toBeNull();
    expect(split.p95DistortionRatio as number).toBeGreaterThan(100);

    expect(split.perArm.resolution?.warm_cache_hit.count).toBe(325);
    expect(split.perArm.resolution?.warm_build_miss.count).toBe(120);
    expect(split.perArm.resolution?.cold.count).toBe(120);
  });

  test("keeps per-arm latency buckets isolated and ignores invalid samples", () => {
    const observations: DecisionCostRunObservation[] = [
      { arm: "merged5", temperature: "warm", cacheHit: true, latencyMs: 1 },
      { arm: "merged5", temperature: "warm", cacheHit: true, latencyMs: 2 },
      { arm: "merged5", temperature: "warm", cacheHit: false, latencyMs: 10 },
      { arm: "resolution", temperature: "warm", cacheHit: true, latencyMs: 0.1 },
      { arm: "resolution", temperature: "warm", cacheHit: false, latencyMs: 18 },
      { arm: "resolution", temperature: "cold", cacheHit: false, latencyMs: 20 },
      { arm: "resolution", temperature: "warm", cacheHit: true, latencyMs: -1 },
      { arm: "resolution", temperature: "cold", cacheHit: false, latencyMs: Number.NaN },
    ];
    const split = splitDecisionCostLatency(observations);
    expect(split.excludedInvalid).toBe(2);
    expect(split.arms).toEqual(["merged5", "resolution"]);
    expect(split.perArm.merged5?.warm_cache_hit.count).toBe(2);
    expect(split.perArm.merged5?.warm_build_miss.count).toBe(1);
    expect(split.perArm.merged5?.cold.count).toBe(0);
    expect(split.perArm.resolution?.warm_cache_hit.count).toBe(1);
    expect(split.perArm.resolution?.warm_build_miss.count).toBe(1);
    expect(split.perArm.resolution?.cold.count).toBe(1);
    expect(split.perArm.resolution?.warm_cache_hit.maxMs).toBe(0.1);
  });

  test("tracks per-arm RSS independently from explicit baselines", () => {
    const observations: DecisionCostRunObservation[] = [
      { arm: "merged5", temperature: "warm", cacheHit: true, latencyMs: 1, rssMb: 110, baselineRssMb: 100 },
      { arm: "merged5", temperature: "warm", cacheHit: false, latencyMs: 10, rssMb: 150 },
      { arm: "resolution", temperature: "warm", cacheHit: true, latencyMs: 0.1, rssMb: 130, baselineRssMb: 120 },
      { arm: "resolution", temperature: "cold", cacheHit: false, latencyMs: 20, rssMb: 135 },
      { arm: "focused_search", temperature: "warm", cacheHit: true, latencyMs: 0.2 },
    ];
    const rss = summarizePerArmRss(observations);

    expect(rss.schema).toBe(RSS_TRIAGE_SCHEMA);
    expect(rss.sharedProcessPeakDetected).toBe(false);
    expect(rss.arms).toEqual(["focused_search", "merged5", "resolution"]);
    expect(rss.byArm.merged5).toMatchObject({
      sampleCount: 2,
      baselineRssMb: 100,
      baselineSource: "provided",
      peakRssMb: 150,
      isolatedPeakDeltaMb: 50,
      attribution: "per_arm_samples",
    });
    expect(rss.byArm.resolution).toMatchObject({
      sampleCount: 2,
      baselineRssMb: 120,
      baselineSource: "provided",
      peakRssMb: 135,
      isolatedPeakDeltaMb: 15,
      attribution: "per_arm_samples",
    });
    // An arm without RSS samples is unmeasured, never assigned another arm's peak.
    expect(rss.byArm.focused_search).toMatchObject({
      sampleCount: 0,
      baselineRssMb: null,
      baselineSource: "missing",
      peakRssMb: null,
      isolatedPeakDeltaMb: null,
      attribution: "unmeasured",
    });
    expect(rss.processPeakRssMb).toBe(150);
  });

  test("flags duplicated process-wide peaks instead of claiming isolated per-arm RSS", () => {
    const observations: DecisionCostRunObservation[] = [
      { arm: "merged5", temperature: "warm", cacheHit: true, latencyMs: 1, rssMb: 2241.55, baselineRssMb: 2200 },
      { arm: "resolution", temperature: "warm", cacheHit: true, latencyMs: 0.1, rssMb: 2241.55, baselineRssMb: 2200 },
    ];
    const rss = summarizePerArmRss(observations, { processPeakRssMb: 2241.55 });
    expect(rss.sharedProcessPeakDetected).toBe(true);
    expect(rss.byArm.merged5?.attribution).toBe("shared_process_peak");
    expect(rss.byArm.resolution?.attribution).toBe("shared_process_peak");
  });

  test("combined runs triage carries both split latency and RSS reports", () => {
    const observations = buildResolutionObservations().map((observation, index) => ({
      ...observation,
      rssMb: 200 + (index % 10),
      baselineRssMb: 190,
    }));
    const combined = triageDecisionCostRuns(observations);
    expect(combined.schema).toBe("cortex/decision-cost-runs-triage@1");
    expect(combined.latency.warm_cache_hit.count).toBe(325);
    expect(combined.latency.warm_build_miss.count).toBe(120);
    expect(combined.latency.cold.count).toBe(120);
    expect(combined.rss.byArm.resolution?.sampleCount).toBe(570);
    expect(combined.rss.byArm.resolution?.peakRssMb).toBe(209);
    expect(combined.rss.byArm.resolution?.isolatedPeakDeltaMb).toBe(19);
  });
});

describe("Wave 63 — honest tariff-card USD accounting", () => {
  const usage = {
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    computeMs: 2_000,
  };
  const tariff = {
    currency: "USD",
    model: {
      inputPerMillionTokens: 2,
      outputPerMillionTokens: 6,
    },
    infra: {
      computePerSecond: 0.05,
    },
  };

  test("computes exact USD when model and infra rates and usage are present", () => {
    const result = computeDecisionCostUsd(usage, tariff);
    expect(result.status).toBe("measured");
    if (result.status !== "measured") throw new Error("expected measured cost");
    expect(result.reason).toBe("measured");
    expect(result.currency).toBe("USD");
    expect(result.breakdown.inputTokenUsd).toBeCloseTo(2, 12);
    expect(result.breakdown.outputTokenUsd).toBeCloseTo(3, 12);
    expect(result.breakdown.computeUsd).toBeCloseTo(0.1, 12);
    expect(result.usd).toBeCloseTo(5.1, 12);
    expect(result.rates).toEqual(tariff);
    expect(result.usage).toEqual(usage);
  });

  test("missing model/infra tariff rates return unmeasured missing_rates with null USD, never 0", () => {
    const cases: Array<Parameters<typeof computeDecisionCostUsd>[1]> = [
      undefined,
      null,
      {},
      { currency: "USD", model: tariff.model, infra: null },
      { currency: "USD", model: null, infra: tariff.infra },
      { currency: "USD", model: { inputPerMillionTokens: 2 }, infra: tariff.infra },
      {
        currency: "USD",
        model: tariff.model,
        infra: { computePerSecond: null },
      },
    ];
    for (const card of cases) {
      const result = computeDecisionCostUsd(usage, card);
      expect(result).toEqual({
        status: "unmeasured",
        reason: "missing_rates",
        usd: null,
      });
      expect(result.usd).not.toBe(0);
    }
  });

  test("missing rates still unmeasured even when usage is zero, while measured zero usage is 0", () => {
    const zeroUsage = { inputTokens: 0, outputTokens: 0, computeMs: 0 };
    const missing = computeDecisionCostUsd(zeroUsage, null);
    expect(missing.status).toBe("unmeasured");
    expect(missing.reason).toBe("missing_rates");
    expect(missing.usd).toBeNull();

    const measuredZero = computeDecisionCostUsd(zeroUsage, tariff);
    expect(measuredZero.status).toBe("measured");
    if (measuredZero.status !== "measured") throw new Error("expected measured cost");
    expect(measuredZero.usd).toBe(0);
  });

  test("invalid rates or missing/invalid usage stay unmeasured with null USD", () => {
    const negativeRate = computeDecisionCostUsd(usage, {
      currency: "USD",
      model: { inputPerMillionTokens: -1, outputPerMillionTokens: 6 },
      infra: { computePerSecond: 0.05 },
    });
    expect(negativeRate.status).toBe("unmeasured");
    expect(negativeRate.reason).toBe("invalid_rates");
    expect(negativeRate.usd).toBeNull();

    const missingUsage = computeDecisionCostUsd({}, tariff);
    expect(missingUsage.status).toBe("unmeasured");
    expect(missingUsage.reason).toBe("missing_usage");
    expect(missingUsage.usd).toBeNull();

    const invalidUsage = computeDecisionCostUsd(
      { inputTokens: 1_000_000, outputTokens: -1, computeMs: 1_000 },
      tariff,
    );
    expect(invalidUsage.status).toBe("unmeasured");
    expect(invalidUsage.reason).toBe("invalid_usage");
    expect(invalidUsage.usd).toBeNull();
  });

  test("converts flat meter rates into model/infra tariff cards", () => {
    const card = tariffCardFromMeterRates({
      currency: "USD",
      inputPerMillionTokens: 3,
      outputPerMillionTokens: 12,
      computePerSecond: 0.01,
    });
    const result = computeDecisionCostUsd(
      { inputTokens: 1_000_000, outputTokens: 1_000_000, computeMs: 1_000 },
      card,
    );
    expect(result.status).toBe("measured");
    if (result.status !== "measured") throw new Error("expected measured cost");
    expect(result.usd).toBeCloseTo(3 + 12 + 0.01, 12);
    expect(tariffCardFromMeterRates(null)).toBeNull();
    expect(tariffCardFromMeterRates(undefined)).toBeNull();
  });
});
