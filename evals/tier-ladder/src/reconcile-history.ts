/**
 * Paired cross-run reconciliation for tier-ladder query dumps and receipts.
 *
 * Two `queries.json` dumps from different runs are paired on the exact
 * `(suite, queryId)` key (where `suite` is `"<tierId>/<suiteId>"`). Every tier
 * and suite is compared with:
 *
 *  - exact `wins`, `losses`, `ties` (tie epsilon `1e-6`, matching `report.ts`),
 *  - exact two-sided binomial sign test over non-tied pairs,
 *  - seeded paired bootstrap 95% CI over the mean delta (`seed = 42`,
 *    `resamples = 2000` by default),
 *  - route transition accounting (`routed_fast -> escalated`,
 *    `escalated -> routed_fast`) and nearest-rank latency deltas,
 *  - the exact discordant query list, including ranked ids and gold ids.
 *
 * Results are grouped by tier, by suite, by External vs Cortex-authored
 * slices, and into the 5-core / all-suite / multi-hop block decompositions.
 * Mismatched query sets fail loudly.
 *
 * `reconcileReports()` compares two `tier-comparison.json` receipts (split
 * hashes, graph richness, enrichment/usage/latency and per-suite composite
 * contributions). `renderReconciliationMarkdown()` renders a public-safe
 * report with no machine paths.
 *
 * CLI:
 *   bun run evals/tier-ladder/src/reconcile-history.ts \
 *     --before-queries <p> --after-queries <p> \
 *     [--before-report <p>] [--after-report <p>] [--out <p>] [--json]
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  CORE_SUITE_IDS,
  MULTIHOP_BLOCK_SUITE_IDS,
  PAIRED_BOOTSTRAP_RESAMPLES,
  PAIRED_BOOTSTRAP_SEED,
  findLeaks,
  signTestTwoSided,
} from "./report.ts";
import type { GraphRichness } from "./report.ts";

/* --------------------------------------------------------------- constants */

export const TIER_ORDER = ["A", "B", "C", "D"] as const;
export type TierId = (typeof TIER_ORDER)[number];

/** Canonical display order for the seven ladder suites. */
export const SUITE_ORDER = [
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
  "crosslingual_semantic",
  "graphrag_governance",
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
] as const;

/**
 * External frozen datasets (the cache-backed external slices). The remaining
 * suites are Cortex-authored (cross-lingual / GraphRAG governance Wave 27
 * slices and the Wave 28 multi-hop / synthesis separation suites).
 */
export const EXTERNAL_SUITE_IDS: readonly string[] = [
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
] as const;

export const CORTEX_AUTHORED_ALL_SUITE_IDS: readonly string[] = [
  "crosslingual_semantic",
  "graphrag_governance",
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
] as const;

export type BlockKey =
  | "core5"
  | "all7"
  | "external"
  | "cortex_authored"
  | "multihop_block";

export const BLOCK_ORDER: readonly BlockKey[] = [
  "core5",
  "all7",
  "external",
  "cortex_authored",
  "multihop_block",
] as const;

export const BLOCK_LABELS: Record<BlockKey, string> = {
  core5: "5-core composite",
  all7: "All-7 suites composite",
  external: "External slices",
  cortex_authored: "Cortex-authored suites",
  multihop_block: "Multi-hop & synthesis block",
};

const DELTA_EPSILON = 1e-6;

export type Verdict = "improved" | "regressed" | "inconclusive";
export type Route = "routed_fast" | "escalated";

/* ------------------------------------------------------------------- types */

export interface QueryDumpRecord {
  queryId: string;
  suite: string;
  score: number;
  topIds?: string[];
  goldIds?: string[];
  latencyMs?: number;
  route?: Route;
  confidence?: number;
  policy?: string;
  reasonCodes?: string[];
  hopDepth?: number;
  synthesisType?: string;
}

export interface RouteTransitions {
  routedFastToEscalated: number;
  escalatedToRoutedFast: number;
  routedFastToRoutedFast: number;
  escalatedToEscalated: number;
  mismatchedOrMissing: number;
}

export interface PairedDeltaStats {
  n: number;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  ci95Delta: [number, number];
  bootstrap: { seed: number; resamples: number };
}

export interface GroupComparison extends PairedDeltaStats {
  beforeP50: number;
  afterP50: number;
  beforeP95: number;
  afterP95: number;
  latencyDeltaP50: number;
  latencyDeltaP95: number;
  routeTransitions: RouteTransitions;
}

export interface DiscordantQuery {
  tier: TierId;
  suite: string;
  queryId: string;
  beforeScore: number;
  afterScore: number;
  delta: number;
  beforeRoute: Route | null;
  afterRoute: Route | null;
  beforeTopIds: string[];
  afterTopIds: string[];
  goldIds: string[];
}

export interface DiscordantLists {
  losses: DiscordantQuery[];
  wins: DiscordantQuery[];
}

export interface TierSuiteReconciliation extends GroupComparison {
  tier: TierId;
  suite: string;
  discordant: DiscordantLists;
}

export interface BlockComparison {
  key: BlockKey;
  label: string;
  suites: string[];
  beforeComposite: number | null;
  afterComposite: number | null;
  compositeDelta: number | null;
  paired: GroupComparison;
}

export interface TierReconciliation {
  tier: TierId;
  overall: GroupComparison;
  verdict: Verdict;
  verdictRationale: string;
  bySuite: TierSuiteReconciliation[];
  blocks: Record<BlockKey, BlockComparison>;
  discordant: DiscordantLists;
}

export interface QueryDumpReconciliation {
  bootstrap: { seed: number; resamples: number };
  records: { before: number; after: number; matched: number };
  tiers: TierReconciliation[];
  overall: GroupComparison;
  discordant: DiscordantLists;
  verdict: Verdict;
  verdictRationale: string;
}

export interface ReconcileOptions {
  seed?: number;
  resamples?: number;
}

/* ----------------------------------------------- report receipt structures */

export interface ReconciliationReportSuite {
  id: string;
  splitHash?: string;
  source?: string;
  queries?: number;
  documents?: number;
}

export interface ReconciliationReportTierSuite {
  suite: string;
  score: number;
  queries?: number;
  documents?: number;
  primaryMetric?: string;
}

export interface ReconciliationReportEnrichment {
  llmCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  enrichMs?: number;
  chunksPerMinute?: number;
  outputTokensPerChunk?: number;
  totalChunks?: number;
  processedChunks?: number;
  skippedLowSignal?: number;
  failedChunks?: number;
  graphComplete?: boolean;
}

export interface ReconciliationReportUsage {
  embedTexts?: number;
  embedCacheHits?: number;
  rerankCalls?: number;
  llmCalls?: number;
  llmInputTokens?: number;
  llmOutputTokens?: number;
  decomposerCalls?: number;
  heavyLlmCalls?: number;
  semanticGainCalls?: number;
  providerErrors?: number;
}

export interface ReconciliationReportRouter {
  routedFast?: number;
  escalated?: number;
  escalationRate?: number;
  fastP50Ms?: number;
  escalatedP50Ms?: number;
  escalatedP95Ms?: number;
  abstentions?: number;
  beyondReachabilityAbstentions?: number;
  matchedFastCP50Ms?: number;
  fastVsMatchedCRatio?: number;
}

