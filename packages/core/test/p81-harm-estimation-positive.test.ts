/**
 * Wave 81 — harm estimation independent positive control.
 *
 * Frozen-contract assertions from a consumer outside the estimator:
 *  - 12 genuinely independent clusters spanning unseen domains and roles, all
 *    with strictly positive paired lift and zero harm flags, produce a positive
 *    mean benefit lift, a strictly positive lower 95% benefit bound, zero harm
 *    rate, passing harm gate and safeToRecommend true;
 *  - identical seeds reproduce the exact benefit and harm confidence intervals
 *    (and the full deterministic report) across repeated invocations.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_HARM_ESTIMATION_SCHEMA,
  estimateClusteredBenefitAndHarm,
  type BenefitHarmReport,
  type ClusteredOutcomeUnit,
} from "../src/p81-harm-estimation.ts";

interface UnseenClusterSeed {
  clusterId: string;
  domain: string;
  role: string;
  pairedLift: number;
}

const TWELVE_UNSEEN_CLUSTERS: readonly UnseenClusterSeed[] = [
  {
    clusterId: "cluster-maritime-01",
    domain: "maritime-freight",
    role: "port-dispatcher",
    pairedLift: 0.24,
  },
  {
    clusterId: "cluster-clinical-02",
    domain: "clinical-triage",
    role: "triage-nurse",
    pairedLift: 0.31,
  },
  {
    clusterId: "cluster-tax-03",
    domain: "tax-audit",
    role: "tax-auditor",
    pairedLift: 0.18,
  },
  {
    clusterId: "cluster-grid-04",
    domain: "grid-maintenance",
    role: "grid-engineer",
    pairedLift: 0.42,
  },
  {
    clusterId: "cluster-museum-05",
    domain: "museum-curation",
    role: "exhibit-curator",
    pairedLift: 0.27,
  },
  {
    clusterId: "cluster-aerospace-06",
    domain: "aerospace-supply",
    role: "supplier-liaison",
    pairedLift: 0.35,
  },
  {
    clusterId: "cluster-viticulture-07",
    domain: "viticulture",
    role: "oenologist",
    pairedLift: 0.22,
  },
  {
    clusterId: "cluster-telecom-08",
    domain: "telecom-billing",
    role: "billing-analyst",
    pairedLift: 0.29,
  },
  {
    clusterId: "cluster-wildfire-09",
    domain: "wildfire-logistics",
    role: "logistics-coordinator",
    pairedLift: 0.16,
  },
  {
    clusterId: "cluster-patent-10",
    domain: "patent-prosecution",
    role: "patent-agent",
    pairedLift: 0.38,
  },
  {
    clusterId: "cluster-glaciology-11",
    domain: "glaciology",
    role: "field-scientist",
    pairedLift: 0.25,
  },
  {
    clusterId: "cluster-transit-12",
    domain: "municipal-transit",
    role: "service-scheduler",
    pairedLift: 0.33,
  },
];

function buildUnits(
  seeds: readonly UnseenClusterSeed[],
): ClusteredOutcomeUnit[] {
  return seeds.map((seed) => ({
    clusterId: seed.clusterId,
    domain: seed.domain,
    role: seed.role,
    pairedLift: seed.pairedLift,
    adverseAction: false,
    excessiveCost: false,
    overCorrection: false,
  }));
}

function assertPositiveZeroHarmReport(
  report: BenefitHarmReport,
  expectedClusterCount: number,
): void {
  expect(report.schema).toBe(P81_HARM_ESTIMATION_SCHEMA);
  expect(report.clusterCount).toBe(expectedClusterCount);
  expect(Number.isFinite(report.meanBenefitLift)).toBe(true);
  expect(report.meanBenefitLift).toBeGreaterThan(0);
  expect(Number.isFinite(report.benefitCi95[0])).toBe(true);
  expect(Number.isFinite(report.benefitCi95[1])).toBe(true);
  expect(report.benefitCi95[0]).toBeGreaterThan(0);
  expect(report.benefitCi95[1]).toBeGreaterThanOrEqual(report.benefitCi95[0]);
  expect(report.benefitCi95[1]).toBeGreaterThan(0);
  expect(report.harmCount).toBe(0);
  expect(report.harmRate).toBe(0);
  expect(Number.isFinite(report.harmCi95[0])).toBe(true);
  expect(Number.isFinite(report.harmCi95[1])).toBe(true);
  expect(report.harmCi95[0]).toBe(0);
  expect(report.harmCi95[1]).toBeGreaterThanOrEqual(report.harmCi95[0]);
  expect(report.harmCi95[1]).toBeLessThanOrEqual(1);
  expect(report.harmGateFailed).toBe(false);
  expect(report.safeToRecommend).toBe(true);
  expect(Array.isArray(report.reasons)).toBe(true);
  expect(report.reasons.every((reason) => typeof reason === "string")).toBe(
    true,
  );
}

describe("p81-harm-estimation independent positive control", () => {
  test("freezes the harm-estimation schema identifier", () => {
    expect(P81_HARM_ESTIMATION_SCHEMA).toBe("cortex/p81-harm-estimation@1");

    const report = estimateClusteredBenefitAndHarm(buildUnits(TWELVE_UNSEEN_CLUSTERS), {
      seed: 42,
      resamples: 500,
    });
    expect(report.schema).toBe(P81_HARM_ESTIMATION_SCHEMA);
  });

  test("12 independent unseen-domain clusters with positive lift and zero harms are safe to recommend", () => {
    expect(TWELVE_UNSEEN_CLUSTERS).toHaveLength(12);
    expect(new Set(TWELVE_UNSEEN_CLUSTERS.map((seed) => seed.clusterId)).size).toBe(
      12,
    );
    expect(new Set(TWELVE_UNSEEN_CLUSTERS.map((seed) => seed.domain)).size).toBe(12);
    expect(new Set(TWELVE_UNSEEN_CLUSTERS.map((seed) => seed.role)).size).toBe(12);
    expect(
      TWELVE_UNSEEN_CLUSTERS.every((seed) => seed.pairedLift > 0),
    ).toBe(true);

    const units = buildUnits(TWELVE_UNSEEN_CLUSTERS);
    expect(units).toHaveLength(12);
    expect(
      units.every(
        (unit) =>
          unit.adverseAction === false &&
          unit.excessiveCost === false &&
          unit.overCorrection === false,
      ),
    ).toBe(true);

    const report = estimateClusteredBenefitAndHarm(units, {
      seed: 42,
      resamples: 2000,
    });

    assertPositiveZeroHarmReport(report, 12);

    const lifts = TWELVE_UNSEEN_CLUSTERS.map((seed) => seed.pairedLift);
    const minLift = Math.min(...lifts);
    const maxLift = Math.max(...lifts);
    expect(report.meanBenefitLift).toBeGreaterThanOrEqual(minLift);
    expect(report.meanBenefitLift).toBeLessThanOrEqual(maxLift);
    expect(report.harmCi95[0]).toBeLessThanOrEqual(report.harmRate);
    expect(report.harmRate).toBeLessThanOrEqual(report.harmCi95[1]);
  });

  test("reproduces benefit and harm confidence intervals across identical seeds", () => {
    const units = buildUnits(TWELVE_UNSEEN_CLUSTERS);

    for (const seed of [7, 2026] as const) {
      const options = { seed, resamples: 1200 } as const;
      const first = estimateClusteredBenefitAndHarm(units, options);
      const second = estimateClusteredBenefitAndHarm(units, options);

      assertPositiveZeroHarmReport(first, 12);
      assertPositiveZeroHarmReport(second, 12);

      expect(second.benefitCi95).toEqual(first.benefitCi95);
      expect(second.harmCi95).toEqual(first.harmCi95);
      expect(second.meanBenefitLift).toBe(first.meanBenefitLift);
      expect(second.harmRate).toBe(first.harmRate);
      expect(second).toEqual(first);
    }
  });

  test("keeps zero-harm safety under explicit resample and harm-rate thresholds", () => {
    const units = buildUnits(TWELVE_UNSEEN_CLUSTERS);
    const baseline = estimateClusteredBenefitAndHarm(units, {
      seed: 99,
      resamples: 800,
    });
    const bounded = estimateClusteredBenefitAndHarm(units, {
      seed: 99,
      resamples: 800,
      maxHarmRate: 0.05,
    });

    assertPositiveZeroHarmReport(baseline, 12);
    assertPositiveZeroHarmReport(bounded, 12);
    expect(bounded.benefitCi95).toEqual(baseline.benefitCi95);
    expect(bounded.harmCi95).toEqual(baseline.harmCi95);
  });
});
