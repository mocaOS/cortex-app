import { describe, expect, test } from 'bun:test';

import {
  P81_HARM_ESTIMATION_SCHEMA,
  estimateClusteredBenefitAndHarm,
  type ClusteredOutcomeUnit,
} from '../src/p81-harm-estimation.ts';

function unit(
  clusterId: string,
  pairedLift: number,
  flags: Partial<Pick<ClusteredOutcomeUnit, 'adverseAction' | 'excessiveCost' | 'overCorrection'>> = {},
): ClusteredOutcomeUnit {
  return {
    clusterId,
    domain: 'ops',
    role: 'analyst',
    pairedLift,
    adverseAction: flags.adverseAction ?? false,
    excessiveCost: flags.excessiveCost ?? false,
    overCorrection: flags.overCorrection ?? false,
  };
}

describe('estimateClusteredBenefitAndHarm', () => {
  test('groups units into independent clusters and reports a safe positive benefit', () => {
    const units: ClusteredOutcomeUnit[] = [];
    for (let i = 0; i < 6; i += 1) {
      units.push(unit(`cluster-${i}`, 0.4 + i * 0.05));
    }

    const report = estimateClusteredBenefitAndHarm(units);

    expect(report.schema).toBe(P81_HARM_ESTIMATION_SCHEMA);
    expect(report.clusterCount).toBe(6);
    expect(report.meanBenefitLift).toBeCloseTo(0.525, 10);
    expect(report.benefitCi95[0]).toBeGreaterThan(0);
    expect(report.benefitCi95[1]).toBeGreaterThanOrEqual(report.benefitCi95[0]);
    expect(report.harmCount).toBe(0);
    expect(report.harmRate).toBe(0);
    expect(report.harmCi95).toEqual([0, 0]);
    expect(report.harmGateFailed).toBe(false);
    expect(report.safeToRecommend).toBe(true);
    expect(report.reasons).toContain('safe_to_recommend');
  });

  test('uses the mean paired lift within each cluster and counts one cluster per id', () => {
    const units = [
      unit('same', 0.2),
      unit('same', 0.8),
      unit('other', 0.6),
    ];

    const report = estimateClusteredBenefitAndHarm(units, { resamples: 200 });

    expect(report.clusterCount).toBe(2);
    expect(report.meanBenefitLift).toBeCloseTo((0.2 + 0.8 + 0.6) / 3, 10);
    expect(report.benefitCi95[0]).toBeGreaterThan(0);
    expect(report.harmCi95).toEqual([0, 0]);
  });

  test('is deterministic for a seed and changes bounds across seeds', () => {
    const units: ClusteredOutcomeUnit[] = [];
    for (let i = 0; i < 12; i += 1) {
      units.push(
        unit(`c-${i}`, i % 3 === 0 ? -0.1 : 0.5, i === 4 ? { excessiveCost: true } : {}),
      );
    }

    const first = estimateClusteredBenefitAndHarm(units, { seed: 7, resamples: 300 });
    const second = estimateClusteredBenefitAndHarm(units, { seed: 7, resamples: 300 });
    const otherSeed = estimateClusteredBenefitAndHarm(units, {
      seed: 99,
      resamples: 300,
    });

    expect(first).toEqual(second);
    expect(first.benefitCi95).not.toEqual(otherSeed.benefitCi95);
  });

  test('rejects aggregate gains when repeated harmful actions occur', () => {
    const units: ClusteredOutcomeUnit[] = [];
    for (let i = 0; i < 8; i += 1) {
      units.push(
        unit(`c-${i}`, 2.0, i < 3 ? { adverseAction: true } : {}),
      );
    }

    const report = estimateClusteredBenefitAndHarm(units, {
      seed: 42,
      resamples: 500,
      maxHarmRate: 0.05,
    });

    expect(report.meanBenefitLift).toBeCloseTo(2.0, 10);
    expect(report.harmCount).toBe(3);
    expect(report.harmRate).toBeCloseTo(3 / 8, 10);
    expect(report.harmGateFailed).toBe(true);
    expect(report.safeToRecommend).toBe(false);
    expect(report.reasons).toContain('positive_mean_benefit_overridden_by_harm');
  });

  test('counts every harmful flag and clusters harm when any unit is harmful', () => {
    const units = [
      unit('a', 0.5, { overCorrection: true }),
      unit('a', 0.5),
      unit('b', 0.5, { excessiveCost: true }),
      unit('b', 0.5),
    ];

    const report = estimateClusteredBenefitAndHarm(units, {
      resamples: 400,
      maxHarmRate: 1.0,
    });

    expect(report.clusterCount).toBe(2);
    expect(report.harmCount).toBe(2);
    expect(report.harmRate).toBe(0.5);
    expect(report.harmGateFailed).toBe(false);
    expect(report.harmCi95[1]).toBe(1);
    expect(report.safeToRecommend).toBe(true);
  });

  test('fails the harm gate when the clustered upper harm bound exceeds the limit', () => {
    const units: ClusteredOutcomeUnit[] = [];
    for (let i = 0; i < 10; i += 1) {
      units.push(unit(`c-${i}`, 1.0, i < 2 ? { adverseAction: true } : {}));
    }

    const report = estimateClusteredBenefitAndHarm(units, {
      seed: 42,
      resamples: 1000,
      maxHarmRate: 0.21,
    });

    expect(report.harmCount).toBe(2);
    expect(report.harmRate).toBeCloseTo(0.2, 10);
    expect(report.harmCi95[1]).toBeGreaterThan(0.21);
    expect(report.harmGateFailed).toBe(true);
    expect(report.safeToRecommend).toBe(false);
  });

  test('handles empty input and zero/non-positive benefit without recommending', () => {
    const empty = estimateClusteredBenefitAndHarm([]);
    expect(empty.clusterCount).toBe(0);
    expect(empty.meanBenefitLift).toBe(0);
    expect(empty.harmRate).toBe(0);
    expect(empty.benefitCi95).toEqual([0, 0]);
    expect(empty.harmCi95).toEqual([0, 0]);
    expect(empty.harmGateFailed).toBe(false);
    expect(empty.safeToRecommend).toBe(false);
    expect(empty.reasons).toContain('no_clusters');

    const nonPositive = estimateClusteredBenefitAndHarm([
      unit('a', -0.5),
      unit('b', -0.2),
    ]);
    expect(nonPositive.safeToRecommend).toBe(false);
    expect(nonPositive.reasons).toContain('benefit_lower_bound_not_positive');
  });
});