export interface ReconciliationReportTier {
  tier: string;
  label?: string;
  macroComposite?: number;
  allSuitesComposite?: number;
  multihopBlock?: { score?: number; deltaVsC?: number; ratioVsC?: number };
  suites?: ReconciliationReportTierSuite[];
  graph?: Partial<GraphRichness>;
  enrichment?: ReconciliationReportEnrichment;
  usage?: ReconciliationReportUsage;
  queryLatency?: { p50Ms?: number; p95Ms?: number; count?: number };
  routerStats?: ReconciliationReportRouter;
  deltaVsTierA?: number;
  ingestMs?: number;
  enrichMs?: number;
  forbiddenHits?: number;
}

export interface ReconciliationReportInput {
  schema?: string;
  generatedAt?: string;
  executedAt?: string;
  scale?: string;
  mock?: boolean;
  suites?: ReconciliationReportSuite[];
  tiers: ReconciliationReportTier[];
}

export interface SplitHashCheck {
  suite: string;
  before: string | null;
  after: string | null;
  bothPresent: boolean;
  match: boolean;
}

export interface NumericDiff {
  field: string;
  before: number | null;
  after: number | null;
  delta: number | null;
}

export interface CompositeContribution {
  suite: string;
  beforeScore: number | null;
  afterScore: number | null;
  delta: number | null;
  inCore: boolean;
  coreContributionPts: number | null;
  allSuitesContributionPts: number | null;
}

export interface TierReportReconciliation {
  tier: TierId;
  macroComposite: {
    before: number | null;
    after: number | null;
    delta: number | null;
  };
  allSuitesComposite: {
    before: number | null;
    after: number | null;
    delta: number | null;
  };
  multihopBlock: {
    before: number | null;
    after: number | null;
    delta: number | null;
  };
  compositeContribution: CompositeContribution[];
  graph: NumericDiff[];
  enrichment: NumericDiff[];
  usage: NumericDiff[];
  latency: NumericDiff[];
  router: NumericDiff[];
}

export interface ReportReconciliation {
  metadata: {
    generatedAt: { before: string | null; after: string | null };
    executedAt: { before: string | null; after: string | null };
    scale: { before: string | null; after: string | null };
    mock: { before: boolean | null; after: boolean | null };
    sameScale: boolean;
    sameMock: boolean;
  };
  splitHash: {
    suites: SplitHashCheck[];
    allMatch: boolean;
    mismatched: string[];
  };
  tiers: TierReportReconciliation[];
}

export interface ReconciliationResult {
  queryDump: QueryDumpReconciliation;
  reports?: ReportReconciliation;
  labels?: { before?: string; after?: string };
}

/* -------------------------------------------------------------- primitives */

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function suiteOrderIndex(suite: string): number {
  const index = (SUITE_ORDER as readonly string[]).indexOf(suite);
  return index === -1 ? SUITE_ORDER.length : index;
}

function compareSuites(left: string, right: string): number {
  return suiteOrderIndex(left) - suiteOrderIndex(right) || left.localeCompare(right);
}

/** Small deterministic PRNG (mulberry32), identical to `report.ts`. */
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

/** Linear-interpolated quantile of an ascending-sorted sample. */
function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const position = q * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  return (sorted[lower] ?? 0) * (1 - weight) + (sorted[upper] ?? 0) * weight;
}

/** Seeded paired bootstrap 95% CI over the mean of `deltas`. */
export function bootstrapMeanCi95(
  deltas: readonly number[],
  seed: number,
  resamples: number,
): [number, number] {
  const n = deltas.length;
  if (n === 0) return [0, 0];
  const meanDelta = mean(deltas);
  if (resamples <= 0) {
    const rounded = round6(meanDelta);
    return [rounded, rounded];
  }
  const rng = mulberry32(seed);
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let total = 0;
    for (let i = 0; i < n; i += 1) {
      const index = Math.min(n - 1, Math.floor(rng() * n));
      total += deltas[index] ?? 0;
    }
    means[r] = total / n;
  }
  means.sort((left, right) => left - right);
  return [
    round6(quantileSorted(means, 0.025)),
    round6(quantileSorted(means, 0.975)),
  ];
}

/** Nearest-rank percentile, identical to the ladder's own latency reporting. */
function nearestRank(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return round3(sorted[index] ?? 0);
}

/* ------------------------------------------------------------ suite parsing */

const TIER_PREFIX_PATTERN = /^(?:tier-([abcd])(?:-.*)?|([abcd]))$/iu;

/** Parse `"<tierId>/<suiteId>"` (e.g. `tier-d-full/crosslingual_semantic`). */
export function parseSuiteField(raw: string): { tier: TierId; suite: string } {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("suite field must be a non-empty string");
  }
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) {
    throw new Error(`suite field "${raw}" must be "<tierId>/<suiteId>"`);
  }
  const prefix = raw.slice(0, slash);
  const suite = raw.slice(slash + 1);
  const match = TIER_PREFIX_PATTERN.exec(prefix);
  const letter = (match?.[1] ?? match?.[2] ?? "").toUpperCase();
  if (letter !== "A" && letter !== "B" && letter !== "C" && letter !== "D") {
    throw new Error(`unsupported tier prefix "${prefix}" in suite "${raw}"`);
  }
  return { tier: letter, suite };
}

/* --------------------------------------------------------------- pairing */

interface PairedRecord {
  key: string;
  rawSuite: string;
  tier: TierId;
  suite: string;
  queryId: string;
  before: QueryDumpRecord;
  after: QueryDumpRecord;
}

function indexDump(
  records: readonly QueryDumpRecord[],
  label: string,
): Map<string, { record: QueryDumpRecord; tier: TierId; suite: string }> {
  const map = new Map<string, { record: QueryDumpRecord; tier: TierId; suite: string }>();
  const parsedSuiteCache = new Map<string, { tier: TierId; suite: string }>();
  for (const record of records) {
    if (record === null || typeof record !== "object") {
      throw new Error(`${label}: record must be an object`);
    }
    if (typeof record.queryId !== "string" || record.queryId.length === 0) {
      throw new Error(`${label}: record is missing a non-empty queryId`);
    }
    if (typeof record.suite !== "string" || record.suite.length === 0) {
      throw new Error(`${label}: record ${record.queryId} is missing a non-empty suite`);
    }
    if (typeof record.score !== "number" || !Number.isFinite(record.score)) {
      throw new Error(
        `${label}: record (${record.suite}, ${record.queryId}) has non-finite score`,
      );
    }
    let parsed = parsedSuiteCache.get(record.suite);
    if (!parsed) {
      parsed = parseSuiteField(record.suite);
      parsedSuiteCache.set(record.suite, parsed);
    }
    const key = `${record.suite}::${record.queryId}`;
    if (map.has(key)) {
      throw new Error(`${label}: duplicate (suite, queryId) key "${key}"`);
    }
    map.set(key, { record, tier: parsed.tier, suite: parsed.suite });
  }
  return map;
}

