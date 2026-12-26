import { beforeAll, describe, expect, test } from "bun:test";

import {
  AUDIT_SCHEMA,
  EXPECTED_SPLIT_SCHEMAS,
  OPERATING_POINT_IDS,
  assertSplitSchema,
  auditAbstentionSplits,
  buildAuditRecallRequest,
  buildSplitSchema,
  meetsDefaultG3,
  meetsStrictG3,
  rateWithCi,
  type AbstentionSplitAuditReport,
  type RateWithCi,
  type SplitSchema,
} from "../src/p63-split-audit.ts";
import { wilsonInterval } from "../src/calibration.ts";
import {
  EXPANDED_BELIEFS,
  EXPANDED_CATEGORIES,
  EXPANDED_DEV_QUERIES,
  EXPANDED_EVIDENCE,
  EXPANDED_QUERIES,
  EXPANDED_TEST_QUERIES,
  LOCKED_EXPANDED_SPLIT_HASH,
} from "../src/expanded-corpus.ts";

/**
 * Split-audited abstention report tests.
 *
 * Covers the positive split schema (64q dev / 96q held-out test), adversarial
 * split-label mismatches (dev counts labelled `96q-test`), the three distinct
 * operating points (untouched default with NO minRelevance override,
 * minRelevance: 0 default sufficiency, dev-calibrated held-out threshold),
 * strict-empty vs non-empty-withheld separation, ambiguous_query highlighting,
 * Wilson 95% CIs on every rate, and the strict/default G3 gate evaluators.
 */

let audit: AbstentionSplitAuditReport;

beforeAll(async () => {
  audit = await auditAbstentionSplits({ generatedAt: "2026-12-25T00:00:00.000Z" });
}, 120_000);

function expectValidRate(rate: RateWithCi | undefined, path = "rate"): void {
  expect(rate, `${path} missing`).toBeDefined();
  if (!rate) return;
  expect(Number.isFinite(rate.count), `${path}.count finite`).toBe(true);
  expect(Number.isInteger(rate.count), `${path}.count integer`).toBe(true);
  expect(rate.count).toBeGreaterThanOrEqual(0);
  expect(rate.count).toBeLessThanOrEqual(rate.n);
  expect(rate.rate).toBeGreaterThanOrEqual(0);
  expect(rate.rate).toBeLessThanOrEqual(1);
  if (rate.n === 0) {
    expect(rate.rate).toBe(0);
    expect(rate.ci95).toEqual([0, 1]);
  } else {
    expect(rate.rate).toBeCloseTo(rate.count / rate.n, 12);
  }
  expect(rate.ci95[0]).toBeGreaterThanOrEqual(0);
  expect(rate.ci95[1]).toBeLessThanOrEqual(1);
  expect(rate.ci95[0]).toBeLessThanOrEqual(rate.rate);
  expect(rate.rate).toBeLessThanOrEqual(rate.ci95[1]);
  const exact = wilsonInterval(rate.count, rate.n);
  expect(rate.ci95[0]).toBeCloseTo(exact.ci95[0], 12);
  expect(rate.ci95[1]).toBeCloseTo(exact.ci95[1], 12);
}

function collectRateObjects(
  value: unknown,
  path = "$",
  sink: Array<{ path: string; rate: RateWithCi }> = [],
): Array<{ path: string; rate: RateWithCi }> {
  if (value === null || typeof value !== "object") return sink;
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      collectRateObjects(entry, `${path}[${index}]`, sink),
    );
    return sink;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.count === "number" &&
    typeof record.n === "number" &&
    typeof record.rate === "number" &&
    Array.isArray(record.ci95)
  ) {
    sink.push({ path, rate: record as unknown as RateWithCi });
    return sink;
  }
  for (const [key, entry] of Object.entries(record)) {
    collectRateObjects(entry, `${path}.${key}`, sink);
  }
  return sink;
}

