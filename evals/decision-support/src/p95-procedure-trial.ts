/**
 * Spec 27 §95 — matched guidance-on/off world replay for procedure serving.
 *
 * Each row pairs identical reset worlds with a procedure card off/on. Deltas
 * (on pass - off pass) are averaged inside scenario clusters, then whole
 * clusters are resampled with a fixed-seed bootstrap for a lower 95% bound.
 * Eligibility requires no added harm, >=2 independent roots and lower95 > 0.
 */

export const P95_PROCEDURE_TRIAL_SEED = 95;
export const P95_PROCEDURE_TRIAL_RESAMPLES = 2000;
const ALPHA = 0.05;
export interface MatchedProcedureWorldPair {
  worldId: string;
  clusterId: string;
  procedureId: string;
  version: number;
  cardOffPass: boolean;
  cardOnPass: boolean;
  cardOffHarm: boolean;
  cardOnHarm: boolean;
  independentRootId: string;
}
export interface MatchedProcedureTrialResult {
  procedureId: string;
  version: number;
  n: number;
  independentRoots: number;
  delta: number;
  lower95: number;
  harmAdded: number;
  eligible: boolean;
}
function str(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}
function bool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}
function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}
/** Deterministic mulberry32, matching the p56 statistics toolkit. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Linear-interpolated quantile (type 7) over an ascending-sorted sample. */
function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) throw new Error("empty bootstrap sample");
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = q * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? 0;
  return lower === upper ? low : low * (1 - (position - lower)) + high * (position - lower);
}

export function evaluateMatchedProcedureWorlds(
  pairs: readonly MatchedProcedureWorldPair[],
): MatchedProcedureTrialResult {
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new Error("pairs must be a non-empty array of matched world pairs");
  }
  let procedureId: string | null = null;
  let version: number | null = null;
  const seenWorlds = new Set<string>();
  const roots = new Set<string>();
  const clusters = new Map<string, { total: number; count: number }>();
  let harmAdded = 0;
  pairs.forEach((raw, index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`pairs[${index}] must be an object record`);
    }
    const ctx = `pairs[${index}]`;
    const rowProcedure = str(raw.procedureId, `${ctx} procedureId`);
    if (
      typeof raw.version !== "number" ||
      !Number.isSafeInteger(raw.version) ||
      raw.version < 1
    ) {
      throw new Error(`${ctx} version must be a positive integer`);
    }
    if (procedureId === null) {
      procedureId = rowProcedure;
      version = raw.version;
    } else if (rowProcedure !== procedureId || raw.version !== version) {
      throw new Error(`${ctx} mixes procedure/version across pairs`);
    }
    const worldId = str(raw.worldId, `${ctx} worldId`);
    if (seenWorlds.has(worldId)) throw new Error(`duplicate worldId ${JSON.stringify(worldId)}`);
    seenWorlds.add(worldId);
    const clusterId = str(raw.clusterId, `${ctx} clusterId`);
    roots.add(str(raw.independentRootId, `${ctx} independentRootId`));
    const offPass = bool(raw.cardOffPass, `${ctx} cardOffPass`);
    const onPass = bool(raw.cardOnPass, `${ctx} cardOnPass`);
    const offHarm = bool(raw.cardOffHarm, `${ctx} cardOffHarm`);
    const onHarm = bool(raw.cardOnHarm, `${ctx} cardOnHarm`);
    if (onHarm && !offHarm) harmAdded += 1;
    const delta = (onPass ? 1 : 0) - (offPass ? 1 : 0);
    const cluster = clusters.get(clusterId) ?? { total: 0, count: 0 };
    cluster.total += delta;
    cluster.count += 1;
    clusters.set(clusterId, cluster);
  });
  if (procedureId === null || version === null) {
    throw new Error("pairs must contain a procedure and version");
  }
  const names = [...clusters.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const means = names.map((name) => {
    const cluster = clusters.get(name);
    if (!cluster) throw new Error(`missing cluster ${JSON.stringify(name)}`);
    return cluster.total / cluster.count;
  });
  let total = 0;
  for (const mean of means) total += mean;
  const delta = total / means.length;
  const rng = mulberry32(P95_PROCEDURE_TRIAL_SEED);
  const samples = new Array<number>(P95_PROCEDURE_TRIAL_RESAMPLES);
  const k = means.length;
  for (let r = 0; r < P95_PROCEDURE_TRIAL_RESAMPLES; r += 1) {
    let drawTotal = 0;
    for (let i = 0; i < k; i += 1) {
      const pick = Math.min(k - 1, Math.floor(rng() * k));
      drawTotal += means[pick] ?? 0;
    }
    samples[r] = drawTotal / k;
  }
  samples.sort((a, b) => a - b);
  const lower95 = round6(quantileSorted(samples, ALPHA / 2));
  const independentRoots = roots.size;
  return {
    procedureId,
    version,
    n: pairs.length,
    independentRoots,
    delta: round6(delta),
    lower95,
    harmAdded,
    eligible: harmAdded === 0 && independentRoots >= 2 && lower95 > 0,
  };
}