function buildGlobalSortedPairs(
  beforeRecords: readonly QueryDumpRecord[],
  afterRecords: readonly QueryDumpRecord[],
): { pairs: PairedRecord[]; beforeCount: number; afterCount: number } {
  const beforeMap = indexDump(beforeRecords, "before");
  const afterMap = indexDump(afterRecords, "after");
  const beforeKeys = [...beforeMap.keys()].sort();
  const afterKeys = [...afterMap.keys()].sort();
  const missingInAfter = beforeKeys.filter((key) => !afterMap.has(key));
  const missingInBefore = afterKeys.filter((key) => !beforeMap.has(key));
  if (missingInAfter.length > 0 || missingInBefore.length > 0) {
    const sample = (keys: readonly string[]): string =>
      keys.length === 0 ? "(none)" : keys.slice(0, 5).map((key) => `"${key}"`).join(", ");
    throw new Error(
      `Mismatched query sets: before has ${beforeKeys.length} keys, after has ${afterKeys.length}; ` +
        `${missingInAfter.length} missing from after, ${missingInBefore.length} missing from before. ` +
        `Missing from after (sample): ${sample(missingInAfter)}. ` +
        `Missing from before (sample): ${sample(missingInBefore)}.`,
    );
  }
  const pairs: PairedRecord[] = [];
  for (const key of beforeKeys) {
    const beforeEntry = beforeMap.get(key);
    const afterEntry = afterMap.get(key);
    if (!beforeEntry || !afterEntry) continue;
    pairs.push({
      key,
      rawSuite: beforeEntry.record.suite,
      tier: beforeEntry.tier,
      suite: beforeEntry.suite,
      queryId: beforeEntry.record.queryId,
      before: beforeEntry.record,
      after: afterEntry.record,
    });
  }
  pairs.sort(
    (left, right) =>
      TIER_ORDER.indexOf(left.tier) - TIER_ORDER.indexOf(right.tier) ||
      compareSuites(left.suite, right.suite) ||
      left.queryId.localeCompare(right.queryId),
  );
  return { pairs, beforeCount: beforeMap.size, afterCount: afterMap.size };
}

/* ------------------------------------------------------------ group stats */

function emptyRouteTransitions(): RouteTransitions {
  return {
    routedFastToEscalated: 0,
    escalatedToRoutedFast: 0,
    routedFastToRoutedFast: 0,
    escalatedToEscalated: 0,
    mismatchedOrMissing: 0,
  };
}

function buildGroup(
  pairs: readonly PairedRecord[],
  seed: number,
  resamples: number,
): GroupComparison {
  const deltas: number[] = [];
  const beforeScores: number[] = [];
  const afterScores: number[] = [];
  const beforeLatencies: number[] = [];
  const afterLatencies: number[] = [];
  let wins = 0;
  let losses = 0;
  let ties = 0;
  const transitions = emptyRouteTransitions();

  for (const pair of pairs) {
    const beforeScore = pair.before.score;
    const afterScore = pair.after.score;
    const delta = afterScore - beforeScore;
    beforeScores.push(beforeScore);
    afterScores.push(afterScore);
    deltas.push(delta);
    if (delta > DELTA_EPSILON) wins += 1;
    else if (delta < -DELTA_EPSILON) losses += 1;
    else ties += 1;

    if (typeof pair.before.latencyMs === "number" && Number.isFinite(pair.before.latencyMs)) {
      beforeLatencies.push(pair.before.latencyMs);
    }
    if (typeof pair.after.latencyMs === "number" && Number.isFinite(pair.after.latencyMs)) {
      afterLatencies.push(pair.after.latencyMs);
    }

    const beforeRoute = pair.before.route;
    const afterRoute = pair.after.route;
    if (beforeRoute === "routed_fast" && afterRoute === "escalated") {
      transitions.routedFastToEscalated += 1;
    } else if (beforeRoute === "escalated" && afterRoute === "routed_fast") {
      transitions.escalatedToRoutedFast += 1;
    } else if (beforeRoute === "routed_fast" && afterRoute === "routed_fast") {
      transitions.routedFastToRoutedFast += 1;
    } else if (beforeRoute === "escalated" && afterRoute === "escalated") {
      transitions.escalatedToEscalated += 1;
    } else {
      transitions.mismatchedOrMissing += 1;
    }
  }

  const n = pairs.length;
  const beforeMean = mean(beforeScores);
  const afterMean = mean(afterScores);
  const meanDelta = mean(deltas);
  const signTestP = signTestTwoSided(wins, losses);
  const ci95Delta = bootstrapMeanCi95(deltas, seed, resamples);
  const beforeP50 = nearestRank(beforeLatencies, 50);
  const afterP50 = nearestRank(afterLatencies, 50);
  const beforeP95 = nearestRank(beforeLatencies, 95);
  const afterP95 = nearestRank(afterLatencies, 95);

  return {
    n,
    beforeMean: round6(beforeMean),
    afterMean: round6(afterMean),
    meanDelta: round6(meanDelta),
    wins,
    losses,
    ties,
    signTestP,
    ci95Delta,
    bootstrap: { seed, resamples },
    beforeP50,
    afterP50,
    beforeP95,
    afterP95,
    latencyDeltaP50: round3(afterP50 - beforeP50),
    latencyDeltaP95: round3(afterP95 - beforeP95),
    routeTransitions: transitions,
  };
}

function toDiscordant(pair: PairedRecord, delta: number): DiscordantQuery {
  return {
    tier: pair.tier,
    suite: pair.suite,
    queryId: pair.queryId,
    beforeScore: round6(pair.before.score),
    afterScore: round6(pair.after.score),
    delta: round6(delta),
    beforeRoute: pair.before.route ?? null,
    afterRoute: pair.after.route ?? null,
    beforeTopIds: [...(pair.before.topIds ?? [])],
    afterTopIds: [...(pair.after.topIds ?? [])],
    goldIds: [...(pair.before.goldIds ?? pair.after.goldIds ?? [])],
  };
}

function sortDiscordant(entries: DiscordantQuery[]): DiscordantQuery[] {
  return entries.sort(
    (left, right) =>
      Math.abs(right.delta) - Math.abs(left.delta) ||
      compareSuites(left.suite, right.suite) ||
      left.queryId.localeCompare(right.queryId),
  );
}

function buildDiscordant(pairs: readonly PairedRecord[]): DiscordantLists {
  const losses: DiscordantQuery[] = [];
  const wins: DiscordantQuery[] = [];
  for (const pair of pairs) {
    const delta = round6(pair.after.score - pair.before.score);
    if (delta < -DELTA_EPSILON) losses.push(toDiscordant(pair, delta));
    else if (delta > DELTA_EPSILON) wins.push(toDiscordant(pair, delta));
  }
  return { losses: sortDiscordant(losses), wins: sortDiscordant(wins) };
}

/* ---------------------------------------------------------------- verdict */

