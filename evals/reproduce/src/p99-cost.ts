/** Cost ledger summary for paired pilot rows (`p99-cost`). */

export interface CostRow {
  world: string;
  cluster: string;
  stratum: string;
  attempt: number;
  success: boolean;
  usd: number | null;
  rssBytes: number;
  calls: number;
  elapsedMs: number;
}

export interface CostSummary {
  totalUsd: number | null;
  perSuccessUsd: number | null;
  peakRssBytes: number;
  calls: number;
  elapsedMs: number;
  eligibleForInference: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
const isPositiveInteger = (value: unknown): value is number =>
  isNonNegativeInteger(value) && value > 0;
const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function summarizeCosts(rows: readonly CostRow[]): CostSummary {
  if (!Array.isArray(rows)) {
    throw new Error("rows: cost rows must be an array");
  }

  const seen = new Set<string>();
  const worldSuccess = new Map<string, boolean>();
  const stratumClusters = new Map<string, Set<string>>();
  let totalUsd = 0;
  let missingUsd = false;
  let peakRssBytes = 0;
  let calls = 0;
  let elapsedMs = 0;

  rows.forEach((raw: unknown, index) => {
    const prefix = `row[${index}]`;
    if (!isRecord(raw)) {
      throw new Error(`${prefix}: row must be an object`);
    }
    if (!isNonEmptyString(raw["world"])) {
      throw new Error(`${prefix}: world must be a non-empty string`);
    }
    if (!isNonEmptyString(raw["cluster"])) {
      throw new Error(`${prefix}: cluster must be a non-empty string`);
    }
    if (!isNonEmptyString(raw["stratum"])) {
      throw new Error(`${prefix}: stratum must be a non-empty string`);
    }
    if (!isPositiveInteger(raw["attempt"])) {
      throw new Error(`${prefix}: attempt must be a positive integer`);
    }
    if (typeof raw["success"] !== "boolean") {
      throw new Error(`${prefix}: success must be a boolean`);
    }
    if (raw["usd"] !== null && !isNonNegativeFinite(raw["usd"])) {
      throw new Error(`${prefix}: usd must be a non-negative finite number or null`);
    }
    if (!isNonNegativeInteger(raw["rssBytes"])) {
      throw new Error(`${prefix}: rssBytes must be a non-negative integer`);
    }
    if (!isNonNegativeInteger(raw["calls"])) {
      throw new Error(`${prefix}: calls must be a non-negative integer`);
    }
    if (!isNonNegativeFinite(raw["elapsedMs"])) {
      throw new Error(`${prefix}: elapsedMs must be a non-negative finite number`);
    }

    const world = raw["world"] as string;
    const attempt = raw["attempt"] as number;
    const key = `${world}\u0000${attempt}`;
    if (seen.has(key)) {
      throw new Error(`${prefix}: duplicate world+attempt ${JSON.stringify(world)}+${attempt}`);
    }
    seen.add(key);

    const success = raw["success"] as boolean;
    const prior = worldSuccess.get(world);
    // A retry world succeeds when at least one attempt succeeds; every
    // attempt's cost still counts in the totals below.
    worldSuccess.set(world, prior === undefined ? success : prior || success);

    const cluster = raw["cluster"] as string;
    const stratum = raw["stratum"] as string;
    let clusters = stratumClusters.get(stratum);
    if (clusters === undefined) {
      clusters = new Set<string>();
      stratumClusters.set(stratum, clusters);
    }
    clusters.add(cluster);

    const usd = raw["usd"] as number | null;
    if (usd === null) {
      missingUsd = true;
    } else {
      totalUsd += usd;
    }
    peakRssBytes = Math.max(peakRssBytes, raw["rssBytes"] as number);
    calls += raw["calls"] as number;
    elapsedMs += raw["elapsedMs"] as number;
  });

  const resolvedTotalUsd = missingUsd ? null : totalUsd;
  let successfulWorlds = 0;
  for (const success of worldSuccess.values()) {
    if (success) successfulWorlds += 1;
  }
  const perSuccessUsd =
    resolvedTotalUsd === null || successfulWorlds === 0
      ? null
      : resolvedTotalUsd / successfulWorlds;

  let multiClusterStrata = stratumClusters.size > 0;
  for (const clusters of stratumClusters.values()) {
    if (clusters.size < 2) {
      multiClusterStrata = false;
      break;
    }
  }
  const eligibleForInference =
    rows.length > 0 &&
    multiClusterStrata &&
    resolvedTotalUsd !== null &&
    successfulWorlds > 0;

  return {
    totalUsd: resolvedTotalUsd,
    perSuccessUsd,
    peakRssBytes,
    calls,
    elapsedMs,
    eligibleForInference,
  };
}