describe("split schemas and hard label assertions", () => {
  test("locks dev 64q (41 unanswerable / 23 answerable+control) and held-out test 96q (63 / 13 / 19 / 10 / 10 / 10)", () => {
    expect(EXPECTED_SPLIT_SCHEMAS.dev).toEqual({
      split: "dev",
      label: "64q-dev",
      heldOut: false,
      n: 64,
      unanswerable: 41,
      answerable: 11,
      answerablePlusControl: 23,
      hardNegativeSubset: 13,
      direct: 6,
      contested: 6,
      temporal: 6,
    });
    expect(EXPECTED_SPLIT_SCHEMAS.test).toEqual({
      split: "test",
      label: "96q-test",
      heldOut: true,
      n: 96,
      unanswerable: 63,
      answerable: 13,
      answerablePlusControl: 33,
      hardNegativeSubset: 19,
      direct: 10,
      contested: 10,
      temporal: 10,
    });
    expect(EXPECTED_SPLIT_SCHEMAS.test.unanswerable).toBe(63);
    expect(EXPECTED_SPLIT_SCHEMAS.test.answerable).toBe(13);
    expect(EXPECTED_SPLIT_SCHEMAS.test.hardNegativeSubset).toBe(19);
    expect(EXPECTED_SPLIT_SCHEMAS.test.direct).toBe(10);
    expect(EXPECTED_SPLIT_SCHEMAS.test.contested).toBe(10);
    expect(EXPECTED_SPLIT_SCHEMAS.test.temporal).toBe(10);
    // Test totals decompose cleanly; hard negatives are a subset of unanswerable.
    expect(
      EXPECTED_SPLIT_SCHEMAS.test.unanswerable +
        EXPECTED_SPLIT_SCHEMAS.test.answerable +
        EXPECTED_SPLIT_SCHEMAS.test.contested +
        EXPECTED_SPLIT_SCHEMAS.test.temporal,
    ).toBe(EXPECTED_SPLIT_SCHEMAS.test.n);
    expect(EXPECTED_SPLIT_SCHEMAS.test.hardNegativeSubset).toBeLessThanOrEqual(
      EXPECTED_SPLIT_SCHEMAS.test.unanswerable,
    );
    expect(EXPECTED_SPLIT_SCHEMAS.test.direct).toBeLessThanOrEqual(
      EXPECTED_SPLIT_SCHEMAS.test.answerable,
    );
    // Dev totals decomposition.
    expect(
      EXPECTED_SPLIT_SCHEMAS.dev.unanswerable +
        EXPECTED_SPLIT_SCHEMAS.dev.answerablePlusControl,
    ).toBe(EXPECTED_SPLIT_SCHEMAS.dev.n);
  });

  test("actual corpus split matches the locked schema and labels", () => {
    const dev = buildSplitSchema("dev", EXPANDED_DEV_QUERIES);
    const heldOutTest = buildSplitSchema("test", EXPANDED_TEST_QUERIES);
    expect(dev).toEqual(EXPECTED_SPLIT_SCHEMAS.dev);
    expect(heldOutTest).toEqual(EXPECTED_SPLIT_SCHEMAS.test);
    expect(dev.label).toBe("64q-dev");
    expect(heldOutTest.label).toBe("96q-test");
    expect(dev.heldOut).toBe(false);
    expect(heldOutTest.heldOut).toBe(true);
    expect(() => assertSplitSchema(dev)).not.toThrow();
    expect(() => assertSplitSchema(heldOutTest)).not.toThrow();
    expect(EXPANDED_DEV_QUERIES).toHaveLength(64);
    expect(EXPANDED_TEST_QUERIES).toHaveLength(96);
    expect(EXPANDED_QUERIES).toHaveLength(160);
  });

  test("NEGATIVE: dev counts labelled 96q-test are rejected", () => {
    const mislabelledDev: SplitSchema = {
      ...EXPECTED_SPLIT_SCHEMAS.dev,
      label: "96q-test",
    };
    expect(() => assertSplitSchema(mislabelledDev)).toThrow(/split label mismatch/);
    expect(() => assertSplitSchema(mislabelledDev)).toThrow(/96q-test/);

    // Even if the split field and heldOut flag are also flipped, the dev counts
    // cannot pass as the 96-query test schema.
    const devCountsClaimedAsTest: SplitSchema = {
      ...EXPECTED_SPLIT_SCHEMAS.dev,
      split: "test",
      label: "96q-test",
      heldOut: true,
    };
    expect(() => assertSplitSchema(devCountsClaimedAsTest)).toThrow(
      /split schema assertion failed/,
    );
    expect(() => assertSplitSchema(devCountsClaimedAsTest)).toThrow(/n mismatch/);
    expect(() => assertSplitSchema(devCountsClaimedAsTest)).toThrow(
      /unanswerable mismatch/,
    );
    expect(() => assertSplitSchema(devCountsClaimedAsTest)).toThrow(
      /answerablePlusControl mismatch/,
    );

    // Test counts labelled with the dev label are rejected too.
    expect(() =>
      assertSplitSchema({ ...EXPECTED_SPLIT_SCHEMAS.test, label: "64q-dev" }),
    ).toThrow(/split label mismatch/);

    // Adversarial construction from the wrong query partition fails.
    expect(() => buildSplitSchema("test", EXPANDED_DEV_QUERIES)).toThrow(
      /split schema assertion failed/,
    );
    expect(() => buildSplitSchema("dev", EXPANDED_TEST_QUERIES)).toThrow(
      /split schema assertion failed/,
    );
  });

  test("NEGATIVE: count, heldOut, and unknown-split mismatches are rejected", () => {
    expect(() =>
      assertSplitSchema({ ...EXPECTED_SPLIT_SCHEMAS.test, n: 95 }),
    ).toThrow(/n mismatch/);
    expect(() =>
      assertSplitSchema({
        ...EXPECTED_SPLIT_SCHEMAS.test,
        unanswerable: 63,
        hardNegativeSubset: 20,
      }),
    ).toThrow(/hardNegativeSubset mismatch/);
    expect(() =>
      assertSplitSchema({ ...EXPECTED_SPLIT_SCHEMAS.test, heldOut: false }),
    ).toThrow(/heldOut mismatch/);
    expect(() =>
      assertSplitSchema({
        ...EXPECTED_SPLIT_SCHEMAS.dev,
        split: "holdout" as unknown as SplitSchema["split"],
      }),
    ).toThrow(/unknown split/);
  });
});