function classifyVerdict(stats: GroupComparison): { verdict: Verdict; rationale: string } {
  const [lower, upper] = stats.ci95Delta;
  const ci = `[${lower.toFixed(4)}, ${upper.toFixed(4)}]`;
  const base =
    `n=${stats.n}, mean Δ ${stats.meanDelta >= 0 ? "+" : ""}${stats.meanDelta.toFixed(4)}, ` +
    `95% CI ${ci}, sign-test p=${stats.signTestP.toPrecision(4)}, ` +
    `W/L/T ${stats.wins}/${stats.losses}/${stats.ties}`;
  if (stats.n === 0) {
    return { verdict: "inconclusive", rationale: `No matched pairs (${base}).` };
  }
  if (lower > DELTA_EPSILON) {
    return { verdict: "improved", rationale: `Bootstrap 95% CI strictly above zero (${base}).` };
  }
  if (upper < -DELTA_EPSILON) {
    return { verdict: "regressed", rationale: `Bootstrap 95% CI strictly below zero (${base}).` };
  }
  return {
    verdict: "inconclusive",
    rationale: `Bootstrap 95% CI spans zero (${base}).`,
  };
}

/* --------------------------------------------------- query dump reconciler */

function blockSuiteIds(key: BlockKey, availableSuites: readonly string[]): string[] {
  const filter = (allowed: readonly string[]): string[] =>
    availableSuites.filter((suite) => allowed.includes(suite));
  switch (key) {
    case "core5":
      return filter(CORE_SUITE_IDS as readonly string[]);
    case "all7":
      return [...availableSuites];
    case "external":
      return filter(EXTERNAL_SUITE_IDS);
    case "cortex_authored":
      return filter(CORTEX_AUTHORED_ALL_SUITE_IDS);
    case "multihop_block":
      return filter(MULTIHOP_BLOCK_SUITE_IDS as readonly string[]);
  }
}

function buildBlock(
  key: BlockKey,
  tierPairs: readonly PairedRecord[],
  suiteStats: ReadonlyMap<string, TierSuiteReconciliation>,
  availableSuites: readonly string[],
  seed: number,
  resamples: number,
): BlockComparison {
  const suites = blockSuiteIds(key, availableSuites);
  const suiteSet = new Set(suites);
  const selectedPairs = tierPairs.filter((pair) => suiteSet.has(pair.suite));
  const beforeScores: number[] = [];
  const afterScores: number[] = [];
  for (const suite of suites) {
    const stats = suiteStats.get(suite);
    if (!stats) continue;
    beforeScores.push(stats.beforeMean);
    afterScores.push(stats.afterMean);
  }
  const hasSuites = suites.length > 0 && beforeScores.length === suites.length;
  const beforeComposite = hasSuites ? round6(mean(beforeScores)) : null;
  const afterComposite = hasSuites ? round6(mean(afterScores)) : null;
  const compositeDelta =
    beforeComposite !== null && afterComposite !== null
      ? round6(afterComposite - beforeComposite)
      : null;
  return {
    key,
    label: BLOCK_LABELS[key],
    suites,
    beforeComposite,
    afterComposite,
    compositeDelta,
    paired: buildGroup(selectedPairs, seed, resamples),
  };
}

/**
 * Pair and compare two `queries.json` dumps on the exact `(suite, queryId)`
 * key. Throws when the two dumps cover different query sets or contain
 * duplicate keys.
 */
export function reconcileQueryDumps(
  beforeRecords: readonly QueryDumpRecord[],
  afterRecords: readonly QueryDumpRecord[],
  options: ReconcileOptions = {},
): QueryDumpReconciliation {
  const seed = options.seed ?? PAIRED_BOOTSTRAP_SEED;
  const resamples = options.resamples ?? PAIRED_BOOTSTRAP_RESAMPLES;
  const { pairs, beforeCount, afterCount } = buildGlobalSortedPairs(
    beforeRecords,
    afterRecords,
  );

  const overall = buildGroup(pairs, seed, resamples);
  const overallDiscordant = buildDiscordant(pairs);

  const tiersPresent = TIER_ORDER.filter((tier) => pairs.some((pair) => pair.tier === tier));
  const tiers: TierReconciliation[] = [];

  for (const tier of tiersPresent) {
    const tierPairs = pairs.filter((pair) => pair.tier === tier);
    const availableSuites: string[] = [];
    for (const pair of tierPairs) {
      if (!availableSuites.includes(pair.suite)) availableSuites.push(pair.suite);
    }
    availableSuites.sort(compareSuites);

    const bySuite: TierSuiteReconciliation[] = [];
    const suiteStats = new Map<string, TierSuiteReconciliation>();
    for (const suite of availableSuites) {
      const suitePairs = tierPairs.filter((pair) => pair.suite === suite);
      const stats: TierSuiteReconciliation = {
        tier,
        suite,
        ...buildGroup(suitePairs, seed, resamples),
        discordant: buildDiscordant(suitePairs),
      };
      bySuite.push(stats);
      suiteStats.set(suite, stats);
    }

    const tierOverall = buildGroup(tierPairs, seed, resamples);
    const { verdict, rationale } = classifyVerdict(tierOverall);
    const blocks = {} as Record<BlockKey, BlockComparison>;
    for (const key of BLOCK_ORDER) {
      blocks[key] = buildBlock(key, tierPairs, suiteStats, availableSuites, seed, resamples);
    }
    tiers.push({
      tier,
      overall: tierOverall,
      verdict,
      verdictRationale: rationale,
      bySuite,
      blocks,
      discordant: buildDiscordant(tierPairs),
    });
  }

  // Headline verdict tracks the highest tier present (D > C > B > A).
  let headlineVerdict: Verdict = "inconclusive";
  let headlineRationale = "No tiers were present in the paired dumps.";
  for (let index = tiers.length - 1; index >= 0; index -= 1) {
    const tierResult = tiers[index];
    if (!tierResult) continue;
    headlineVerdict = tierResult.verdict;
    headlineRationale = `Headline (Tier ${tierResult.tier}, all suites): ${tierResult.verdictRationale}`;
    break;
  }

  return {
    bootstrap: { seed, resamples },
    records: { before: beforeCount, after: afterCount, matched: pairs.length },
    tiers,
    overall,
    discordant: overallDiscordant,
    verdict: headlineVerdict,
    verdictRationale: headlineRationale,
  };
}

/* ------------------------------------------------------- report reconciler */

