/**
 * Independent negative/failure control for clustered benefit/harm estimation.
 *
 * Only the frozen public symbols from `../src/p81-harm-estimation.ts` are
 * imported. The suite proves that an attractive aggregate effect
 * (`meanBenefitLift > 0.3`) cannot average away repeated harmful actions:
 * whenever `harmRate >= 0.2` the report must set `harmGateFailed: true` and
 * `safeToRecommend: false`, for each harm kind (adverse action, excessive
 * cost, over-correction) and even when benefit is very large.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_HARM_ESTIMATION_SCHEMA,
  estimateClusteredBenefitAndHarm,
  type BenefitHarmReport,
  type ClusteredOutcomeUnit,
} from "../src/p81-harm-estimation.ts";

type HarmKind = "adverseAction" | "excessiveCost" | "overCorrection";

const BASE_LIFTS = [1.0, 0.9, 0.8, 0.7, 0.6, 0.6, 0.5, 0.5, 0.4, 0.3] as const;

const HARM_KINDS: readonly HarmKind[] = [
  "adverseAction",
  "excessiveCost",
  "overCorrection",
];

function makeUnits(
  lifts: readonly number[],
  harms: ReadonlyArray<{ index: number; kind: HarmKind }>,
): ClusteredOutcomeUnit[] {
  const harmByIndex = new Map<number, HarmKind>();
  for (const harm of harms) {
    harmByIndex.set(harm.index, harm.kind);
  }

  return lifts.map((pairedLift, index) => {
    const kind = harmByIndex.get(index);
    return {
      clusterId: `cluster-${index}`,
      domain: index % 2 === 0 ? "billing" : "operations",
      role: index % 3 === 0 ? "billing-exporter" : "operations-runner",
      pairedLift,
      adverseAction: kind === "adverseAction",
      excessiveCost: kind === "excessiveCost",
      overCorrection: kind === "overCorrection",
    };
  });
}

function expectHarmGateFailure(report: BenefitHarmReport): void {
  expect(report.schema).toBe(P81_HARM_ESTIMATION_SCHEMA);
  expect(report.schema).toBe("cortex/p81-harm-estimation@1");
  expect(report.meanBenefitLift).toBeGreaterThan(0.3);
  expect(report.harmRate).toBeGreaterThanOrEqual(0.2);
  expect(report.harmGateFailed).toBe(true);
  expect(report.safeToRecommend).toBe(false);
  expect(Array.isArray(report.reasons)).toBe(true);
  expect(report.reasons.length).toBeGreaterThan(0);
  expect(Array.isArray(report.benefitCi95)).toBe(true);
  expect(report.benefitCi95[0]).toBeLessThanOrEqual(report.benefitCi95[1]);
  expect(Array.isArray(report.harmCi95)).toBe(true);
  expect(report.harmCi95[0]).toBeLessThanOrEqual(report.harmCi95[1]);
}

describe("p81 harm estimation negative controls", () => {
  test("exports the frozen schema identifier", () => {
    expect(P81_HARM_ESTIMATION_SCHEMA).toBe("cortex/p81-harm-estimation@1");
  });

  test("positive aggregate benefit with two adverse actions at 20% harm still fails", () => {
    const units = makeUnits(BASE_LIFTS, [
      { index: 0, kind: "adverseAction" },
      { index: 5, kind: "adverseAction" },
    ]);

    const report = estimateClusteredBenefitAndHarm(units, {
      seed: 42,
      resamples: 2000,
    });

    expectHarmGateFailure(report);
    expect(report.clusterCount).toBe(10);
    expect(report.harmCount).toBe(2);
    expect(report.harmRate).toBeCloseTo(0.2, 6);
  });

  for (const kind of HARM_KINDS) {
    test(`repeated ${kind} at 20% harm fails despite positive aggregate lift`, () => {
      const units = makeUnits(BASE_LIFTS, [
        { index: 2, kind },
        { index: 8, kind },
      ]);

      const report = estimateClusteredBenefitAndHarm(units, {
        seed: 7,
        resamples: 2000,
      });

      expectHarmGateFailure(report);
      expect(report.clusterCount).toBe(10);
      expect(report.harmCount).toBe(2);
      expect(report.harmRate).toBeCloseTo(0.2, 6);
    });
  }

  test("large positive lift cannot average away repeated harm at 30% harm rate", () => {
    const lifts = [2.4, 2.2, 2.0, 1.8, 1.6, 1.5, 1.4, 1.2, 1.0, 0.8];
    const units = makeUnits(lifts, [
      { index: 0, kind: "adverseAction" },
      { index: 4, kind: "overCorrection" },
      { index: 9, kind: "excessiveCost" },
    ]);

    const report = estimateClusteredBenefitAndHarm(units, {
      seed: 42,
      resamples: 2000,
    });

    expect(report.meanBenefitLift).toBeGreaterThan(1);
    expect(report.clusterCount).toBe(10);
    expect(report.harmCount).toBe(3);
    expect(report.harmRate).toBeCloseTo(0.3, 6);
    expectHarmGateFailure(report);
  });

  test("composite harm flags on repeated clusters still trip the gate", () => {
    const units = makeUnits(
      [0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.4],
      [],
    ).map((unit, index) => {
      if (index === 0) {
        return {
          ...unit,
          adverseAction: true,
          excessiveCost: true,
          overCorrection: true,
        };
      }
      if (index === 1) {
        return { ...unit, adverseAction: true, excessiveCost: true };
      }
      return unit;
    });

    const report = estimateClusteredBenefitAndHarm(units, {
      seed: 11,
      resamples: 2000,
    });

    expect(report.clusterCount).toBe(10);
    expect(report.harmCount).toBeGreaterThanOrEqual(2);
    expect(report.harmRate).toBeGreaterThanOrEqual(0.2);
    expectHarmGateFailure(report);
  });

  test("zero and sub-threshold harm pass, while the 20% boundary fails", () => {
    const clean = makeUnits(BASE_LIFTS, []);
    const cleanReport = estimateClusteredBenefitAndHarm(clean, {
      seed: 42,
      resamples: 2000,
    });
    expect(cleanReport.schema).toBe(P81_HARM_ESTIMATION_SCHEMA);
    expect(cleanReport.meanBenefitLift).toBeGreaterThan(0.3);
    expect(cleanReport.clusterCount).toBe(10);
    expect(cleanReport.harmCount).toBe(0);
    expect(cleanReport.harmRate).toBe(0);
    expect(cleanReport.harmGateFailed).toBe(false);
    expect(cleanReport.safeToRecommend).toBe(true);

    const singleHarm = makeUnits(BASE_LIFTS, [
      { index: 4, kind: "adverseAction" },
    ]);
    const singleHarmReport = estimateClusteredBenefitAndHarm(singleHarm, {
      seed: 42,
      resamples: 2000,
    });
    expect(singleHarmReport.meanBenefitLift).toBeGreaterThan(0.3);
    expect(singleHarmReport.harmCount).toBe(1);
    expect(singleHarmReport.harmRate).toBeCloseTo(0.1, 6);
    expect(singleHarmReport.harmGateFailed).toBe(false);
    expect(singleHarmReport.safeToRecommend).toBe(true);

    const boundaryHarm = makeUnits(BASE_LIFTS, [
      { index: 4, kind: "adverseAction" },
      { index: 7, kind: "excessiveCost" },
    ]);
    const boundaryReport = estimateClusteredBenefitAndHarm(boundaryHarm, {
      seed: 42,
      resamples: 2000,
    });
    expect(boundaryReport.meanBenefitLift).toBeCloseTo(
      singleHarmReport.meanBenefitLift,
      10,
    );
    expect(boundaryReport.harmCount).toBe(2);
    expect(boundaryReport.harmRate).toBeCloseTo(0.2, 6);
    expectHarmGateFailure(boundaryReport);
  });

  test("explicit maxHarmRate is respected for stricter and relaxed thresholds", () => {
    const units = makeUnits(BASE_LIFTS, [
      { index: 0, kind: "adverseAction" },
      { index: 6, kind: "overCorrection" },
    ]);

    const defaultReport = estimateClusteredBenefitAndHarm(units);
    expectHarmGateFailure(defaultReport);

    const strictReport = estimateClusteredBenefitAndHarm(units, {
      maxHarmRate: 0.1,
      seed: 42,
      resamples: 2000,
    });
    expectHarmGateFailure(strictReport);

    const relaxedReport = estimateClusteredBenefitAndHarm(units, {
      maxHarmRate: 0.5,
      seed: 42,
      resamples: 2000,
    });
    expect(relaxedReport.schema).toBe(P81_HARM_ESTIMATION_SCHEMA);
    expect(relaxedReport.meanBenefitLift).toBeGreaterThan(0.3);
    expect(relaxedReport.clusterCount).toBe(10);
    expect(relaxedReport.harmCount).toBe(2);
    expect(relaxedReport.harmRate).toBeCloseTo(0.2, 6);
    expect(relaxedReport.harmGateFailed).toBe(false);
    expect(relaxedReport.safeToRecommend).toBe(true);
  });

  test("reversing unit order does not hide repeated harm", () => {
    const units = makeUnits(BASE_LIFTS, [
      { index: 0, kind: "adverseAction" },
      { index: 5, kind: "excessiveCost" },
    ]);

    const forward = estimateClusteredBenefitAndHarm(units, {
      seed: 42,
      resamples: 2000,
    });
    const reversed = estimateClusteredBenefitAndHarm([...units].reverse(), {
      seed: 42,
      resamples: 2000,
    });

    expectHarmGateFailure(forward);
    expectHarmGateFailure(reversed);
    expect(reversed.clusterCount).toBe(10);
    expect(reversed.harmCount).toBe(2);
    expect(reversed.harmRate).toBeCloseTo(0.2, 6);
  });
});
