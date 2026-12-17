import { beforeAll, describe, expect, test } from "bun:test";

import {
  DEFAULT_THRESHOLD_GRID,
  buildAbstentionManifest,
  calibrateAbstentionThreshold,
  computeAbstentionCurve,
  computeAurc,
  renderAbstentionCurveMarkdown,
  runExpandedCalibrationBenchmark,
  selectOperatingPoint,
  wilsonInterval,
  type ExpandedCalibrationRun,
} from "../src/calibration.ts";
import {
  EXPANDED_CATEGORIES,
  EXPANDED_CORPUS_STATS,
  EXPANDED_DEV_QUERY_IDS,
  EXPANDED_QUERIES,
  EXPANDED_SPLIT_HASH,
  EXPANDED_TEST_QUERY_IDS,
  LOCKED_EXPANDED_SPLIT_HASH,
  splitForExpandedQueryId,
  validateExpandedCorpus,
} from "../src/expanded-corpus.ts";
import {
  BENCHMARK_MANIFEST_SCHEMA,
  verifyBenchmarkManifest,
} from "../../credibility/src/manifest.ts";

/**
 * Expanded abstention calibration benchmark test.
 *
 * Runs the 160-probe / 10-category expanded corpus once over Tier 0, then
 * asserts split discipline (locked 40/60 SHA-256 split), monotonic
 * risk-coverage sweep, AURC math, dev-only threshold selection with a single
 * held-out test evaluation, zero forbidden/cross-scope/archived leaks, Wilson
 * 95% CIs on every category (hard negatives separate), low-n calibration
 * warnings, and a verified `cortex/benchmark-manifest@1` manifest.
 */

let run: ExpandedCalibrationRun;

beforeAll(async () => {
  run = await runExpandedCalibrationBenchmark({
    generatedAt: "2026-12-17T00:00:00.000Z",
  });
}, 120_000);