function tierLetter(raw: string): TierId | null {
  const upper = raw.trim().toUpperCase();
  if (upper === "A" || upper === "B" || upper === "C" || upper === "D") return upper;
  const match = /^TIER-([ABCD])(?:-.*)?$/u.exec(upper);
  const letter = match?.[1];
  if (letter === "A" || letter === "B" || letter === "C" || letter === "D") return letter;
  return null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function diffField(
  field: string,
  before: number | null,
  after: number | null,
): NumericDiff {
  const delta =
    before !== null && after !== null ? round6(after - before) : null;
  return { field, before, after, delta };
}

function diffList(
  before: Record<string, number | undefined> | undefined,
  after: Record<string, number | undefined> | undefined,
  fields: readonly string[],
): NumericDiff[] {
  return fields.map((field) =>
    diffField(
      field,
      optionalNumber(before?.[field]),
      optionalNumber(after?.[field]),
    ),
  );
}

const GRAPH_FIELDS = [
  "entities",
  "typedEntities",
  "relations",
  "typedRelations",
  "beliefs",
  "communitySummaries",
  "subjectMentions",
  "semanticGainEdges",
  "evidenceLinks",
  "claimFacets",
] as const;

const ENRICHMENT_FIELDS = [
  "llmCalls",
  "inputTokens",
  "outputTokens",
  "enrichMs",
  "chunksPerMinute",
  "outputTokensPerChunk",
  "totalChunks",
  "processedChunks",
  "skippedLowSignal",
  "failedChunks",
] as const;

const USAGE_FIELDS = [
  "embedTexts",
  "embedCacheHits",
  "rerankCalls",
  "llmCalls",
  "llmInputTokens",
  "llmOutputTokens",
  "decomposerCalls",
  "heavyLlmCalls",
  "semanticGainCalls",
  "providerErrors",
] as const;

const ROUTER_FIELDS = [
  "routedFast",
  "escalated",
  "escalationRate",
  "fastP50Ms",
  "escalatedP50Ms",
  "escalatedP95Ms",
  "abstentions",
  "beyondReachabilityAbstentions",
  "matchedFastCP50Ms",
  "fastVsMatchedCRatio",
] as const;

function tierByLetter(
  report: ReconciliationReportInput,
  tier: TierId,
): ReconciliationReportTier | undefined {
  return report.tiers.find((entry) => tierLetter(entry.tier) === tier);
}

function suiteScoreMap(
  tier: ReconciliationReportTier | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const suite of tier?.suites ?? []) {
    if (typeof suite.score === "number" && Number.isFinite(suite.score)) {
      map.set(suite.suite, suite.score);
    }
  }
  return map;
}

function reconcileTierReports(
  tier: TierId,
  beforeTier: ReconciliationReportTier | undefined,
  afterTier: ReconciliationReportTier | undefined,
): TierReportReconciliation {
  const beforeScores = suiteScoreMap(beforeTier);
  const afterScores = suiteScoreMap(afterTier);
  const suiteIds = [...new Set([...beforeScores.keys(), ...afterScores.keys()])].sort(
    compareSuites,
  );

  const coreIds = new Set<string>(CORE_SUITE_IDS as readonly string[]);
  const coreCountBefore = [...beforeScores.keys()].filter((suite) => coreIds.has(suite)).length;
  const coreCountAfter = [...afterScores.keys()].filter((suite) => coreIds.has(suite)).length;
  const allCountBefore = beforeScores.size;
  const allCountAfter = afterScores.size;

  const compositeContribution: CompositeContribution[] = suiteIds.map((suite) => {
    const beforeScore = beforeScores.get(suite) ?? null;
    const afterScore = afterScores.get(suite) ?? null;
    const delta =
      beforeScore !== null && afterScore !== null
        ? round6(afterScore - beforeScore)
        : null;
    const inCore = coreIds.has(suite);
    let coreContributionPts: number | null = null;
    if (delta !== null) {
      if (inCore) {
        const weight = coreCountBefore > 0 ? 1 / coreCountBefore : 0;
        coreContributionPts = round6(delta * 100 * weight);
      } else {
        coreContributionPts = 0;
      }
    }
    const allSuitesContributionPts =
      delta !== null && allCountAfter > 0
        ? round6(delta * 100 * (1 / allCountAfter))
        : null;
    return {
      suite,
      beforeScore,
      afterScore,
      delta,
      inCore,
      coreContributionPts,
      allSuitesContributionPts,
    };
  });

  const macroBefore = optionalNumber(beforeTier?.macroComposite);
  const macroAfter = optionalNumber(afterTier?.macroComposite);
  const allBefore = optionalNumber(beforeTier?.allSuitesComposite);
  const allAfter = optionalNumber(afterTier?.allSuitesComposite);
  const blockBefore = optionalNumber(beforeTier?.multihopBlock?.score);
  const blockAfter = optionalNumber(afterTier?.multihopBlock?.score);

  const latencyFields = ["p50Ms", "p95Ms", "count"] as const;
  const latency = latencyFields.map((field) =>
    diffField(
      field,
      optionalNumber(beforeTier?.queryLatency?.[field]),
      optionalNumber(afterTier?.queryLatency?.[field]),
    ),
  );

  return {
    tier,
    macroComposite: {
      before: macroBefore,
      after: macroAfter,
      delta: macroBefore !== null && macroAfter !== null ? round6(macroAfter - macroBefore) : null,
    },
    allSuitesComposite: {
      before: allBefore,
      after: allAfter,
      delta: allBefore !== null && allAfter !== null ? round6(allAfter - allBefore) : null,
    },
    multihopBlock: {
      before: blockBefore,
      after: blockAfter,
      delta: blockBefore !== null && blockAfter !== null ? round6(blockAfter - blockBefore) : null,
    },
    compositeContribution,
    graph: GRAPH_FIELDS.map((field) =>
      diffField(
        field,
        optionalNumber(beforeTier?.graph?.[field]),
        optionalNumber(afterTier?.graph?.[field]),
      ),
    ),
    enrichment: diffList(
      beforeTier?.enrichment as Record<string, number | undefined> | undefined,
      afterTier?.enrichment as Record<string, number | undefined> | undefined,
      ENRICHMENT_FIELDS,
    ),
    usage: diffList(
      beforeTier?.usage as Record<string, number | undefined> | undefined,
      afterTier?.usage as Record<string, number | undefined> | undefined,
      USAGE_FIELDS,
    ),
    latency,
    router: diffList(
      beforeTier?.routerStats as Record<string, number | undefined> | undefined,
      afterTier?.routerStats as Record<string, number | undefined> | undefined,
      ROUTER_FIELDS,
    ),
  };
}

/**
 * Compare two `tier-comparison.json` receipts: split-hash match, graph
 * richness, enrichment/usage/latency/router deltas and per-suite composite
 * contributions.
 */
export function reconcileReports(
  beforeReport: ReconciliationReportInput,
  afterReport: ReconciliationReportInput,
): ReportReconciliation {
  const beforeHashes = new Map<string, string>();
  for (const suite of beforeReport.suites ?? []) {
    if (typeof suite.splitHash === "string") beforeHashes.set(suite.id, suite.splitHash);
  }
  const afterHashes = new Map<string, string>();
  for (const suite of afterReport.suites ?? []) {
    if (typeof suite.splitHash === "string") afterHashes.set(suite.id, suite.splitHash);
  }
  const hashSuites = [
    ...new Set([...beforeHashes.keys(), ...afterHashes.keys()]),
  ].sort(compareSuites);
  const splitChecks: SplitHashCheck[] = hashSuites.map((suite) => {
    const before = beforeHashes.get(suite) ?? null;
    const after = afterHashes.get(suite) ?? null;
    const bothPresent = before !== null && after !== null;
    return {
      suite,
      before,
      after,
      bothPresent,
      match: bothPresent && before === after,
    };
  });
  const mismatched = splitChecks
    .filter((entry) => !entry.match)
    .map((entry) => entry.suite);

  const tiers: TierReportReconciliation[] = [];
  for (const tier of TIER_ORDER) {
    const beforeTier = tierByLetter(beforeReport, tier);
    const afterTier = tierByLetter(afterReport, tier);
    if (!beforeTier && !afterTier) continue;
    tiers.push(reconcileTierReports(tier, beforeTier, afterTier));
  }

  const beforeScale = beforeReport.scale ?? null;
  const afterScale = afterReport.scale ?? null;
  const beforeMock = typeof beforeReport.mock === "boolean" ? beforeReport.mock : null;
  const afterMock = typeof afterReport.mock === "boolean" ? afterReport.mock : null;

  return {
    metadata: {
      generatedAt: {
        before: beforeReport.generatedAt ?? null,
        after: afterReport.generatedAt ?? null,
      },
      executedAt: {
        before: beforeReport.executedAt ?? null,
        after: afterReport.executedAt ?? null,
      },
      scale: { before: beforeScale, after: afterScale },
      mock: { before: beforeMock, after: afterMock },
      sameScale: beforeScale !== null && beforeScale === afterScale,
      sameMock: beforeMock !== null && beforeMock === afterMock,
    },
    splitHash: {
      suites: splitChecks,
      allMatch: splitChecks.length > 0 && mismatched.length === 0,
      mismatched,
    },
    tiers,
  };
}