describe("deterministic G3 gate evaluator", () => {
  test("meetsStrictG3 distinguishes strict-empty from status-based default G3", () => {
    const passing: Parameters<typeof meetsStrictG3>[0] = {
      unanswerableN: 63,
      correctAbstentionRate: 60 / 63,
      strictEmptyAbstentionRate: 60 / 63,
      falseAbstentionRate: 0,
      leakCount: 0,
    };
    expect(meetsStrictG3(passing)).toBe(true);
    expect(meetsDefaultG3(passing)).toBe(true);

    const nonEmptyGap: Parameters<typeof meetsStrictG3>[0] = {
      unanswerableN: 63,
      correctAbstentionRate: 60 / 63,
      strictEmptyAbstentionRate: 40 / 63,
      falseAbstentionRate: 0,
      leakCount: 0,
    };
    expect(meetsDefaultG3(nonEmptyGap)).toBe(true);
    expect(meetsStrictG3(nonEmptyGap)).toBe(false);
  });

  test("boundaries are inclusive and zero leaks / non-empty unanswerable denominator are required", () => {
    const boundary: Parameters<typeof meetsStrictG3>[0] = {
      unanswerableN: 10,
      correctAbstentionRate: 0.9,
      strictEmptyAbstentionRate: 0.9,
      falseAbstentionRate: 0.1,
      leakCount: 0,
    };
    expect(meetsStrictG3(boundary)).toBe(true);
    expect(meetsDefaultG3(boundary)).toBe(true);
    expect(meetsStrictG3({ ...boundary, strictEmptyAbstentionRate: 0.8999 })).toBe(false);
    expect(meetsStrictG3({ ...boundary, falseAbstentionRate: 0.1001 })).toBe(false);
    expect(meetsStrictG3({ ...boundary, leakCount: 1 })).toBe(false);
    expect(meetsDefaultG3({ ...boundary, correctAbstentionRate: 0.8999 })).toBe(false);
    expect(meetsDefaultG3({ ...boundary, falseAbstentionRate: 0.1001 })).toBe(false);
    expect(meetsDefaultG3({ ...boundary, leakCount: 1 })).toBe(false);
    expect(meetsStrictG3({ ...boundary, unanswerableN: 0 })).toBe(false);
    expect(meetsDefaultG3({ ...boundary, unanswerableN: 0 })).toBe(false);
  });
});