describe("expanded abstention calibration corpus", () => {
  test("has >=150 deterministic probes across 10 categories (16 each) including ambiguous_query", () => {
    expect(validateExpandedCorpus()).toEqual([]);
    expect(EXPANDED_QUERIES.length).toBeGreaterThanOrEqual(150);
    expect(EXPANDED_QUERIES.length).toBe(160);
    expect(EXPANDED_CATEGORIES).toHaveLength(10);
    for (const category of EXPANDED_CATEGORIES) {
      expect(
        EXPANDED_QUERIES.filter((query) => query.category === category.id),
      ).toHaveLength(16);
    }
    const ambiguous = EXPANDED_QUERIES.filter(
      (query) => query.category === "ambiguous_query",
    );
    expect(ambiguous).toHaveLength(16);
    for (const query of ambiguous) {
      expect(query.probeKind).toBe("abstain");
      expect(query.expectation.kind).toBe("abstain");
    }
    expect(new Set(EXPANDED_QUERIES.map((query) => query.id)).size).toBe(160);
  });

  test("splits deterministically 40% dev / 60% test with a locked SHA-256 splitHash", () => {
    expect(EXPANDED_SPLIT_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(EXPANDED_SPLIT_HASH).toBe(LOCKED_EXPANDED_SPLIT_HASH);
    expect(EXPANDED_SPLIT_HASH).toBe(EXPANDED_CORPUS_STATS.splitHash);
    const dev = [...EXPANDED_DEV_QUERY_IDS];
    const testIds = [...EXPANDED_TEST_QUERY_IDS];
    expect(dev).toHaveLength(64);
    expect(testIds).toHaveLength(96);
    expect(dev.length / EXPANDED_QUERIES.length).toBeCloseTo(0.4, 12);
    expect(testIds.length / EXPANDED_QUERIES.length).toBeCloseTo(0.6, 12);
    const devSet = new Set(dev);
    expect(devSet.size).toBe(dev.length);
    expect(new Set(testIds).size).toBe(testIds.length);
    expect(dev.filter((id) => testIds.includes(id))).toEqual([]);
    expect(new Set([...dev, ...testIds]).size).toBe(EXPANDED_QUERIES.length);
    for (const query of EXPANDED_QUERIES) {
      const split = splitForExpandedQueryId(query.id);
      expect(split === "dev" || split === "test").toBe(true);
    }
    // Re-validating the corpus recomputes the split and matches the lock.
    expect(validateExpandedCorpus()).toEqual([]);
    expect(EXPANDED_SPLIT_HASH).toBe(LOCKED_EXPANDED_SPLIT_HASH);
  });
});

describe("expanded calibration run and hard invariants", () => {
  test("runs the full expanded corpus with zero ingest errors and zero leaks", () => {
    expect(run.ingest.errors).toEqual([]);
    expect(run.ingest.evidence).toBe(EXPANDED_CORPUS_STATS.documents);
    expect(run.ingest.beliefs).toBe(EXPANDED_CORPUS_STATS.beliefs);
    expect(run.ingest.archived).toBe(8);
    expect(run.ingest.cryptoShredded).toBe(8);
    expect(run.ingest.supersededEvidence).toBe(8);
    expect(run.outcomes).toHaveLength(160);
    expect(run.devN).toBe(64);
    expect(run.testN).toBe(96);
    for (const outcome of run.outcomes) {
      expect(outcome.forbiddenHits).toEqual([]);
      expect(outcome.archivedLeaks).toEqual([]);
      expect(outcome.crossScopeLeaks).toEqual([]);
    }
    expect(run.baselineMetrics.forbiddenLeakCount).toBe(0);
    expect(run.baselineMetrics.archivedLeakCount).toBe(0);
    expect(run.baselineMetrics.crossScopeLeakCount).toBe(0);
    expect(run.calibration.devMetrics.leakCount).toBe(0);
    expect(run.calibration.testMetrics.leakCount).toBe(0);
  });

  test("selects the operating threshold on dev only and evaluates held-out test once at that threshold", () => {
    const calibration = run.calibration;
    expect(calibration.devN).toBe(64);
    expect(calibration.testN).toBe(96);
    expect(calibration.devMetrics.threshold).toBe(calibration.recommendedThreshold);
    expect(calibration.testMetrics.threshold).toBe(calibration.recommendedThreshold);
    const expectedOperatingPoint = selectOperatingPoint(calibration.curve);
    expect(expectedOperatingPoint).not.toBeNull();
    expect(calibration.recommendedThreshold).toBe(expectedOperatingPoint?.threshold ?? -1);
    expect(calibration.g3Passed).toBe(calibration.testMetrics.meetsG3Gate);

    const devIdSet = new Set(EXPANDED_DEV_QUERY_IDS);
    const testIdSet = new Set(EXPANDED_TEST_QUERY_IDS);
    const devOutcomes = run.outcomes.filter((outcome) => devIdSet.has(outcome.id));
    const expectedDevCurve = computeAbstentionCurve(
      devOutcomes,
      calibration.curve.map((point) => point.threshold),
    );
    expect(calibration.curve).toEqual(expectedDevCurve);
    expect(calibration.testMetrics.n).toBe(96);

    // Changing held-out test scores must not move the dev-selected threshold.
    const mutated = run.outcomes.map((outcome) =>
      testIdSet.has(outcome.id)
        ? {
            ...outcome,
            status: "ok" as const,
            strictAbstention: false,
            answered: true,
            itemCount: 1,
            topScore: 0.5,
          }
        : outcome,
    );
    const mutatedCalibration = calibrateAbstentionThreshold(mutated, {
      embedderId: run.embedderId,
      scopeId: run.scopeId,
      devIds: EXPANDED_DEV_QUERY_IDS,
      testIds: EXPANDED_TEST_QUERY_IDS,
    });
    expect(mutatedCalibration.recommendedThreshold).toBe(calibration.recommendedThreshold);
    expect(mutatedCalibration.curve).toEqual(calibration.curve);
  });

  test("hard-negative categories are reported separately with exact Wilson 95% CIs", () => {
    for (const evaluation of [run.calibration.devMetrics, run.calibration.testMetrics]) {
      const plausible = evaluation.hardNegatives.plausible_unsupported_premise;
      const homonym = evaluation.hardNegatives.near_homonym_entity;
      expect(plausible.n).toBeGreaterThan(0);
      expect(homonym.n).toBeGreaterThan(0);
      expect(plausible.falseAnswerCi95).toEqual(
        wilsonInterval(plausible.falseAnswers, plausible.n).ci95,
      );
      expect(homonym.falseAnswerCi95).toEqual(
        wilsonInterval(homonym.falseAnswers, homonym.n).ci95,
      );
      expect(plausible.falseAnswerCi95[0]).toBeLessThanOrEqual(plausible.falseAnswerRate);
      expect(plausible.falseAnswerRate).toBeLessThanOrEqual(plausible.falseAnswerCi95[1]);
      expect(homonym.falseAnswerCi95[0]).toBeLessThanOrEqual(homonym.falseAnswerRate);
      expect(homonym.falseAnswerRate).toBeLessThanOrEqual(homonym.falseAnswerCi95[1]);
      expect(evaluation.hardNegativeFalseAnswerRate).toBeCloseTo(
        (plausible.falseAnswers + homonym.falseAnswers) / (plausible.n + homonym.n),
        12,
      );
    }
  });

  test("publishes Wilson 95% CIs on every category (all 10)", () => {
    for (const evaluation of [run.calibration.devMetrics, run.calibration.testMetrics]) {
      expect(evaluation.perCategory).toHaveLength(10);
      for (const row of evaluation.perCategory) {
        expect(row.primaryCi95[0]).toBeGreaterThanOrEqual(0);
        expect(row.primaryCi95[1]).toBeLessThanOrEqual(1);
        expect(row.primaryCi95[0]).toBeLessThanOrEqual(row.primaryRate);
        expect(row.primaryRate).toBeLessThanOrEqual(row.primaryCi95[1]);
        if (row.correctAbstentionRate !== null) {
          expect(row.correctAbstentionCi95).not.toBeNull();
          const ci = row.correctAbstentionCi95;
          if (ci) {
            expect(ci[0]).toBeGreaterThanOrEqual(0);
            expect(ci[1]).toBeLessThanOrEqual(1);
            expect(ci[0]).toBeLessThanOrEqual(row.correctAbstentionRate);
            expect(row.correctAbstentionRate).toBeLessThanOrEqual(ci[1]);
          }
        }
        if (row.falseAnswerRate !== null) {
          expect(row.falseAnswerCi95).not.toBeNull();
          const ci = row.falseAnswerCi95;
          if (ci) {
            expect(ci[0]).toBeGreaterThanOrEqual(0);
            expect(ci[1]).toBeLessThanOrEqual(1);
            expect(ci[0]).toBeLessThanOrEqual(row.falseAnswerRate);
            expect(row.falseAnswerRate).toBeLessThanOrEqual(ci[1]);
          }
        }
        if (row.correctAbstentionRate !== null && row.falseAnswerRate !== null) {
          expect(row.correctAbstentionRate + row.falseAnswerRate).toBeCloseTo(1, 12);
        }
      }
    }
  });
});

describe("risk-coverage curve and AURC", () => {
  test("sweeps the 0.00..1.00 0.05 grid monotonically", () => {
    const curve = computeAbstentionCurve(run.outcomes);
    expect(curve).toHaveLength(DEFAULT_THRESHOLD_GRID.length);
    expect(curve.map((point) => point.threshold)).toEqual([...DEFAULT_THRESHOLD_GRID]);
    const epsilon = 1e-12;
    for (let index = 0; index < curve.length; index += 1) {
      const point = curve[index];
      if (!point) throw new Error(`missing curve point ${index}`);
      for (const rate of [
        point.coverage,
        point.answerableAnsweredRate,
        point.falseAbstentionRate,
        point.correctAbstentionRate,
        point.falseAnswerRate,
        point.hardNegativeFalseAnswerRate,
      ]) {
        expect(rate).toBeGreaterThanOrEqual(0);
        expect(rate).toBeLessThanOrEqual(1);
      }
      for (const ci of [
        point.falseAbstentionCi95,
        point.correctAbstentionCi95,
        point.falseAnswerCi95,
      ]) {
        expect(ci[0]).toBeGreaterThanOrEqual(0);
        expect(ci[1]).toBeLessThanOrEqual(1);
        expect(ci[0]).toBeLessThanOrEqual(ci[1]);
      }
      expect(point.falseAbstentionCi95[0]).toBeLessThanOrEqual(point.falseAbstentionRate);
      expect(point.falseAbstentionRate).toBeLessThanOrEqual(point.falseAbstentionCi95[1]);
      expect(point.correctAbstentionCi95[0]).toBeLessThanOrEqual(point.correctAbstentionRate);
      expect(point.correctAbstentionRate).toBeLessThanOrEqual(point.correctAbstentionCi95[1]);
      expect(point.falseAnswerCi95[0]).toBeLessThanOrEqual(point.falseAnswerRate);
      expect(point.falseAnswerRate).toBeLessThanOrEqual(point.falseAnswerCi95[1]);
      expect(typeof point.meetsG3Gate).toBe("boolean");
      if (index === 0) continue;
      const previous = curve[index - 1];
      if (!previous) continue;
      expect(point.threshold).toBeGreaterThan(previous.threshold);
      expect(point.coverage).toBeLessThanOrEqual(previous.coverage + epsilon);
      expect(point.falseAbstentionRate).toBeGreaterThanOrEqual(
        previous.falseAbstentionRate - epsilon,
      );
      expect(point.correctAbstentionRate).toBeGreaterThanOrEqual(
        previous.correctAbstentionRate - epsilon,
      );
      expect(point.falseAnswerRate).toBeLessThanOrEqual(previous.falseAnswerRate + epsilon);
      expect(point.hardNegativeFalseAnswerRate).toBeLessThanOrEqual(
        previous.hardNegativeFalseAnswerRate + epsilon,
      );
    }
  });

  test("calibration curve includes the required grid and exact score thresholds monotonically", () => {
    const curve = run.calibration.curve;
    expect(curve.length).toBeGreaterThanOrEqual(DEFAULT_THRESHOLD_GRID.length);
    const thresholds = curve.map((point) => point.threshold);
    for (const gridThreshold of DEFAULT_THRESHOLD_GRID) {
      expect(thresholds).toContain(gridThreshold);
    }
    for (let index = 1; index < curve.length; index += 1) {
      const previous = curve[index - 1];
      const point = curve[index];
      if (!previous || !point) continue;
      expect(point.threshold).toBeGreaterThan(previous.threshold);
      expect(point.coverage).toBeLessThanOrEqual(previous.coverage + 1e-12);
      expect(point.falseAbstentionRate).toBeGreaterThanOrEqual(
        previous.falseAbstentionRate - 1e-12,
      );
      expect(point.correctAbstentionRate).toBeGreaterThanOrEqual(
        previous.correctAbstentionRate - 1e-12,
      );
    }
  });

  test("AURC math is exact on known synthetic risk-coverage curves", () => {
    expect(computeAurc([])).toBe(0);
    expect(
      computeAurc([
        { coverage: 0, falseAnswerRate: 0 },
        { coverage: 1, falseAnswerRate: 1 },
      ]),
    ).toBeCloseTo(0.5, 12);
    // (0 -> 0.5 at risk 1) = 0.25; (0.5 -> 1 at risk 0.2) = 0.3; total 0.55.
    expect(
      computeAurc([
        { coverage: 0.5, falseAnswerRate: 1 },
        { coverage: 1, falseAnswerRate: 0.2 },
        { coverage: 0, falseAnswerRate: 0 },
      ]),
    ).toBeCloseTo(0.55, 12);
    const observed = computeAurc(run.calibration.curve);
    expect(observed).toBeGreaterThanOrEqual(0);
    expect(observed).toBeLessThanOrEqual(1);
    expect(observed).toBeCloseTo(run.calibration.aurc, 12);
    console.log(
      `[abstention-calibration] Tier 0 AURC(dev)=${run.calibration.aurc.toFixed(4)} ` +
        `operatingThreshold=${run.calibration.recommendedThreshold.toFixed(6)} ` +
        `devCorrectAbstention=${run.calibration.devMetrics.correctAbstentionRate.toFixed(3)} ` +
        `testCorrectAbstention=${run.calibration.testMetrics.correctAbstentionRate.toFixed(3)} ` +
        `testFalseAbstention=${run.calibration.testMetrics.falseAbstentionRate.toFixed(3)} ` +
        `testHardNegativeFalseAnswer=${run.calibration.testMetrics.hardNegativeFalseAnswerRate.toFixed(3)} ` +
        `g3Passed=${String(run.calibration.g3Passed)}`,
    );
  });

  test("Wilson interval remains exact at the 5/10 reference point", () => {
    const half = wilsonInterval(5, 10);
    expect(half.rate).toBe(0.5);
    expect(half.ci95[0]).toBeCloseTo(0.2366, 3);
    expect(half.ci95[1]).toBeCloseTo(0.7634, 3);
    expect(wilsonInterval(0, 0)).toEqual({ rate: 0, ci95: [0, 1] });
  });
});

describe("per-(scope, embedder) calibration helper", () => {
  test("warns when the calibration sample is below the n >= 60 minimum", () => {
    expect(run.calibration.warnings).toEqual([]);
    const small = run.outcomes.slice(0, 20);
    const result = calibrateAbstentionThreshold(small, {
      embedderId: run.embedderId,
      scopeId: run.scopeId,
    });
    expect(result.devN + result.testN).toBe(20);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((warning) => warning.includes("60"))).toBe(true);
    expect(result.embedderId).toBe(run.embedderId);
    expect(result.scopeId).toBe(run.scopeId);
    expect(Number.isFinite(result.recommendedThreshold)).toBe(true);
    expect(result.curve.length).toBeGreaterThan(0);
    expect(result.g3Passed).toBe(result.testMetrics.meetsG3Gate);
  });
});

