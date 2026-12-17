/**
 * Wave 46 (D-15) — pure observed-vs-ETA accuracy telemetry tests for
 * `compareEnrichmentPlanToActual()` and `aggregateEtaAccuracy()`.
 *
 * Covers: underestimate / overestimate signs, alias resolution
 * (`estimatedDurationSec`/`estimatedMs`, `wallMs`/`elapsedMs`, `llmCalls` vs
 * `phaseCalls`), the zero-estimate edge case (no NaN/Infinity), the exact
 * `<= 20%` target-band threshold, and aggregate median/p95/bias/pass-rate.
 */

import { describe, expect, test } from "bun:test";

import {
  ETA_TARGET_BAND_PCT,
  aggregateEtaAccuracy,
  compareEnrichmentPlanToActual,
} from "../src/enrichment-plan.ts";

describe("Wave 46 — compareEnrichmentPlanToActual", () => {
  test("underestimate: slower run yields positive bias and error percentages", () => {
    const comparison = compareEnrichmentPlanToActual(
      {
        estimatedLlmCalls: 4,
        estimatedInputTokens: 1000,
        estimatedOutputTokens: 500,
        estimatedMs: 10_000,
      },
      {
        wallMs: 12_000,
        llmCalls: 5,
        inputTokens: 1500,
        outputTokens: 400,
        processedChunks: 5,
      },
    );

    expect(comparison.targetBandPct).toBe(ETA_TARGET_BAND_PCT);
    expect(comparison.estimatedMs).toBe(10_000);
    expect(comparison.actualMs).toBe(12_000);
    expect(comparison.etaErrorMs).toBe(2_000);
    expect(comparison.etaErrorPct).toBeCloseTo(20, 10);
    // Positive bias = underestimated (slower than predicted).
    expect(comparison.etaBiasPct).toBeCloseTo(20, 10);
    expect(comparison.estimatedCalls).toBe(4);
    expect(comparison.actualCalls).toBe(5);
    expect(comparison.callsErrorPct).toBeCloseTo(25, 10);
    expect(comparison.inputTokensErrorPct).toBeCloseTo(50, 10);
    expect(comparison.outputTokensErrorPct).toBeCloseTo(20, 10);
    expect(comparison.actualTokensPerChunk).toBeCloseTo(380, 10);
    expect(comparison.actualInputTokensPerChunk).toBeCloseTo(300, 10);
    expect(comparison.actualOutputTokensPerChunk).toBeCloseTo(80, 10);
    expect(comparison.actualCallsPerMinute).toBeCloseTo(25, 10);
    expect(comparison.actualChunksPerMinute).toBeCloseTo(25, 10);
    expect(comparison.withinTargetBand).toBe(true);
  });

  test("overestimate: faster run uses negative bias and resolves plan/result aliases", () => {
    const comparison = compareEnrichmentPlanToActual(
      {
        estimatedBatches: 4,
        estimatedInputTokens: 2000,
        estimatedOutputTokens: 800,
        estimatedDurationSec: 10,
      },
      {
        elapsedMs: 7_500,
        // No top-level llmCalls: derived from phaseCalls (3 + 1 + 0 = 4).
        phaseCalls: { extract: 3, bisections: 1, salvaged: 0, semanticGainLlm: 1, communities: 0 },
        inputTokens: 2000,
        outputTokens: 800,
        processedChunks: 4,
      },
    );

    expect(comparison.estimatedMs).toBe(10_000);
    expect(comparison.actualMs).toBe(7_500);
    expect(comparison.etaErrorMs).toBe(-2_500);
    expect(comparison.etaErrorPct).toBeCloseTo(25, 10);
    // Negative bias = overestimated (faster than predicted).
    expect(comparison.etaBiasPct).toBeCloseTo(-25, 10);
    expect(comparison.estimatedCalls).toBe(4);
    expect(comparison.actualCalls).toBe(4);
    expect(comparison.callsErrorPct).toBe(0);
    expect(comparison.inputTokensErrorPct).toBe(0);
    expect(comparison.outputTokensErrorPct).toBe(0);
    expect(comparison.actualTokensPerChunk).toBeCloseTo(700, 10);
    expect(comparison.withinTargetBand).toBe(false);
  });

  test("zero-estimate edge case produces zero or null, never NaN/Infinity", () => {
    const bothZero = compareEnrichmentPlanToActual(
      {
        estimatedMs: 0,
        estimatedLlmCalls: 0,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
      },
      {
        wallMs: 0,
        llmCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        processedChunks: 0,
      },
    );
    expect(bothZero.etaErrorPct).toBe(0);
    expect(bothZero.etaBiasPct).toBe(0);
    expect(bothZero.callsErrorPct).toBe(0);
    expect(bothZero.inputTokensErrorPct).toBe(0);
    expect(bothZero.outputTokensErrorPct).toBe(0);
    expect(bothZero.withinTargetBand).toBe(true);
    expect(bothZero.actualTokensPerChunk).toBe(0);
    expect(bothZero.actualCallsPerMinute).toBe(0);
    expect(bothZero.actualChunksPerMinute).toBe(0);

    const zeroEstimateNonZeroActual = compareEnrichmentPlanToActual(
      {
        estimatedMs: 0,
        estimatedBatches: 0,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
      },
      {
        wallMs: 500,
        llmCalls: 1,
        inputTokens: 100,
        outputTokens: 50,
        processedChunks: 2,
      },
    );
    expect(zeroEstimateNonZeroActual.etaErrorPct).toBeNull();
    expect(zeroEstimateNonZeroActual.etaBiasPct).toBeNull();
    expect(zeroEstimateNonZeroActual.callsErrorPct).toBeNull();
    expect(zeroEstimateNonZeroActual.inputTokensErrorPct).toBeNull();
    expect(zeroEstimateNonZeroActual.outputTokensErrorPct).toBeNull();
    // Predicted nothing but ran work: outside the target band.
    expect(zeroEstimateNonZeroActual.withinTargetBand).toBe(false);
    expect(zeroEstimateNonZeroActual.etaErrorMs).toBe(500);
    // Ratios stay finite and exact.
    expect(zeroEstimateNonZeroActual.actualTokensPerChunk).toBe(75);
    expect(zeroEstimateNonZeroActual.actualCallsPerMinute).toBeCloseTo(120, 10);
    expect(zeroEstimateNonZeroActual.actualChunksPerMinute).toBeCloseTo(240, 10);
    for (const value of [
      zeroEstimateNonZeroActual.etaErrorMs,
      zeroEstimateNonZeroActual.actualTokensPerChunk,
      zeroEstimateNonZeroActual.actualInputTokensPerChunk,
      zeroEstimateNonZeroActual.actualOutputTokensPerChunk,
      zeroEstimateNonZeroActual.actualCallsPerMinute,
      zeroEstimateNonZeroActual.actualChunksPerMinute,
    ]) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });

  test("withinTargetBand uses the exact <= 20% threshold on absolute error", () => {
    const atBand = compareEnrichmentPlanToActual({ estimatedMs: 1000 }, { wallMs: 1200 });
    expect(atBand.etaErrorPct).toBeCloseTo(20, 10);
    expect(atBand.withinTargetBand).toBe(true);

    const underBand = compareEnrichmentPlanToActual({ estimatedMs: 1000 }, { wallMs: 799 });
    expect(underBand.etaErrorPct).toBeCloseTo(20.1, 10);
    expect(underBand.withinTargetBand).toBe(false);

    const fasterAtBand = compareEnrichmentPlanToActual({ estimatedMs: 1000 }, { wallMs: 800 });
    expect(fasterAtBand.etaBiasPct).toBeCloseTo(-20, 10);
    expect(fasterAtBand.withinTargetBand).toBe(true);

    const fasterOutsideBand = compareEnrichmentPlanToActual(
      { estimatedMs: 1000 },
      { wallMs: 799.9 },
    );
    expect(fasterOutsideBand.etaErrorPct).toBeCloseTo(20.01, 10);
    expect(fasterOutsideBand.withinTargetBand).toBe(false);
  });
});