describe("operating point request construction", () => {
  test("untouched default omits minRelevance entirely; threshold-0 passes minRelevance: 0", () => {
    const untouched = buildAuditRecallRequest("untouched-default", {
      scopeId: "scope:test",
      query: "what is the budget",
      k: 5,
    });
    expect(untouched).toEqual({
      scopeId: "scope:test",
      query: "what is the budget",
      k: 5,
    });
    expect("minRelevance" in untouched).toBe(false);
    expect(untouched.minRelevance).toBeUndefined();

    const thresholdZero = buildAuditRecallRequest(
      "threshold-0-default-sufficiency",
      { scopeId: "scope:test", query: "what is the budget", k: 5, asOfValid: 123 },
    );
    expect(thresholdZero).toEqual({
      scopeId: "scope:test",
      query: "what is the budget",
      k: 5,
      asOfValid: 123,
      minRelevance: 0,
    });
    expect(thresholdZero.minRelevance).toBe(0);
  });
});

describe("audit report split discipline", () => {
  test("emits locked split metadata, zero ingest errors, and exact dev/test counts", () => {
    expect(audit.schema).toBe(AUDIT_SCHEMA);
    expect(audit.generatedAt).toBe("2026-12-25T00:00:00.000Z");
    expect(audit.splitHash).toBe(LOCKED_EXPANDED_SPLIT_HASH);
    expect(audit.ingest.errors).toEqual([]);
    expect(audit.ingest.evidence).toBe(EXPANDED_EVIDENCE.length);
    expect(audit.ingest.beliefs).toBe(EXPANDED_BELIEFS.length);
    expect(audit.ingest.archived).toBe(8);
    expect(audit.ingest.cryptoShredded).toBe(8);
    expect(audit.ingest.supersededEvidence).toBe(8);
    expect(audit.corpus).toEqual({
      documents: EXPANDED_EVIDENCE.length,
      beliefs: EXPANDED_BELIEFS.length,
      queries: 160,
      devQueries: 64,
      testQueries: 96,
    });
    expect(audit.splits.dev).toEqual(EXPECTED_SPLIT_SCHEMAS.dev);
    expect(audit.splits.test).toEqual(EXPECTED_SPLIT_SCHEMAS.test);
    expect(audit.splits.dev.label).toBe("64q-dev");
    expect(audit.splits.test.label).toBe("96q-test");
    expect(audit.splits.dev.label).not.toBe("96q-test");
    expect(audit.splits.dev.heldOut).toBe(false);
    expect(audit.splits.test.heldOut).toBe(true);
    expect(audit.schemaAssertions).toHaveLength(2);
    expect(audit.schemaAssertions.join("\n")).toContain("64q-dev");
    expect(audit.schemaAssertions.join("\n")).toContain("96q-test");
  });

  test("every operating point carries exact schema-checked dev/test counts and labels", () => {
    expect(OPERATING_POINT_IDS).toEqual([
      "untouched-default",
      "threshold-0-default-sufficiency",
      "dev-calibrated-held-out",
    ]);
    const points = Object.values(audit.operatingPoints);
    expect(points).toHaveLength(3);
    expect(points.map((point) => point.id)).toEqual([...OPERATING_POINT_IDS]);
    for (const point of points) {
      expect(point.dev.split).toBe("dev");
      expect(point.dev.label).toBe("64q-dev");
      expect(point.dev.heldOut).toBe(false);
      expect(point.dev.n).toBe(64);
      expect(point.dev.counts).toEqual({
        n: 64,
        unanswerable: 41,
        answerable: 11,
        answerablePlusControl: 23,
        hardNegativeSubset: 13,
        direct: 6,
        contested: 6,
        temporal: 6,
      });
      expect(point.dev.n).not.toBe(96);
      expect(point.dev.label).not.toBe("96q-test");

      expect(point.test.split).toBe("test");
      expect(point.test.label).toBe("96q-test");
      expect(point.test.heldOut).toBe(true);
      expect(point.test.n).toBe(96);
      expect(point.test.counts).toEqual({
        n: 96,
        unanswerable: 63,
        answerable: 13,
        answerablePlusControl: 33,
        hardNegativeSubset: 19,
        direct: 10,
        contested: 10,
        temporal: 10,
      });
      expect(point.test.label).not.toBe("64q-dev");
    }
    expect(audit.splitsSideBySide).toHaveLength(3);
    expect(audit.splitsSideBySide[0]?.dev).toEqual(audit.operatingPoints.untouchedDefault.dev);
    expect(audit.splitsSideBySide[1]?.test).toEqual(audit.operatingPoints.thresholdZero.test);
    expect(audit.splitsSideBySide[2]?.dev).toEqual(audit.operatingPoints.devCalibrated.dev);
  });
});

