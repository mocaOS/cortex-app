export const P81_HARM_ESTIMATION_SCHEMA = 'cortex/p81-harm-estimation@1' as const;

export interface ClusteredOutcomeUnit {
  clusterId: string;
  domain: string;
  role: string;
  pairedLift: number;
  adverseAction: boolean;
  excessiveCost: boolean;
  overCorrection: boolean;
}

export interface BenefitHarmReport {
  schema: typeof P81_HARM_ESTIMATION_SCHEMA;
  clusterCount: number;
  meanBenefitLift: number;
  benefitCi95: [number, number];
  harmCount: number;
  harmRate: number;
  harmCi95: [number, number];
  harmGateFailed: boolean;
  safeToRecommend: boolean;
  reasons: string[];
}

interface ClusterSummary {
  clusterId: string;
  benefit: number;
  harm: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  const weight = position - lower;
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
}

/**
 * Estimate benefit and harm separately with cluster-level bootstrap bounds.
 *
 * One cluster is one independent resampling unit. A cluster is harmful when
 * any of its units records an adverse action, excessive cost or
 * over-correction, and a cluster's benefit is the mean paired lift of its
 * units. The bootstrap uses a deterministic mulberry32 stream so repeated
 * calls with the same seed produce identical bounds.
 */
export function estimateClusteredBenefitAndHarm(
  units: readonly ClusteredOutcomeUnit[],
  options?: { seed?: number; resamples?: number; maxHarmRate?: number },
): BenefitHarmReport {
  const seed = options?.seed ?? 42;
  const rawResamples = options?.resamples ?? 2000;
  const resamples = Number.isFinite(rawResamples)
    ? Math.max(1, Math.floor(rawResamples))
    : 2000;
  const maxHarmRate = options?.maxHarmRate ?? 0.05;

  const clusterMap = new Map<
    string,
    { benefitSum: number; count: number; harm: boolean }
  >();
  let harmCount = 0;
  let liftSum = 0;

  for (const unit of units) {
    const isHarm = Boolean(
      unit.adverseAction || unit.excessiveCost || unit.overCorrection,
    );
    if (isHarm) harmCount += 1;
    liftSum += unit.pairedLift;

    const entry = clusterMap.get(unit.clusterId);
    if (entry) {
      entry.benefitSum += unit.pairedLift;
      entry.count += 1;
      entry.harm = entry.harm || isHarm;
    } else {
      clusterMap.set(unit.clusterId, {
        benefitSum: unit.pairedLift,
        count: 1,
        harm: isHarm,
      });
    }
  }

  const clusters: ClusterSummary[] = [...clusterMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([clusterId, entry]) => ({
      clusterId,
      benefit: entry.benefitSum / entry.count,
      harm: entry.harm ? 1 : 0,
    }));

  const clusterCount = clusters.length;
  const meanBenefitLift = units.length > 0 ? liftSum / units.length : 0;
  const harmRate = units.length > 0 ? harmCount / units.length : 0;

  let benefitCi95: [number, number] = [0, 0];
  let harmCi95: [number, number] = [0, 0];

  if (clusterCount > 0) {
    const rng = mulberry32(seed);
    const benefitSamples: number[] = [];
    const harmSamples: number[] = [];

    for (let r = 0; r < resamples; r += 1) {
      let benefitTotal = 0;
      let harmTotal = 0;
      for (let draw = 0; draw < clusterCount; draw += 1) {
        const index = Math.floor(rng() * clusterCount);
        const cluster = clusters[Math.min(index, clusterCount - 1)]!;
        benefitTotal += cluster.benefit;
        harmTotal += cluster.harm;
      }
      benefitSamples.push(benefitTotal / clusterCount);
      harmSamples.push(harmTotal / clusterCount);
    }

    benefitSamples.sort((a, b) => a - b);
    harmSamples.sort((a, b) => a - b);
    benefitCi95 = [
      percentile(benefitSamples, 0.025),
      percentile(benefitSamples, 0.975),
    ];
    harmCi95 = [
      percentile(harmSamples, 0.025),
      percentile(harmSamples, 0.975),
    ];
  }

  const harmGateFailed =
    harmCount >= 2 &&
    (harmRate > maxHarmRate ||
      (harmRate > 0 && harmCi95[1] > maxHarmRate));
  const safeToRecommend =
    clusterCount > 0 && benefitCi95[0] > 0 && !harmGateFailed;

  const reasons: string[] = [];
  if (clusterCount === 0) {
    reasons.push('no_clusters');
  }
  if (clusterCount > 0 && benefitCi95[0] <= 0) {
    reasons.push('benefit_lower_bound_not_positive');
  }
  if (harmGateFailed) {
    if (harmRate > maxHarmRate) {
      reasons.push('harm_rate_exceeds_max');
    } else {
      reasons.push('cluster_harm_upper_bound_exceeds_max');
    }
    if (meanBenefitLift > 0) {
      reasons.push('positive_mean_benefit_overridden_by_harm');
    }
  }
  if (safeToRecommend) {
    reasons.push('safe_to_recommend');
  }

  return {
    schema: P81_HARM_ESTIMATION_SCHEMA,
    clusterCount,
    meanBenefitLift,
    benefitCi95,
    harmCount,
    harmRate,
    harmCi95,
    harmGateFailed,
    safeToRecommend,
    reasons,
  };
}
