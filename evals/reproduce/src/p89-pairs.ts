/** Paired world-level statistics with stratified whole-cluster bootstrap CI. */

export interface PairedWorldRow {
  world: string;
  cluster: string;
  stratum: string;
  trial: number;
  base: boolean;
  candidate: boolean;
}

export interface PairedWorldResult {
  n: number;
  clusters: number;
  delta: number;
  lower: number;
  upper: number;
}

const TRIALS = 3;
const DRAWS = 10_000;

interface TrialOutcome {
  base: boolean;
  candidate: boolean;
}

interface WorldAccumulator {
  cluster: string;
  stratum: string;
  trials: Array<TrialOutcome | undefined>;
}

function fail(message: string): never {
  throw new Error(`pairedWorlds: ${message}`);
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileSorted(sorted: readonly number[], probability: number): number {
  if (sorted.length === 0) return Number.NaN;
  if (sorted.length === 1) return sorted[0] ?? Number.NaN;
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sorted[lower] ?? Number.NaN;
  const upperValue = sorted[upper] ?? lowerValue;
  return lower === upper
    ? lowerValue
    : lowerValue + (upperValue - lowerValue) * (position - lower);
}

export function pairedWorlds(
  rows: readonly PairedWorldRow[],
  seed = 42,
): PairedWorldResult {
  if (!Array.isArray(rows) || rows.length === 0) fail("rows must be a non-empty array");
  if (typeof seed !== "number" || !Number.isFinite(seed)) fail("seed must be finite");
  const worlds = new Map<string, WorldAccumulator>();

  rows.forEach((row: unknown, index) => {
    if (row === null || typeof row !== "object") fail(`row ${index} must be an object`);
    const { world, cluster, stratum, trial, base, candidate } = row as PairedWorldRow;
    if (!isNonEmptyString(world)) fail(`row ${index} has invalid world`);
    if (!isNonEmptyString(cluster)) fail(`row ${index} has invalid cluster`);
    if (!isNonEmptyString(stratum)) fail(`row ${index} has invalid stratum`);
    if (trial !== 1 && trial !== 2 && trial !== 3) {
      fail(`row ${index} for world "${world}" has invalid trial ${String(trial)}`);
    }
    if (typeof base !== "boolean") fail(`row ${index} for world "${world}" has non-boolean base`);
    if (typeof candidate !== "boolean") {
      fail(`row ${index} for world "${world}" has non-boolean candidate`);
    }
    let accumulator = worlds.get(world);
    if (accumulator === undefined) {
      accumulator = { cluster, stratum, trials: new Array(TRIALS).fill(undefined) };
      worlds.set(world, accumulator);
    } else {
      if (accumulator.cluster !== cluster) fail(`world "${world}" has mismatched clusters`);
      if (accumulator.stratum !== stratum) fail(`world "${world}" has mismatched strata`);
    }
    if (accumulator.trials[trial - 1] !== undefined) {
      fail(`world "${world}" has duplicate trial ${trial}`);
    }
    accumulator.trials[trial - 1] = { base, candidate };
  });

  const clusterStratum = new Map<string, string>();
  const strata = new Map<string, Map<string, number[]>>();
  let deltaSum = 0;
  const worldNames = [...worlds.keys()].sort();
  for (const world of worldNames) {
    const accumulator = worlds.get(world);
    if (accumulator === undefined) fail(`missing world "${world}"`);
    const [first, second, third] = accumulator.trials;
    if (first === undefined || second === undefined || third === undefined) {
      fail(`world "${world}" must contain exactly trials 1,2,3`);
    }
    const previousStratum = clusterStratum.get(accumulator.cluster);
    if (previousStratum !== undefined && previousStratum !== accumulator.stratum) {
      fail(`cluster "${accumulator.cluster}" spans multiple strata`);
    }
    clusterStratum.set(accumulator.cluster, accumulator.stratum);
    const baseSuccess = first.base && second.base && third.base ? 1 : 0;
    const candidateSuccess =
      first.candidate && second.candidate && third.candidate ? 1 : 0;
    const delta = candidateSuccess - baseSuccess;
    deltaSum += delta;
    let clusterMap = strata.get(accumulator.stratum);
    if (clusterMap === undefined) {
      clusterMap = new Map();
      strata.set(accumulator.stratum, clusterMap);
    }
    let deltas = clusterMap.get(accumulator.cluster);
    if (deltas === undefined) {
      deltas = [];
      clusterMap.set(accumulator.cluster, deltas);
    }
    deltas.push(delta);
  }

  const n = worldNames.length;
  const delta = deltaSum / n;
  const stratumKeys = [...strata.keys()].sort();
  const clusterKeysByStratum = new Map(
    stratumKeys.map((stratum) => [
      stratum,
      [...(strata.get(stratum)?.keys() ?? [])].sort(),
    ]),
  );
  const rng = createMulberry32(Math.trunc(seed) >>> 0);
  const bootstrapMeans = new Array<number>(DRAWS);
  for (let draw = 0; draw < DRAWS; draw += 1) {
    let sum = 0;
    let count = 0;
    for (const stratum of stratumKeys) {
      const clusterMap = strata.get(stratum);
      const clusterKeys = clusterKeysByStratum.get(stratum);
      if (clusterMap === undefined || clusterKeys === undefined || clusterKeys.length === 0) {
        continue;
      }
      for (let c = 0; c < clusterKeys.length; c += 1) {
        const sampledCluster = clusterKeys[Math.floor(rng() * clusterKeys.length)];
        if (sampledCluster === undefined) continue;
        const deltas = clusterMap.get(sampledCluster);
        if (deltas === undefined) continue;
        for (const value of deltas) {
          sum += value;
          count += 1;
        }
      }
    }
    if (count === 0) fail("bootstrap draw selected no worlds");
    bootstrapMeans[draw] = sum / count;
  }
  bootstrapMeans.sort((left, right) => left - right);
  return {
    n,
    clusters: clusterStratum.size,
    delta,
    lower: quantileSorted(bootstrapMeans, 0.025),
    upper: quantileSorted(bootstrapMeans, 0.975),
  };
}