/* -------------------------------------------------------------- rendering */

function fmtNumber(value: number | null, digits = 4): string {
  return value === null ? "—" : value.toFixed(digits);
}

function fmtDelta(value: number | null, digits = 4): string {
  if (value === null) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(digits)}`;
}

function fmtCi(ci: [number, number]): string {
  return `[${ci[0].toFixed(4)}, ${ci[1].toFixed(4)}]`;
}

/** Compact delta for diff tables: integers stay integers, fractions keep 6 digits. */
function fmtDeltaAuto(value: number | null): string {
  if (value === null) return "—";
  const rounded = Number(value.toFixed(6));
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${String(rounded)}`;
}

function fmtRoute(route: Route | null): string {
  return route ?? "—";
}

function fmtIdList(ids: readonly string[], limit = 10): string {
  if (ids.length === 0) return "(none)";
  const head = ids.slice(0, limit).join(", ");
  return ids.length > limit ? `${head}, … (+${ids.length - limit})` : head;
}

function renderGroupCells(tier: TierId, stats: GroupComparison): string {
  const transitions = stats.routeTransitions;
  return (
    `**${tier}** | ${stats.n} | ${stats.beforeMean.toFixed(4)} | ${stats.afterMean.toFixed(4)} | ` +
    `${fmtDelta(stats.meanDelta)} | ${fmtCi(stats.ci95Delta)} | ${stats.wins} | ${stats.losses} | ${stats.ties} | ` +
    `${stats.signTestP.toPrecision(4)} | ${transitions.routedFastToEscalated} | ${transitions.escalatedToRoutedFast} | ` +
    `${stats.beforeP50.toFixed(1)} → ${stats.afterP50.toFixed(1)} ms | ` +
    `${stats.beforeP95.toFixed(1)} → ${stats.afterP95.toFixed(1)} ms`
  );
}

function renderGroupRow(tier: TierId, stats: GroupComparison): string {
  return `| ${renderGroupCells(tier, stats)} |`;
}

function renderDiscordantList(entries: readonly DiscordantQuery[]): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    lines.push(
      `- Tier ${entry.tier} · \`${entry.queryId}\`: ${entry.beforeScore.toFixed(6)} → ` +
        `${entry.afterScore.toFixed(6)} (Δ ${fmtDelta(entry.delta, 6)}); route ` +
        `${fmtRoute(entry.beforeRoute)} → ${fmtRoute(entry.afterRoute)}; ` +
        `beforeTopIds [${fmtIdList(entry.beforeTopIds)}]; ` +
        `afterTopIds [${fmtIdList(entry.afterTopIds)}]; ` +
        `goldIds [${fmtIdList(entry.goldIds)}]`,
    );
  }
  return lines;
}

/**
 * Public-safe Markdown rendering of a reconciliation result. No machine paths
 * or timestamps beyond what the receipts themselves carry.
 */