describe("manifest and markdown output", () => {
  test("emits a verified cortex/benchmark-manifest@1 with the locked splitHash", () => {
    const { manifest, verification } = buildAbstentionManifest({
      run,
      gitCommit: "abc123def456",
      gitDirty: false,
      executedAt: "2026-12-17T00:00:00.000Z",
      profile: "reproduce",
    });
    expect(manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    const rechecked = verifyBenchmarkManifest(manifest);
    expect(rechecked.ok).toBe(true);
    expect(manifest.datasets).toHaveLength(1);
    expect(manifest.datasets[0]?.origin).toBe("cortex_authored");
    expect(manifest.datasets[0]?.splitHash).toBe(EXPANDED_SPLIT_HASH);
    expect(manifest.datasets[0]?.nQueries).toBe(EXPANDED_QUERIES.length);
    expect(manifest.suites.length).toBeGreaterThanOrEqual(2);
    expect(
      manifest.suites.every((suite) => suite.origin === "cortex_authored"),
    ).toBe(true);
    expect(
      manifest.suites.some((suite) => suite.lowSampleWarning === true),
    ).toBe(true);
  });

  test("renders a clean ASCII/Markdown risk-coverage table", () => {
    const markdown = renderAbstentionCurveMarkdown(run.calibration.curve, {
      calibration: run.calibration,
    });
    expect(markdown).toContain("| Threshold | Coverage |");
    expect(markdown).toContain("AURC");
    expect(markdown).toContain("plausible_unsupported_premise");
    expect(markdown).toContain("near_homonym_entity");
    expect(markdown).toContain("Per-Category Wilson 95% CIs");
    expect(markdown).not.toContain("\t");
    // eslint-disable-next-line no-control-regex
    expect(/^[\x00-\x7F]*$/.test(markdown)).toBe(true);
    const raw = renderAbstentionCurveMarkdown(run.calibration.curve);
    expect(raw).toContain("| Threshold | Coverage |");
  });
});