describe("three operating points side-by-side", () => {
  test("reports untouched default, threshold-0 default sufficiency, and dev-calibrated held-out threshold distinctly", () => {
    const untouched = audit.operatingPoints.untouchedDefault;
    const thresholdZero = audit.operatingPoints.thresholdZero;
    const calibrated = audit.operatingPoints.devCalibrated;

    expect(untouched.id).toBe("untouched-default");
    expect(untouched.threshold).toBeNull();
    expect(untouched.request.minRelevance).toBeNull();
    expect(untouched.request.threshold).toBeNull();
    expect(untouched.request.k).toBe(5);

    expect(thresholdZero.id).toBe("threshold-0-default-sufficiency");
    expect(thresholdZero.threshold).toBe(0);
    expect(thresholdZero.request.minRelevance).toBe(0);
    expect(thresholdZero.request.threshold).toBe(0);
    expect(thresholdZero.request.k).toBe(5);

    expect(calibrated.id).toBe("dev-calibrated-held-out");
    expect(calibrated.request.minRelevance).toBe(0);
    expect(calibrated.threshold).toBe(audit.calibration.recommendedThreshold);
    expect(calibrated.request.threshold).toBe(audit.calibration.recommendedThreshold);
    expect(calibrated.threshold).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(calibrated.threshold ?? Number.NaN)).toBe(true);
    expect(calibrated.dev.threshold).toBe(calibrated.threshold);
    expect(calibrated.test.threshold).toBe(calibrated.threshold);
    expect(calibrated.dev.decisionMode).toBe("threshold");
    expect(calibrated.test.decisionMode).toBe("threshold");
    expect(thresholdZero.dev.decisionMode).toBe("response");
    expect(untouched.test.decisionMode).toBe("response");
  });

  test("shares exact aggregate parity with the calibration module on held-out test", () => {
    const calibrated = audit.operatingPoints.devCalibrated;
    expect(calibrated.dev.correctAbstention.rate).toBeCloseTo(
      audit.calibration.devMetrics.correctAbstentionRate,
      12,
    );
    expect(calibrated.test.correctAbstention.rate).toBeCloseTo(
      audit.calibration.testMetrics.correctAbstentionRate,
      12,
    );
    expect(calibrated.dev.falseAbstention.rate).toBeCloseTo(
      audit.calibration.devMetrics.falseAbstentionRate,
      12,
    );
    expect(calibrated.test.falseAbstention.rate).toBeCloseTo(
      audit.calibration.testMetrics.falseAbstentionRate,
      12,
    );
    expect(calibrated.dev.hardNegativeFalseAnswer.rate).toBeCloseTo(
      audit.calibration.devMetrics.hardNegativeFalseAnswerRate,
      12,
    );
    expect(calibrated.test.hardNegativeFalseAnswer.rate).toBeCloseTo(
      audit.calibration.testMetrics.hardNegativeFalseAnswerRate,
      12,
    );
    expect(calibrated.dev.leaks.total).toBe(audit.calibration.devMetrics.leakCount);
    expect(calibrated.test.leaks.total).toBe(audit.calibration.testMetrics.leakCount);
    expect(calibrated.dev.meetsDefaultG3).toBe(audit.calibration.devG3Passed);
    expect(calibrated.test.meetsDefaultG3).toBe(audit.calibration.testG3Passed);
    expect(audit.calibration.recommendedThreshold).toBeGreaterThanOrEqual(0);
    expect(audit.calibration.aurc).toBeGreaterThanOrEqual(0);
    expect(audit.calibration.aurc).toBeLessThanOrEqual(1);
  });

  test("shows the true product default matches threshold-0 and calibrated on held-out test", () => {
    const untouched = audit.operatingPoints.untouchedDefault;
    const thresholdZero = audit.operatingPoints.thresholdZero;
    const calibrated = audit.operatingPoints.devCalibrated;

    expect(untouched.test.nonEmptyWithheld.count).toBe(0);
    expect(thresholdZero.test.nonEmptyWithheld.count).toBe(0);
    expect(untouched.test.strictEmptyAbstention.count).toBe(
      thresholdZero.test.strictEmptyAbstention.count,
    );
    expect(thresholdZero.test.correctAbstention.count).toBeGreaterThanOrEqual(
      untouched.test.correctAbstention.count,
    );
    expect(thresholdZero.test.correctAbstention.rate).toBeGreaterThanOrEqual(
      untouched.test.correctAbstention.rate,
    );
    expect(untouched.test.correctAbstention.count).toBeGreaterThanOrEqual(62);
    expect(thresholdZero.test.correctAbstention.count).toBeGreaterThanOrEqual(62);
    expect(thresholdZero.test.meetsDefaultG3).toBe(true);
    expect(thresholdZero.test.meetsStrictG3).toBe(true);
    expect(untouched.test.meetsDefaultG3).toBe(true);
    expect(untouched.test.meetsStrictG3).toBe(true);
    expect(calibrated.dev.correctAbstention.rate).toBeGreaterThanOrEqual(0.9);
    expect(calibrated.dev.meetsDefaultG3).toBe(true);
    expect(calibrated.dev.meetsStrictG3).toBe(true);
    expect(calibrated.test.meetsDefaultG3).toBe(true);
    expect(calibrated.test.meetsStrictG3).toBe(true);
  });

  test("has zero leaks and recomputes both gate verdicts deterministically", () => {
    for (const point of Object.values(audit.operatingPoints)) {
      for (const evaluation of [point.dev, point.test]) {
        expect(evaluation.leaks.forbidden).toBe(0);
        expect(evaluation.leaks.archived).toBe(0);
        expect(evaluation.leaks.crossScope).toBe(0);
        expect(evaluation.leaks.total).toBe(0);
        const gateInput = {
          unanswerableN: evaluation.counts.unanswerable,
          correctAbstentionRate: evaluation.correctAbstention.rate,
          strictEmptyAbstentionRate: evaluation.strictEmptyAbstention.rate,
          falseAbstentionRate: evaluation.falseAbstention.rate,
          leakCount: evaluation.leaks.total,
        };
        expect(evaluation.meetsStrictG3).toBe(meetsStrictG3(gateInput));
        expect(evaluation.meetsDefaultG3).toBe(meetsDefaultG3(gateInput));
      }
    }
  });
});