export function renderReconciliationMarkdown(result: ReconciliationResult): string {
  const dump = result.queryDump;
  const report = result.reports;
  const beforeLabel = result.labels?.before ?? "before";
  const afterLabel = result.labels?.after ?? "after";
  const lines: string[] = [];

  lines.push("# Paired Historical Reconciliation");
  lines.push("");
  lines.push(
    `Paired on exact \`(suite, queryId)\` keys: ${dump.records.matched} matched pairs from ` +
      `${dump.records.before} ${beforeLabel} records and ${dump.records.after} ${afterLabel} records. ` +
      `Tie epsilon \`1e-6\`; exact two-sided sign test over non-tied pairs; paired bootstrap 95% CI ` +
      `with seed ${dump.bootstrap.seed}, ${dump.bootstrap.resamples} resamples.`,
  );
  lines.push("");

  lines.push("## Verdict");
  lines.push("");
  lines.push(`**${dump.verdict}** — ${dump.verdictRationale}`);
  lines.push("");
  lines.push(
    "Verdict rule: `improved` when the bootstrap 95% CI of the mean paired delta is strictly above zero, " +
      "`regressed` when strictly below zero, `inconclusive` when it spans zero. Headline verdict tracks the highest tier present.",
  );
  lines.push("");

  lines.push("## Paired per-tier summary");
  lines.push("");
  lines.push(
    "| Tier | Matched n | Before mean | After mean | Mean Δ | 95% CI | Wins | Losses | Ties | Sign-test p | Fast→Escalated | Escalated→Fast | Latency p50 | Latency p95 | Verdict |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const tier of dump.tiers) {
    lines.push(`${renderGroupRow(tier.tier, tier.overall)} **${tier.verdict}** |`);
  }
  lines.push("");
  lines.push(
    `Overall across all matched pairs (all tiers): n=${dump.overall.n}, mean Δ ${fmtDelta(dump.overall.meanDelta)}, ` +
      `95% CI ${fmtCi(dump.overall.ci95Delta)}, W/L/T ${dump.overall.wins}/${dump.overall.losses}/${dump.overall.ties}, ` +
      `sign-test p=${dump.overall.signTestP.toPrecision(4)}.`,
  );
  lines.push("");

  lines.push("## 5-core vs all-7 vs External vs Cortex-authored blocks");
  lines.push("");
  lines.push(
    "`5-core` = frozen Wave 27 core suites; `All-7` = every executed suite; `External slices` = " +
      "`musique_2wiki`, `beir_scifact`, `longmemeval`; `Cortex-authored suites` = `crosslingual_semantic`, " +
      "`graphrag_governance`, `multihop_hidden_bridge`, `crossdoc_synthesis`; `Multi-hop & synthesis block` = " +
      "`musique_2wiki`, `multihop_hidden_bridge`, `crossdoc_synthesis`. Composite is the suite-mean composite; paired stats are query-level over the block's queries.",
  );
  lines.push("");
  lines.push(
    "| Tier | Block | Suites | Composite before | Composite after | Composite Δ | Query n | Query mean Δ | 95% CI | W/L/T | Sign-test p |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const tier of dump.tiers) {
    for (const key of BLOCK_ORDER) {
      const block = tier.blocks[key];
      lines.push(
        `| **${tier.tier}** | ${block.label} | ${block.suites.length === 0 ? "—" : block.suites.join(", ")} | ` +
          `${fmtNumber(block.beforeComposite)} | ${fmtNumber(block.afterComposite)} | ${fmtDelta(block.compositeDelta)} | ` +
          `${block.paired.n} | ${fmtDelta(block.paired.meanDelta)} | ${fmtCi(block.paired.ci95Delta)} | ` +
          `${block.paired.wins}/${block.paired.losses}/${block.paired.ties} | ${block.paired.signTestP.toPrecision(4)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Per-suite paired breakdown");
  lines.push("");
  lines.push(
    "| Tier | Suite | Matched n | Before mean | After mean | Mean Δ | 95% CI | Wins | Losses | Ties | Sign-test p | Fast→Escalated | Escalated→Fast | Latency p50 | Latency p95 |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const tier of dump.tiers) {
    for (const suite of tier.bySuite) {
      lines.push(`| **${tier.tier}** | \`${suite.suite}\` | ${renderGroupCells(tier.tier, suite).replace(`**${tier.tier}** | `, "")} |`);
    }
  }
  lines.push("");

  lines.push("## Exact cross-lingual losing queries");
  lines.push("");
  const crosslingualRows: Array<{ tier: TierId; suite: TierSuiteReconciliation }> = [];
  for (const tier of dump.tiers) {
    for (const suite of tier.bySuite) {
      if (suite.suite === "crosslingual_semantic") {
        crosslingualRows.push({ tier: tier.tier, suite });
      }
    }
  }
  if (crosslingualRows.length === 0) {
    lines.push("_No `crosslingual_semantic` slice was present in the paired dumps._");
  } else {
    for (const row of crosslingualRows) {
      lines.push(
        `### Tier ${row.tier} · crosslingual_semantic — W/L/T ${row.suite.wins}/${row.suite.losses}/${row.suite.ties}, mean Δ ${fmtDelta(row.suite.meanDelta)}`,
      );
      lines.push("");
      if (row.suite.discordant.losses.length === 0) {
        lines.push("- No losing queries.");
      } else {
        lines.push(...renderDiscordantList(row.suite.discordant.losses));
      }
      lines.push("");
    }
  }
  lines.push("");

  lines.push("## Multi-hop & MuSiQue/2Wiki wins and losses");
  lines.push("");
  let printedMultihop = false;
  for (const tier of dump.tiers) {
    for (const suite of tier.bySuite) {
      if (suite.suite !== "multihop_hidden_bridge" && suite.suite !== "musique_2wiki") continue;
      printedMultihop = true;
      lines.push(
        `### Tier ${tier.tier} · ${suite.suite} — W/L/T ${suite.wins}/${suite.losses}/${suite.ties}, mean Δ ${fmtDelta(suite.meanDelta)}`,
      );
      lines.push("");
      if (suite.discordant.wins.length === 0 && suite.discordant.losses.length === 0) {
        lines.push("- No discordant queries.");
      } else {
        for (const entry of suite.discordant.wins) {
          lines.push(
            `- WIN \`${entry.queryId}\`: ${entry.beforeScore.toFixed(6)} → ${entry.afterScore.toFixed(6)} ` +
              `(Δ ${fmtDelta(entry.delta, 6)}); route ${fmtRoute(entry.beforeRoute)} → ${fmtRoute(entry.afterRoute)}; ` +
              `goldIds [${fmtIdList(entry.goldIds)}]`,
          );
        }
        for (const entry of suite.discordant.losses) {
          lines.push(
            `- LOSS \`${entry.queryId}\`: ${entry.beforeScore.toFixed(6)} → ${entry.afterScore.toFixed(6)} ` +
              `(Δ ${fmtDelta(entry.delta, 6)}); route ${fmtRoute(entry.beforeRoute)} → ${fmtRoute(entry.afterRoute)}; ` +
              `goldIds [${fmtIdList(entry.goldIds)}]`,
          );
        }
      }
      lines.push("");
    }
  }
  if (!printedMultihop) {
    lines.push("_Neither `multihop_hidden_bridge` nor `musique_2wiki` was present in the paired dumps._");
    lines.push("");
  }

  if (report) {
    lines.push("## Receipt comparison (`tier-comparison.json`)");
    lines.push("");
    lines.push(
      `Metadata: scale ${report.metadata.scale.before ?? "—"} → ${report.metadata.scale.after ?? "—"} ` +
        `(same=${report.metadata.sameScale}); mock ${String(report.metadata.mock.before)} → ` +
        `${String(report.metadata.mock.after)} (same=${report.metadata.sameMock}); ` +
        `generatedAt ${report.metadata.generatedAt.before ?? "—"} → ${report.metadata.generatedAt.after ?? "—"}; ` +
        `executedAt ${report.metadata.executedAt.before ?? "—"} → ${report.metadata.executedAt.after ?? "—"}.`,
    );
    lines.push("");
    lines.push("### Frozen split-hash check");
    lines.push("");
    lines.push(
      report.splitHash.allMatch
        ? `All ${report.splitHash.suites.length} suite split hashes match.`
        : `Split-hash mismatch or missing hash on: ${report.splitHash.mismatched.join(", ") || "(none listed)"}.`,
    );
    lines.push("");
    lines.push("| Suite | Before split hash | After split hash | Match |");
    lines.push("|---|---|---|---|");
    for (const entry of report.splitHash.suites) {
      lines.push(
        `| ${entry.suite} | ${entry.before === null ? "—" : `\`${entry.before.slice(0, 16)}\``} | ` +
          `${entry.after === null ? "—" : `\`${entry.after.slice(0, 16)}\``} | ${entry.match ? "yes" : "NO"} |`,
      );
    }
    lines.push("");

    lines.push("### Composite comparison and per-suite contributions");
    lines.push("");
    lines.push("| Tier | 5-core before | 5-core after | Δ | All-suite before | All-suite after | Δ | Multi-hop block before | Multi-hop block after | Δ |");
    lines.push("|---|---|---|---|---|---|---|---|---|---|");
    for (const tier of report.tiers) {
      lines.push(
        `| **${tier.tier}** | ${fmtNumber(tier.macroComposite.before, 2)} | ${fmtNumber(tier.macroComposite.after, 2)} | ` +
          `${fmtDelta(tier.macroComposite.delta, 2)} | ${fmtNumber(tier.allSuitesComposite.before, 2)} | ` +
          `${fmtNumber(tier.allSuitesComposite.after, 2)} | ${fmtDelta(tier.allSuitesComposite.delta, 2)} | ` +
          `${fmtNumber(tier.multihopBlock.before, 2)} | ${fmtNumber(tier.multihopBlock.after, 2)} | ` +
          `${fmtDelta(tier.multihopBlock.delta, 2)} |`,
      );
    }
    lines.push("");
    lines.push(
      "| Tier | Suite | Before score | After score | Δ | In 5-core | 5-core contribution (pts) | All-suite contribution (pts) |",
    );
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const tier of report.tiers) {
      for (const entry of tier.compositeContribution) {
        lines.push(
          `| **${tier.tier}** | ${entry.suite} | ${fmtNumber(entry.beforeScore, 6)} | ` +
            `${fmtNumber(entry.afterScore, 6)} | ${fmtDelta(entry.delta, 6)} | ${entry.inCore ? "yes" : "no"} | ` +
            `${fmtDelta(entry.coreContributionPts, 4)} | ${fmtDelta(entry.allSuitesContributionPts, 4)} |`,
        );
      }
    }
    lines.push("");

    lines.push("### Graph richness diffs");
    lines.push("");
    lines.push("| Tier | Field | Before | After | Δ |");
    lines.push("|---|---|---|---|---|");
    for (const tier of report.tiers) {
      for (const diff of tier.graph) {
        if (diff.before === null && diff.after === null) continue;
        lines.push(
          `| **${tier.tier}** | ${diff.field} | ${diff.before === null ? "—" : String(diff.before)} | ` +
            `${diff.after === null ? "—" : String(diff.after)} | ${fmtDeltaAuto(diff.delta)} |`,
        );
      }
    }
    lines.push("");

    lines.push("### Enrichment, usage, latency & router diffs");
    lines.push("");
    lines.push("| Tier | Category | Field | Before | After | Δ |");
    lines.push("|---|---|---|---|---|---|");
    for (const tier of report.tiers) {
      const categories: Array<{ name: string; diffs: NumericDiff[] }> = [
        { name: "enrichment", diffs: tier.enrichment },
        { name: "usage", diffs: tier.usage },
        { name: "latency", diffs: tier.latency },
        { name: "router", diffs: tier.router },
      ];
      for (const category of categories) {
        for (const diff of category.diffs) {
          if (diff.before === null && diff.after === null) continue;
          lines.push(
            `| **${tier.tier}** | ${category.name} | ${diff.field} | ${diff.before === null ? "—" : String(diff.before)} | ` +
              `${diff.after === null ? "—" : String(diff.after)} | ${fmtDeltaAuto(diff.delta)} |`,
          );
        }
      }
    }
    lines.push("");
  }

  lines.push("## Notes");
  lines.push("");
  lines.push(
    "- External vs Cortex-authored classification: External = `musique_2wiki`, `beir_scifact`, `longmemeval`; " +
      "Cortex-authored = `crosslingual_semantic`, `graphrag_governance`, `multihop_hidden_bridge`, `crossdoc_synthesis`.",
  );
  lines.push(
    "- Discordant lists include every win (`after > before + 1e-6`) and loss (`after < before - 1e-6`), sorted by |Δ| descending.",
  );
  lines.push("- No machine paths are embedded in this report.");
  lines.push("");
  return lines.join("\n");
}

/* --------------------------------------------------------------------- CLI */

export interface ReconciliationCliOptions {
  beforeQueries: string;
  afterQueries: string;
  beforeReport?: string;
  afterReport?: string;
  out?: string;
  json: boolean;
}

export function parseReconciliationCliArgs(argv: readonly string[]): ReconciliationCliOptions {
  const values = new Map<string, string>();
  let json = false;
  const valueFlags = new Set([
    "--before-queries",
    "--after-queries",
    "--before-report",
    "--after-report",
    "--out",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (!valueFlags.has(arg)) {
      throw new Error(`Unknown argument "${arg}"`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Flag "${arg}" requires a value`);
    }
    values.set(arg, value);
    index += 1;
  }
  const beforeQueries = values.get("--before-queries");
  const afterQueries = values.get("--after-queries");
  if (!beforeQueries || !afterQueries) {
    throw new Error(
      "Usage: reconcile-history.ts --before-queries <p> --after-queries <p> " +
        "[--before-report <p>] [--after-report <p>] [--out <p>] [--json]",
    );
  }
  const result: ReconciliationCliOptions = {
    beforeQueries,
    afterQueries,
    json,
  };
  const beforeReport = values.get("--before-report");
  const afterReport = values.get("--after-report");
  const out = values.get("--out");
  if (beforeReport !== undefined) result.beforeReport = beforeReport;
  if (afterReport !== undefined) result.afterReport = afterReport;
  if (out !== undefined) result.out = out;
  return result;
}

