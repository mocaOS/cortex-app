/**
 * Cortex Credibility Statistics — zero-dependency uncertainty toolkit.
 *
 * TypeScript mirror of the statistical rules in doc 22 §1.2 implemented in
 * `evals/lib/stats.py`: exact Wilson 95% intervals, seeded bootstrap CIs,
 * cluster-aware resampling for correlated conversations, suite-weighted
 * composite intervals and paired continuous comparisons with exact sign tests.
 *
 * Every seeded resample consumes the same `mulberry32` stream as the Python
 * library, so intervals at a fixed seed agree across both toolkits.
 */

export const DEFAULT_SEED = 42;
export const DEFAULT_RESAMPLES = 2000;
export const LOW_SAMPLE_THRESHOLD = 30;
const Z95 = 1.959963984540054;

export interface BootstrapOptions {
  seed?: number;
  resamples?: number;
}

export interface BootstrapResult {
  n: number;
  mean: number;
  ci95: [number, number];
  seed: number;
  resamples: number;
  lowSampleWarning: boolean;
}

export interface ClusterBootstrapResult extends BootstrapResult {
  nClusters: number;
}

export interface CompositeSuiteInput {
  weight: number;
  scores: readonly number[];
}

export interface PerSuiteCompositeResult {
  weight: number;
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export interface CompositeBootstrapResult {
  composite: number;
  ci95: [number, number];
  perSuite: Record<string, PerSuiteCompositeResult>;
  n: number;
  lowSampleWarning: boolean;
  seed: number;
  resamples: number;
}

export type PairedVerdict = "improved" | "regressed" | "inconclusive";

export type ScoreMap = Readonly<Record<string, number>> | ReadonlyMap<string, number>;

export interface PairedContinuousResult {
  n: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  ci95Delta: [number, number];
  lowSampleWarning: boolean;
  verdict: PairedVerdict;
  seed: number;
  resamples: number;
}

/** Deterministic 32-bit PRNG (mulberry32) matching the Python toolkit. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function naiveSum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

/** Linear-interpolated quantile of an ascending-sorted sample. */
function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) throw new Error("cannot compute quantile of an empty sample");
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = q * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower] ?? 0;
  const weight = position - lower;
  const lowValue = sorted[lower] ?? 0;
  const highValue = sorted[upper] ?? 0;
  return lowValue * (1 - weight) + highValue * weight;
}

function coerceNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function validateBootstrapOptions(seed: number, resamples: number): void {
  if (!Number.isInteger(seed)) throw new Error("seed must be an integer");
  if (!Number.isInteger(resamples) || resamples < 1) {
    throw new Error("resamples must be an integer of at least 1");
  }
}

function validateAlpha(alpha: number): number {
  if (typeof alpha !== "number" || !Number.isFinite(alpha) || !(alpha > 0 && alpha < 1)) {
    throw new Error("alpha must be in (0, 1)");
  }
  return alpha;
}

/** True when a sample of size n is below the 30-observation warning floor. */
export function lowSampleWarning(n: number): boolean {
  return n < LOW_SAMPLE_THRESHOLD;
}

/** Exact 95% Wilson score interval for `passed` positives in `n` observations. */
export function wilsonCi95(passed: number, n: number): [number, number] {
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("Wilson interval requires n >= 1");
  }
  if (!Number.isInteger(passed) || passed < 0 || passed > n) {
    throw new Error(`Wilson interval requires 0 <= passed <= n, got passed=${passed}, n=${n}`);
  }
  const p = passed / n;
  const z = Z95;
  const denominator = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denominator;
  const half =
    (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
  return [
    round6(Math.max(0, center - half)),
    round6(Math.min(1, center + half)),
  ];
}