describe("Wave 46 — aggregateEtaAccuracy", () => {
  test("computes median, p95, bias direction and target-band pass rate", () => {
    const actuals = [800, 900, 1000, 1100, 1200, 1500];
    const samples = actuals.map((wallMs) =>
      compareEnrichmentPlanToActual({ estimatedMs: 1000 }, { wallMs }),
    );
    const aggregate = aggregateEtaAccuracy(samples);

    expect(aggregate.count).toBe(6);
    expect(aggregate.measuredCount).toBe(6);
    // Absolute errors: 20, 10, 0, 10, 20, 50.
    expect(aggregate.medianEtaErrorPct).toBeCloseTo(15, 10);
    // Nearest-rank p95 of 6 samples is the largest (index 5).
    expect(aggregate.p95EtaErrorPct).toBeCloseTo(50, 10);
    expect(aggregate.meanEtaErrorPct).toBeCloseTo((20 + 10 + 0 + 10 + 20 + 50) / 6, 10);
    // Signed biases: -20, -10, 0, +10, +20, +50 -> median +5 (underestimated).
    expect(aggregate.medianBiasPct).toBeCloseTo(5, 10);
    expect(aggregate.biasDirection).toBe("underestimated");
    expect(aggregate.underestimatedCount).toBe(3);
    expect(aggregate.overestimatedCount).toBe(2);
    expect(aggregate.withinTargetBandCount).toBe(5);
    expect(aggregate.targetBandPassRate).toBeCloseTo(5 / 6, 10);
    expect(aggregate.targetBandPct).toBe(20);
  });

  test("detects overestimated bias and handles empty or all-zero samples", () => {
    const faster = [800, 700, 900].map((wallMs) =>
      compareEnrichmentPlanToActual({ estimatedMs: 1000 }, { wallMs }),
    );
    const over = aggregateEtaAccuracy(faster);
    expect(over.biasDirection).toBe("overestimated");
    expect(over.medianBiasPct).toBeLessThan(0);
    expect(over.underestimatedCount).toBe(0);
    expect(over.overestimatedCount).toBe(3);
    // 800 (-20%) and 900 (-10%) are inside the band; 700 (-30%) is outside.
    expect(over.targetBandPassRate).toBeCloseTo(2 / 3, 10);

    const empty = aggregateEtaAccuracy([]);
    expect(empty.count).toBe(0);
    expect(empty.medianEtaErrorPct).toBeNull();
    expect(empty.p95EtaErrorPct).toBeNull();
    expect(empty.meanEtaErrorPct).toBeNull();
    expect(empty.medianBiasPct).toBeNull();
    expect(empty.biasDirection).toBe("none");
    expect(empty.targetBandPassRate).toBe(0);

    // A zero-estimate non-zero-actual sample is counted but has no relative error.
    const unmeasured = aggregateEtaAccuracy([
      compareEnrichmentPlanToActual({ estimatedMs: 0 }, { wallMs: 500 }),
    ]);
    expect(unmeasured.count).toBe(1);
    expect(unmeasured.measuredCount).toBe(0);
    expect(unmeasured.medianEtaErrorPct).toBeNull();
    expect(unmeasured.p95EtaErrorPct).toBeNull();
    expect(unmeasured.biasDirection).toBe("none");
    expect(unmeasured.withinTargetBandCount).toBe(0);
    expect(unmeasured.targetBandPassRate).toBe(0);
  });
});