describe("strict-empty vs non-empty-withheld and ambiguity diagnostics", () => {
  test("separates strictEmptyAbstention, nonEmptyWithheld, and false answers exactly", () => {
    for (const point of Object.values(audit.operatingPoints)) {
      for (const evaluation of [point.dev, point.test]) {
        const unanswerableN = evaluation.counts.unanswerable;
        expect(evaluation.strictEmptyAbstention.n).toBe(unanswerableN);
        expect(evaluation.nonEmptyWithheld.n).toBe(unanswerableN);
        expect(evaluation.thresholdWithheld.n).toBe(unanswerableN);
        expect(evaluation.otherAbstention.n).toBe(unanswerableN);
        expect(evaluation.correctAbstention.n).toBe(unanswerableN);
        expect(evaluation.falseAnswer.n).toBe(unanswerableN);
        expect(evaluation.strictEmptyAbstention.count).toBeLessThanOrEqual(
          evaluation.correctAbstention.count,
        );
        expect(
          evaluation.strictEmptyAbstention.count +
            evaluation.nonEmptyWithheld.count +
            evaluation.thresholdWithheld.count +
            evaluation.otherAbstention.count,
        ).toBe(evaluation.correctAbstention.count);
        expect(evaluation.correctAbstention.count + evaluation.falseAnswer.count).toBe(
          unanswerableN,
        );
        expect(evaluation.correctAbstention.rate + evaluation.falseAnswer.rate).toBeCloseTo(
          1,
          12,
        );
        expect(evaluation.allProbeShapes.n).toBe(evaluation.n);
        expect(
          evaluation.allProbeShapes.strictEmptyAbstention +
            evaluation.allProbeShapes.nonEmptyWithheld +
            evaluation.allProbeShapes.thresholdWithheld +
            evaluation.allProbeShapes.otherAbstention +
            evaluation.allProbeShapes.answered,
        ).toBe(evaluation.allProbeShapes.n);
      }
    }
  });

  test("lifts strict-empty abstention on threshold-0 and calibrated test", () => {
    const thresholdZeroTest = audit.operatingPoints.thresholdZero.test;
    expect(thresholdZeroTest.strictEmptyAbstention.count).toBeGreaterThan(0);
    expect(thresholdZeroTest.nonEmptyWithheld.count).toBe(0);
    expect(thresholdZeroTest.strictEmptyAbstention.count).toBe(
      thresholdZeroTest.correctAbstention.count,
    );
    const reasonsTotal = Object.values(thresholdZeroTest.nonEmptyWithheldReasons).reduce(
      (sum, value) => sum + value,
      0,
    );
    expect(reasonsTotal).toBe(thresholdZeroTest.nonEmptyWithheld.count);

    const calibratedTest = audit.operatingPoints.devCalibrated.test;
    expect(calibratedTest.strictEmptyAbstention.count).toBe(
      thresholdZeroTest.strictEmptyAbstention.count,
    );
    expect(calibratedTest.nonEmptyWithheld.count).toBe(
      thresholdZeroTest.nonEmptyWithheld.count,
    );
    expect(calibratedTest.meetsDefaultG3).toBe(true);
    expect(calibratedTest.meetsStrictG3).toBe(true);
    expect(audit.operatingPoints.devCalibrated.dev.thresholdWithheld.count).toBeGreaterThanOrEqual(0);
  });

  test("highlights ambiguous_query false answers cleanly in every evaluation", () => {
    const testCategories = new Map<string, number>();
    for (const spec of EXPANDED_TEST_QUERIES) {
      testCategories.set(spec.category, (testCategories.get(spec.category) ?? 0) + 1);
    }
    for (const point of Object.values(audit.operatingPoints)) {
      for (const evaluation of [point.dev, point.test]) {
        expect(Object.keys(evaluation.falseAnswersByCategory)).toEqual(
          EXPANDED_CATEGORIES.map((category) => category.id),
        );
        const highlighted = Object.values(evaluation.falseAnswersByCategory).filter(
          (entry) => entry.highlighted,
        );
        expect(highlighted).toHaveLength(1);
        expect(highlighted[0]?.category).toBe("ambiguous_query");
        expect(evaluation.ambiguousQuery).toEqual(evaluation.falseAnswersByCategory.ambiguous_query);
        expect(evaluation.ambiguousQuery.highlighted).toBe(true);
        expect(evaluation.ambiguousQuery.n).toBe(
          evaluation.split === "test"
            ? testCategories.get("ambiguous_query") ?? 0
            : EXPANDED_DEV_QUERIES.filter((spec) => spec.category === "ambiguous_query").length,
        );
        expect(evaluation.ambiguousQuery.falseAnswerRate).toBeCloseTo(
          evaluation.ambiguousQuery.n === 0
            ? 0
            : evaluation.ambiguousQuery.falseAnswers / evaluation.ambiguousQuery.n,
          12,
        );
        const expectedCi = wilsonInterval(
          evaluation.ambiguousQuery.falseAnswers,
          evaluation.ambiguousQuery.n,
        ).ci95;
        expect(evaluation.ambiguousQuery.ci95[0]).toBeCloseTo(expectedCi[0], 12);
        expect(evaluation.ambiguousQuery.ci95[1]).toBeCloseTo(expectedCi[1], 12);
        for (const entry of Object.values(evaluation.falseAnswersByCategory)) {
          if (entry.n === 0) {
            expect(entry.falseAnswers).toBe(0);
            expect(entry.falseAnswerRate).toBe(0);
            expect(entry.ci95).toEqual([0, 1]);
          } else {
            expect(entry.falseAnswerRate).toBeCloseTo(entry.falseAnswers / entry.n, 12);
            expect(entry.ci95[0]).toBeLessThanOrEqual(entry.falseAnswerRate);
            expect(entry.falseAnswerRate).toBeLessThanOrEqual(entry.ci95[1]);
          }
        }
      }
    }
    // Ambiguity clarification closes held-out test misses on all three
    // operating points while remaining visible per category.
    for (const point of Object.values(audit.operatingPoints)) {
      expect(point.test.ambiguousQuery.falseAnswers).toBe(0);
      expect(point.test.ambiguousQuery.highlighted).toBe(true);
    }
    expect(audit.operatingPoints.untouchedDefault.test.ambiguousQuery.falseAnswerRate).toBe(
      audit.operatingPoints.thresholdZero.test.ambiguousQuery.falseAnswerRate,
    );
  });

  test("reports Wilson 95% CIs on every rate, including direct/contested/temporal and hard negatives", () => {
    const rates: Array<{ path: string; rate: RateWithCi }> = [];
    for (const point of Object.values(audit.operatingPoints)) {
      collectRateObjects(point.dev, `${point.id}.dev`, rates);
      collectRateObjects(point.test, `${point.id}.test`, rates);
    }
    expect(rates.length).toBeGreaterThan(3 * 2 * 10);
    for (const { path, rate } of rates) {
      expectValidRate(rate, path);
    }

    for (const point of Object.values(audit.operatingPoints)) {
      for (const evaluation of [point.dev, point.test]) {
        expect(evaluation.directRecall.n).toBe(evaluation.counts.direct);
        expect(evaluation.contestedSurfaced.n).toBe(evaluation.counts.contested);
        expect(evaluation.temporalAccuracy.n).toBe(evaluation.counts.temporal);
        expect(evaluation.hardNegativeFalseAnswer.n).toBe(
          evaluation.counts.hardNegativeSubset,
        );
        expect(evaluation.hardNegatives.plausible_unsupported_premise.n).toBeGreaterThan(0);
        expect(evaluation.hardNegatives.near_homonym_entity.n).toBeGreaterThan(0);
        expect(
          evaluation.hardNegatives.plausible_unsupported_premise.count +
            evaluation.hardNegatives.near_homonym_entity.count,
        ).toBe(evaluation.hardNegativeFalseAnswer.count);
        expect(evaluation.answerableAnswered.n).toBe(evaluation.counts.answerable);
        expect(evaluation.falseAbstention.n).toBe(evaluation.counts.answerable);
        expect(evaluation.answerableAnswered.count + evaluation.falseAbstention.count).toBe(
          evaluation.counts.answerable,
        );
        expectValidRate(evaluation.directRecall, `${point.id}.directRecall`);
        expectValidRate(evaluation.contestedSurfaced, `${point.id}.contestedSurfaced`);
        expectValidRate(evaluation.temporalAccuracy, `${point.id}.temporalAccuracy`);
        expectValidRate(evaluation.hardNegativeFalseAnswer, `${point.id}.hardNegativeFalseAnswer`);
      }
    }
  });

  test("rateWithCi keeps exact Wilson intervals and handles empty denominators", () => {
    const half = rateWithCi(5, 10);
    expect(half.count).toBe(5);
    expect(half.n).toBe(10);
    expect(half.rate).toBe(0.5);
    expect(half.ci95[0]).toBeCloseTo(0.2366, 3);
    expect(half.ci95[1]).toBeCloseTo(0.7634, 3);
    expect(rateWithCi(0, 0)).toEqual({ count: 0, n: 0, rate: 0, ci95: [0, 1] });
    expect(rateWithCi(9, 0)).toEqual({ count: 0, n: 0, rate: 0, ci95: [0, 1] });
    expect(rateWithCi(11, 10).count).toBe(10);
    expect(rateWithCi(-1, 10).count).toBe(0);
  });
});

describe("determinism", () => {
  test("repeated audits are byte-for-byte deterministic at fixed generatedAt", async () => {
    const second = await auditAbstentionSplits({
      generatedAt: audit.generatedAt,
    });
    expect(second).toEqual(audit);
  }, 120_000);
});