/** Exact two-sided binomial sign test p-value over discordant pairs. */
export function exactSignTestP(wins: number, losses: number): number {
  if (!Number.isInteger(wins) || wins < 0) throw new Error("wins must be a non-negative integer");
  if (!Number.isInteger(losses) || losses < 0) {
    throw new Error("losses must be a non-negative integer");
  }
  const n = wins + losses;
  if (n === 0) return 1;
  if (wins === losses) return 1;
  const k = Math.min(wins, losses);
  // Sum in log-space with loop-computed log-factorials so large-n cases stay
  // exact and cannot underflow (0.5^2000 would be 0 as a raw float).
  const logFactorials = new Array<number>(n + 1);
  logFactorials[0] = 0;
  for (let i = 1; i <= n; i += 1) {
    logFactorials[i] = (logFactorials[i - 1] ?? 0) + Math.log(i);
  }
  const logN = logFactorials[n] ?? 0;
  const logTerms: number[] = [];
  let maxLog = Number.NEGATIVE_INFINITY;
  for (let i = 0; i <= k; i += 1) {
    const logTerm =
      logN - (logFactorials[i] ?? 0) - (logFactorials[n - i] ?? 0) - n * Math.LN2;
    logTerms.push(logTerm);
    if (logTerm > maxLog) maxLog = logTerm;
  }
  let scaledSum = 0;
  for (const logTerm of logTerms) scaledSum += Math.exp(logTerm - maxLog);
  const logTail = maxLog + Math.log(scaledSum);
  const p = 2 * Math.exp(logTail);
  if (!Number.isFinite(p)) return 1;
  if (p <= 0) return Number.MIN_VALUE;
  return Number(Math.min(1, p).toPrecision(12));
}

/** Seeded percentile bootstrap 95% CI for the mean of continuous values. */
export function meanBootstrapCi95(
  values: readonly number[],
  options: BootstrapOptions = {},
): BootstrapResult {
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  validateBootstrapOptions(seed, resamples);
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("mean bootstrap needs at least one numeric value");
  }
  const nums = values.map((value, index) => coerceNumber(value, `values[${index}]`));
  const n = nums.length;
  const mean = naiveSum(nums) / n;
  const rng = mulberry32(seed);
  const samples = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let total = 0;
    for (let i = 0; i < n; i += 1) {
      const index = Math.min(n - 1, Math.floor(rng() * n));
      total += nums[index] ?? 0;
    }
    samples[r] = total / n;
  }
  samples.sort((left, right) => left - right);
  const low = quantileSorted(samples, 0.025);
  const high = quantileSorted(samples, 0.975);
  return {
    n,
    mean: round6(mean),
    ci95: [round6(low), round6(high)],
    seed,
    resamples,
    lowSampleWarning: lowSampleWarning(n),
  };
}

function normalizeClusterRows(rows: readonly unknown[]): {
  clusters: Map<string, number[]>;
  n: number;
} {
  if (!Array.isArray(rows)) {
    throw new Error("cluster items must be a list of (cluster, value) pairs or {cluster, value} objects");
  }
  const clusters = new Map<string, number[]>();
  let n = 0;
  rows.forEach((row, index) => {
    let cluster: unknown;
    let rawValue: unknown;
    if (Array.isArray(row)) {
      if (row.length !== 2) {
        throw new Error(
          `cluster item ${index} must be a (cluster, value) pair or {'cluster', 'value'} object`,
        );
      }
      cluster = row[0];
      rawValue = row[1];
    } else if (
      row !== null &&
      typeof row === "object" &&
      "cluster" in row &&
      "value" in row
    ) {
      const record = row as { cluster: unknown; value: unknown };
      cluster = record.cluster;
      rawValue = record.value;
    } else {
      throw new Error(
        `cluster item ${index} must be a (cluster, value) pair or {'cluster', 'value'} object`,
      );
    }
    if (cluster === null || cluster === undefined) {
      throw new Error(`cluster item ${index} needs a non-null 'cluster'`);
    }
    const key = String(cluster);
    const value = coerceNumber(rawValue, `cluster item ${index} value`);
    const existing = clusters.get(key);
    if (existing) existing.push(value);
    else clusters.set(key, [value]);
    n += 1;
  });
  if (n === 0) throw new Error("cluster bootstrap needs at least one item");
  return { clusters, n };
}

/**
 * Cluster-aware bootstrap 95% CI for correlated per-item scores. Whole
 * clusters (e.g. LoCoMo conversations) are resampled with replacement.
 */
export function clusterBootstrapCi95(
  rows: readonly unknown[],
  options: BootstrapOptions & { alpha?: number } = {},
): ClusterBootstrapResult {
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  validateBootstrapOptions(seed, resamples);
  const alpha = validateAlpha(options.alpha ?? 0.05);
  const { clusters, n } = normalizeClusterRows(rows);
  const names = [...clusters.keys()].sort();
  const groups = names.map((name) => clusters.get(name) ?? []);
  const nClusters = groups.length;
  let total = 0;
  for (const group of groups) {
    for (const value of group) total += value;
  }
  const mean = total / n;

  const rng = mulberry32(seed);
  const samples = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let drawTotal = 0;
    let drawCount = 0;
    for (let c = 0; c < nClusters; c += 1) {
      const index = Math.min(nClusters - 1, Math.floor(rng() * nClusters));
      const group = groups[index] ?? [];
      for (const value of group) {
        drawTotal += value;
        drawCount += 1;
      }
    }
    samples[r] = drawTotal / drawCount;
  }
  samples.sort((left, right) => left - right);
  const low = quantileSorted(samples, alpha / 2);
  const high = quantileSorted(samples, 1 - alpha / 2);
  return {
    n,
    nClusters,
    mean: round6(mean),
    ci95: [round6(low), round6(high)],
    seed,
    resamples,
    lowSampleWarning: lowSampleWarning(n),
  };
}