function readJsonFile(path: string): unknown {
  const text = readFileSync(path, "utf8");
  return JSON.parse(text) as unknown;
}

function resolveOutPaths(out: string): { jsonPath: string; markdownPath: string } {
  if (out.endsWith(".json")) {
    return { jsonPath: out, markdownPath: out.replace(/\.json$/u, ".md") };
  }
  if (out.endsWith(".md")) {
    return { jsonPath: out.replace(/\.md$/u, ".json"), markdownPath: out };
  }
  return { jsonPath: `${out}.json`, markdownPath: `${out}.md` };
}

const MACHINE_PATH_PATTERN = /(?:^|[\s"'`(=])(?:\/(?:home|Users|root|tmp)\/|[A-Za-z]:\\)/mu;

export function runReconciliationCli(argv: readonly string[]): {
  result: ReconciliationResult;
  markdown: string;
  json: string;
  written?: { jsonPath: string; markdownPath: string };
} {
  const options = parseReconciliationCliArgs(argv);
  const beforeQueriesRaw = readJsonFile(options.beforeQueries);
  const afterQueriesRaw = readJsonFile(options.afterQueries);
  if (!Array.isArray(beforeQueriesRaw) || !Array.isArray(afterQueriesRaw)) {
    throw new Error("query dumps must be JSON arrays of QueryDumpRecord");
  }
  const queryDump = reconcileQueryDumps(
    beforeQueriesRaw as QueryDumpRecord[],
    afterQueriesRaw as QueryDumpRecord[],
  );
  const result: ReconciliationResult = { queryDump };
  if (options.beforeReport && options.afterReport) {
    const beforeReportRaw = readJsonFile(options.beforeReport) as ReconciliationReportInput;
    const afterReportRaw = readJsonFile(options.afterReport) as ReconciliationReportInput;
    result.reports = reconcileReports(beforeReportRaw, afterReportRaw);
  } else if (options.beforeReport || options.afterReport) {
    throw new Error("--before-report and --after-report must be supplied together");
  }
  const markdown = renderReconciliationMarkdown(result);
  const json = `${JSON.stringify(result, null, 2)}\n`;
  const leaks = [...new Set([...findLeaks(json), ...findLeaks(markdown)])];
  if (leaks.length > 0) {
    throw new Error(`Public-safety leak guard rejected output: ${leaks.join(", ")}`);
  }
  if (MACHINE_PATH_PATTERN.test(json) || MACHINE_PATH_PATTERN.test(markdown)) {
    throw new Error("Public-safety guard rejected a machine-specific path in the output");
  }
  let written: { jsonPath: string; markdownPath: string } | undefined;
  if (options.out) {
    const paths = resolveOutPaths(options.out);
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    mkdirSync(dirname(paths.markdownPath), { recursive: true });
    writeFileSync(paths.jsonPath, json, "utf8");
    writeFileSync(paths.markdownPath, markdown, "utf8");
    written = paths;
  }
  return written ? { result, markdown, json, written } : { result, markdown, json };
}

function main(): void {
  const argv = process.argv.slice(2);
  let json = false;
  const options = parseReconciliationCliArgs(argv);
  json = options.json;
  const output = runReconciliationCli(argv);
  if (json) {
    process.stdout.write(output.json);
  } else {
    process.stdout.write(output.markdown);
  }
}

if (import.meta.main) {
  main();
}