interface ParsedSuite {
  name: string;
  weight: number;
  scores: number[];
  samples: number[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Suite-weighted composite bootstrap 95% CI. Each suite is resampled
 * independently and recombined with the registered suite weights.
 */
export function compositeBootstrapCi95(
  suites: Readonly<Record<string, CompositeSuiteInput>>,
  options: BootstrapOptions & { alpha?: number } = {},
): CompositeBootstrapResult {
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  validateBootstrapOptions(seed, resamples);
  const alpha = validateAlpha(options.alpha ?? 0.05);

  let input: unknown = suites;
  if (isPlainObject(input) && "suites" in input && isPlainObject(input.suites)) {
    input = input.suites;
  }
  if (!isPlainObject(input)) {
    throw new Error("composite bootstrap needs a non-empty mapping of suite -> {weight, scores}");
  }
  const names = Object.keys(input).sort();
  if (names.length === 0) {
    throw new Error("composite bootstrap needs a non-empty mapping of suite -> {weight, scores}");
  }

  const parsed: ParsedSuite[] = [];
  let totalWeight = 0;
  let totalN = 0;
  for (const name of names) {
    const entry = input[name];
    if (!isPlainObject(entry) || !("weight" in entry) || !("scores" in entry)) {
      throw new Error(`suite ${JSON.stringify(name)} must be {weight, scores}`);
    }
    const weight = coerceNumber(entry.weight, `suite ${name} weight`);
    if (weight < 0) throw new Error(`suite ${name} weight must be >= 0`);
    if (!Array.isArray(entry.scores) || entry.scores.length === 0) {
      throw new Error(`suite ${JSON.stringify(name)} needs a non-empty scores list`);
    }
    const scores = entry.scores.map((value, index) =>
      coerceNumber(value, `suite ${name} score[${index}]`),
    );
    totalWeight += weight;
    totalN += scores.length;
    parsed.push({ name, weight, scores, samples: [] });
  }
  if (totalWeight <= 0) {
    throw new Error("composite suite weights must sum to a value above 0");
  }

  const suiteMeans = new Map<string, number>();
  let compositeWeighted = 0;
  for (const suite of parsed) {
    const point = naiveSum(suite.scores) / suite.scores.length;
    suiteMeans.set(suite.name, point);
    compositeWeighted += suite.weight * point;
  }
  const composite = compositeWeighted / totalWeight;

  const rng = mulberry32(seed);
  const compositeSamples = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let weightedTotal = 0;
    for (const suite of parsed) {
      const k = suite.scores.length;
      let drawTotal = 0;
      for (let i = 0; i < k; i += 1) {
        const index = Math.min(k - 1, Math.floor(rng() * k));
        drawTotal += suite.scores[index] ?? 0;
      }
      const drawMean = drawTotal / k;
      suite.samples.push(drawMean);
      weightedTotal += suite.weight * drawMean;
    }
    compositeSamples[r] = weightedTotal / totalWeight;
  }

  const perSuite: Record<string, PerSuiteCompositeResult> = {};
  let anyLow = false;
  for (const suite of parsed) {
    const k = suite.scores.length;
    suite.samples.sort((left, right) => left - right);
    const low = quantileSorted(suite.samples, alpha / 2);
    const high = quantileSorted(suite.samples, 1 - alpha / 2);
    const lowFlag = lowSampleWarning(k);
    if (lowFlag) anyLow = true;
    perSuite[suite.name] = {
      weight: round6(suite.weight),
      n: k,
      mean: round6(suiteMeans.get(suite.name) ?? 0),
      ci95: [round6(low), round6(high)],
      lowSampleWarning: lowFlag,
    };
  }

  compositeSamples.sort((left, right) => left - right);
  const compositeLow = quantileSorted(compositeSamples, alpha / 2);
  const compositeHigh = quantileSorted(compositeSamples, 1 - alpha / 2);
  return {
    composite: round6(composite),
    ci95: [round6(compositeLow), round6(compositeHigh)],
    perSuite,
    n: totalN,
    lowSampleWarning: totalN < LOW_SAMPLE_THRESHOLD || anyLow,
    seed,
    resamples,
  };
}

function scoreEntries(map: ScoreMap, side: string): Map<string, number> {
  const result = new Map<string, number>();
  if (map instanceof Map) {
    for (const [rawKey, rawValue] of map) {
      result.set(String(rawKey), coerceNumber(rawValue, `${side}[${String(rawKey)}]`));
    }
    return result;
  }
  if (!isPlainObject(map)) {
    throw new Error(`${side} must be a mapping of key -> numeric score`);
  }
  for (const [key, rawValue] of Object.entries(map)) {
    result.set(key, coerceNumber(rawValue, `${side}[${key}]`));
  }
  return result;
}

function validateTieEps(tieEps: number): number {
  if (typeof tieEps !== "number" || !Number.isFinite(tieEps) || tieEps < 0) {
    throw new Error("tieEps must be a finite non-negative number");
  }
  return tieEps;
}

/**
 * Paired comparison of continuous per-query scores over exactly matching key
 * sets. Mismatched keys throw loudly. Returns exact wins/losses/ties, an exact
 * two-sided sign test over discordant pairs, a seeded paired bootstrap 95% CI
 * for the mean delta and an honest verdict (an inconclusive CI never claims
 * equivalence).
 */
export function pairedContinuousCompare(
  before: ScoreMap,
  after: ScoreMap,
  options: BootstrapOptions & { tieEps?: number } = {},
): PairedContinuousResult {
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  validateBootstrapOptions(seed, resamples);
  const tieEps = validateTieEps(options.tieEps ?? 1e-6);

  const beforeMap = scoreEntries(before, "before");
  const afterMap = scoreEntries(after, "after");
  const onlyBefore = [...beforeMap.keys()].filter((key) => !afterMap.has(key)).sort();
  const onlyAfter = [...afterMap.keys()].filter((key) => !beforeMap.has(key)).sort();
  if (onlyBefore.length > 0 || onlyAfter.length > 0) {
    const named = [
      ...onlyBefore.map((key) => `${key} (before)`),
      ...onlyAfter.map((key) => `${key} (after)`),
    ];
    let summary = named.slice(0, 5).join(", ");
    if (named.length > 5) summary += `, ... (+${named.length - 5} more)`;
    throw new Error(`mismatched query sets between before and after: ${summary}`);
  }

  const keys = [...beforeMap.keys()].sort();
  const n = keys.length;
  let beforeTotal = 0;
  let afterTotal = 0;
  let deltaTotal = 0;
  let wins = 0;
  let losses = 0;
  let ties = 0;
  const deltas = new Array<number>(n);
  keys.forEach((key, index) => {
    const beforeValue = beforeMap.get(key) ?? 0;
    const afterValue = afterMap.get(key) ?? 0;
    const delta = afterValue - beforeValue;
    beforeTotal += beforeValue;
    afterTotal += afterValue;
    deltaTotal += delta;
    deltas[index] = delta;
    if (delta > tieEps) wins += 1;
    else if (delta < -tieEps) losses += 1;
    else ties += 1;
  });

  const beforeMean = n > 0 ? beforeTotal / n : 0;
  const afterMean = n > 0 ? afterTotal / n : 0;
  const meanDelta = n > 0 ? deltaTotal / n : 0;
  const signTestP = exactSignTestP(wins, losses);

  let low = 0;
  let high = 0;
  if (n > 0) {
    const rng = mulberry32(seed);
    const samples = new Array<number>(resamples);
    for (let r = 0; r < resamples; r += 1) {
      let total = 0;
      for (let i = 0; i < n; i += 1) {
        const index = Math.min(n - 1, Math.floor(rng() * n));
        total += deltas[index] ?? 0;
      }
      samples[r] = total / n;
    }
    samples.sort((left, right) => left - right);
    low = quantileSorted(samples, 0.025);
    high = quantileSorted(samples, 0.975);
  }

  let verdict: PairedVerdict = "inconclusive";
  if (low > 0) verdict = "improved";
  else if (high < 0) verdict = "regressed";

  return {
    n,
    beforeMean: round6(beforeMean),
    afterMean: round6(afterMean),
    meanDelta: round6(meanDelta),
    wins,
    losses,
    ties,
    signTestP: round6(signTestP),
    ci95Delta: [round6(low), round6(high)],
    lowSampleWarning: lowSampleWarning(n),
    verdict,
    seed,
    resamples,
  };
}
