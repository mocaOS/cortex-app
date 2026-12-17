/**
 * Multi-Scope Relevance & Tail-Latency Benchmark (`cortex/multi-scope-bench@1`).
 *
 * Measures the real behavior of default `"*"` multi-scope recall against a
 * single-scope pinned oracle across scope-count tiers and a Zipf-skewed corpus:
 *
 *  - a few large "noisy" scopes full of overlapping domain vocabulary, and
 *  - many small sparse "needle" scopes holding exact target facts.
 *
 * The benchmark is deterministic, offline and hermetic: in-memory SQLite, the
 * deterministic local embedder, generated Ed25519 principals and fixed corpus
 * construction. Only wall-clock latency naturally varies between runs.
 *
 * For every tier it measures:
 *  - oracle vs wildcard Recall@5 and retention (recall sliced at top-5),
 *  - wildcard MRR@10 and NDCG@10 (binary relevance over the requested top-10),
 *  - zero-LLM pre-screen hit rate (does the `> 6` scope pre-screen keep the
 *    sparse target scope inside `MULTI_SCOPE_MAX_ACTIVE = 8`?),
 *  - cross-scope leak count on explicit single-scope queries (must be 0),
 *  - wildcard latency percentiles (p50 / p95 / p99),
 *  - the aggregated `stats.phases` breakdown and whether the sum of the
 *    mutually exclusive phases exceeds the engine's own wall-clock
 *    `stats.elapsedMs`.
 *
 * The N = 20 tier also runs a source-filtered wildcard starvation probe through
 * `LocalCortexClient` (`scopeIds: "*"` + a small `sourcePrefix`), measuring
 * Recall@5 and the false `filtered_by_source` abstention rate.
 *
 * CLI:
 *   bun run evals/multi-scope-bench/src/bench.ts [--scale quick|standard|full] [--json]
 */

import {
  ALL_SCOPES_WILDCARD,
  CortexEngine,
  MULTI_SCOPE_MAX_ACTIVE,
  MULTI_SCOPE_PRESCREEN_THRESHOLD,
  generateKeypair,
  type PrincipalKeypair,
  type RecallItem,
  type RecallPhaseStats,
  type RecallResponse,
} from "@mocaos/cortex-core";
import { createLocalCortex, type LocalCortexClient } from "@mocaos/cortex-client";

export const MULTI_SCOPE_BENCH_SCHEMA = "cortex/multi-scope-bench@1" as const;
export const BENCH_SEED = 20261217;
/** Requested result depth for oracle/wildcard ranking (MRR@10 / NDCG@10). */
export const BENCH_K = 10;
/** Recall@k cutoff stays at 5, sliced from the returned top-10 ranking. */
export const BENCH_RECALL_AT = 5;
export const SOURCE_FILTER_TIER_SCOPE_COUNT = 20;
/** Every needle fact lives under this small source prefix for the probe. */
export const NEEDLE_SOURCE_PREFIX = "needle-source/";

export type BenchScale = "quick" | "standard" | "full";

export interface BenchScaleConfig {
  /** Scope counts to sweep (the engine always starts with `scope:private`). */
  readonly tiers: readonly number[];
  /** Queries run per tier (capped by the number of needle scopes). */
  readonly queriesPerTier: number;
  /** Distractor documents per noisy scope before Zipf weighting. */
  readonly docsPerNoisyScope: number;
}

export const BENCH_SCALE_CONFIGS: Record<BenchScale, BenchScaleConfig> = {
  quick: {
    tiers: [1, 6, 7, 20, 60],
    queriesPerTier: 6,
    docsPerNoisyScope: 24,
  },
  standard: {
    tiers: [1, 6, 7, 20, 60],
    queriesPerTier: 10,
    docsPerNoisyScope: 40,
  },
  full: {
    tiers: [1, 6, 7, 20, 60, 100],
    queriesPerTier: 12,
    docsPerNoisyScope: 50,
  },
};

export interface TierPhaseAverages {
  visibilityMs: number;
  ftsMs: number;
  vectorMs: number;
  pprMs: number;
  dbMs: number;
}

export interface MultiScopeTierResult {
  scopeCount: number;
  noisyScopeCount: number;
  needleScopeCount: number;
  documentCount: number;
  queryCount: number;
  /** Mean single-scope pinned oracle Recall@5. */
  oracleRecall5: number;
  /** Mean wildcard `"*"` Recall@5 (sliced at top-5 of the `k = 10` ranking). */
  wildcardRecall5: number;
  /** `wildcardRecall5 / oracleRecall5` (`0` when oracle recall is `0`). */
  recallRetentionRatio: number;
  /** Mean wildcard MRR@10 over the requested top-10 ranking. */
  wildcardMrr10: number;
  /** Mean wildcard binary-gain NDCG@10 over the returned top-k. */
  wildcardNdcg10: number;
  /** Fraction of queries whose target scope survived pre-screening. */
  prescreenHitRate: number;
  prescreenHitCount: number;
  /** Maximum `stats.scopesScreened` observed (0 when no pre-screen ran). */
  scopesScreenedMax: number;
  /** Maximum `scopesQueried.length` observed (bounded by 8 after pre-screen). */
  maxScopesQueried: number;
  /** Cross-scope leaks on explicit single-scope queries; must be `0`. */
  crossScopeLeakCount: number;
  /** Wildcard wall-clock latency percentiles (nearest-rank). */
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  /** Mean per-wildcard-query phase milliseconds from `stats.phases`. */
  phases: TierPhaseAverages;
  /**
   * Count of wildcard queries where the sum of the mutually exclusive
   * sequential phase fields in `stats.phases` exceeded the engine-reported
   * wall-clock `stats.elapsedMs`. Overlapping rollups (`dbMs`, `decryptMs`) and
   * the `pprMs` tail enclosed by `fusionMs` are excluded, matching Cortex's
   * own phase-accounting convention.
   */
  phaseSumExceedsElapsedCount: number;
}

export interface SourceFilterQueryDetail {
  queryId: string;
  hit: boolean;
  filteredBySource: boolean;
  returned: number;
  abstentionReason?: string;
}

export interface SourceFilterProbeResult {
  scopeCount: number;
  sourcePrefix: string;
  queries: number;
  hits: number;
  recall5: number;
  filteredBySourceCount: number;
  falseFilteredBySourceRate: number;
  perQuery: SourceFilterQueryDetail[];
}

export interface MultiScopeBenchTotals {
  queries: number;
  crossScopeLeakCount: number;
  phaseSumExceedsElapsedCount: number;
}

export interface MultiScopeBenchReport {
  schema: typeof MULTI_SCOPE_BENCH_SCHEMA;
  scale: BenchScale;
  seed: number;
  k: number;
  recallAt: number;
  prescreenThreshold: number;
  maxActiveScopes: number;
  tiers: MultiScopeTierResult[];
  sourceFilter: SourceFilterProbeResult;
  totals: MultiScopeBenchTotals;
}

const VOCABULARY: readonly string[] = [
  "ledger",
  "reconciliation",
  "budget",
  "cadence",
  "approval",
  "vendor",
  "schedule",
  "audit",
  "invoice",
  "policy",
  "contract",
  "renewal",
  "shipment",
  "inventory",
  "payroll",
  "headcount",
  "compliance",
  "milestone",
  "release",
  "incident",
  "capacity",
  "forecast",
  "roster",
  "escalation",
  "procurement",
  "logistics",
  "warehouse",
  "fulfillment",
  "settlement",
  "remittance",
  "treasury",
  "liquidity",
  "allocation",
  "retention",
  "onboarding",
  "training",
  "certification",
  "inspection",
  "maintenance",
  "deployment",
  "rollback",
  "monitoring",
  "alerting",
  "triage",
  "postmortem",
  "backlog",
  "sprint",
  "roadmap",
];

/**
 * Mutually exclusive sequential phase fields, matching Cortex's own
 * non-overlapping accounting in `packages/core/test/subsecond-recall-perf.test.ts`:
 * `dbMs` sums the SQL legs, `decryptMs` is a cumulative rollup, and `pprMs`
 * sits inside the `fusionMs` block. Summing only these fields detects genuine
 * accounting/concurrency anomalies instead of double-counting rollups.
 */
const NON_OVERLAPPING_PHASE_MS_FIELDS = [
  "visibilityMs",
  "embedMs",
  "ftsMs",
  "vectorMs",
  "contextMs",
  "tripleMs",
  "propositionLiftMs",
  "fusionMs",
  "rerankHttpMs",
  "chainScoringMs",
  "excerptMs",
] as const;

function round(value: number, digits = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

function vocabWord(index: number): string {
  const length = VOCABULARY.length;
  const normalized = ((index % length) + length) % length;
  return VOCABULARY[normalized] ?? "ledger";
}

function noisyScopeCountFor(scopeCount: number): number {
  if (scopeCount <= 1) return 0;
  if (scopeCount <= 7) return Math.min(2, scopeCount - 1);
  return Math.min(4, Math.max(2, Math.floor(scopeCount / 5)));
}

export interface BenchQueryPlan {
  queryId: string;
  query: string;
  topicWords: string[];
  token: string;
  targetIndex: number;
}

/**
 * Pure deterministic query-plan builder for one tier.
 *
 * Topic windows start at stride 4 over a 48-word vocabulary, so up to 12
 * queries (the `full`-scale maximum) get strictly unique 3-word topic strings
 * with zero collisions inside a tier. The unique answer token is kept out of
 * the query on purpose: pre-screening competition is about the shared domain
 * vocabulary, not a single rare query term.
 */
export function buildQueryPlans(scopeCount: number, queriesPerTier: number): BenchQueryPlan[] {
  const noisyCount = noisyScopeCountFor(scopeCount);
  const needleCount = scopeCount - noisyCount;
  const queryCount = Math.min(queriesPerTier, needleCount);
  const targetIndices: number[] = [];
  for (let index = 0; index < queryCount; index += 1) {
    const target = Math.min(
      needleCount - 1,
      Math.floor(((index + 1) * needleCount) / queryCount) - 1,
    );
    targetIndices.push(target);
  }
  return targetIndices.map((targetIndex, index) => {
    const topicWords = [
      vocabWord(index * 4),
      vocabWord(index * 4 + 1),
      vocabWord(index * 4 + 2),
    ];
    const token = `zephyrq${index}s${scopeCount}quartz`;
    return {
      queryId: `tier${scopeCount}-q${index}`,
      query: topicWords.join(" "),
      topicWords,
      token,
      targetIndex,
    };
  });
}

/**
 * Zipf-distributed noisy-scope document counts: rank 0 carries the largest
 * share, each following rank `1 / (rank + 1)`. Deterministic remainder
 * distribution keeps the total exact.
 */
function zipfNoisySizes(noisyCount: number, docsPerNoisyScope: number): number[] {
  if (noisyCount <= 0) return [];
  const total = docsPerNoisyScope * noisyCount;
  const weights = Array.from({ length: noisyCount }, (_, rank) => 1 / (rank + 1));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const sizes = weights.map((weight) =>
    Math.max(1, Math.floor((total * weight) / weightSum)),
  );
  let assigned = sizes.reduce((sum, size) => sum + size, 0);
  let cursor = 0;
  while (assigned < total) {
    const index = cursor % noisyCount;
    sizes[index] = (sizes[index] ?? 1) + 1;
    assigned += 1;
    cursor += 1;
  }
  while (assigned > total) {
    const index = sizes.findIndex((size) => size > 1);
    if (index < 0) break;
    sizes[index] = (sizes[index] ?? 1) - 1;
    assigned -= 1;
  }
  return sizes;
}

export function sumNonOverlappingPhaseMs(phases: RecallPhaseStats | undefined): number {
  if (!phases) return 0;
  let total = 0;
  for (const field of NON_OVERLAPPING_PHASE_MS_FIELDS) {
    const value = phases[field];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) total += value;
  }
  return total;
}

export function recallAtK(
  response: RecallResponse,
  expectedIds: readonly string[],
  k: number,
): number {
  const expected = new Set(expectedIds);
  if (expected.size === 0) return 0;
  const top = response.items.slice(0, k);
  const matched = new Set<string>();
  for (const item of top) {
    if (expected.has(item.id)) matched.add(item.id);
  }
  return Math.min(1, matched.size / expected.size);
}

function mrrAtK(response: RecallResponse, expectedIds: readonly string[], k: number): number {
  if (expectedIds.length === 0) return 0;
  const expected = new Set(expectedIds);
  const top = response.items.slice(0, k);
  for (let index = 0; index < top.length; index += 1) {
    const item = top[index];
    if (item && expected.has(item.id)) return 1 / (index + 1);
  }
  return 0;
}

function ndcgAtK(response: RecallResponse, expectedIds: readonly string[], k: number): number {
  const expected = new Set(expectedIds);
  if (expected.size === 0) return 0;
  const top = response.items.slice(0, k);
  let dcg = 0;
  const seen = new Set<string>();
  for (let index = 0; index < top.length; index += 1) {
    const item = top[index];
    if (item && expected.has(item.id) && !seen.has(item.id)) {
      seen.add(item.id);
      dcg += 1 / Math.log2(index + 2);
    }
  }
  let idcg = 0;
  const idealCount = Math.min(expected.size, k);
  for (let index = 0; index < idealCount; index += 1) idcg += 1 / Math.log2(index + 2);
  return idcg > 0 ? dcg / idcg : 0;
}

function hasExpectedId(items: readonly RecallItem[], expectedId: string): boolean {
  return items.some((item) => item.id === expectedId);
}

interface TierStore {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  client?: LocalCortexClient;
  close: () => void;
}

function createTierStore(scopeCount: number): TierStore {
  if (scopeCount === SOURCE_FILTER_TIER_SCOPE_COUNT) {
    const client = createLocalCortex({
      identityPath: false,
      dbPath: ":memory:",
      principalId: "human:multi-scope-bench",
      principalKind: "human",
    });
    return {
      engine: client.engine,
      signer: client.identity,
      client,
      close: () => client.close(),
    };
  }
  const engine = new CortexEngine();
  const signer = generateKeypair("human:multi-scope-bench", "human");
  engine.registerPrincipal(signer);
  return {
    engine,
    signer,
    close: () => engine.close(),
  };
}

interface PlannedQuery {
  queryId: string;
  query: string;
  targetScope: string;
  targetIndex: number;
  expectedItemId: string;
}

interface SeededTier {
  queries: PlannedQuery[];
  allScopes: string[];
  noisyScopes: string[];
  needleScopes: string[];
  documentCount: number;
}

interface QueryPlan extends BenchQueryPlan {
  targetScope: string;
}

async function recordDocument(
  store: TierStore,
  scopeId: string,
  content: string,
  sourceUri: string,
  sourceClass: string,
): Promise<string> {
  const record = await store.engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri,
      sourceClass,
      assertedBy: store.signer.principalId,
    },
    store.signer,
  );
  return record.id;
}

async function seedTier(
  store: TierStore,
  scopeCount: number,
  config: BenchScaleConfig,
): Promise<SeededTier> {
  const existing = store.engine.listScopes().map((scope) => scope.id);
  const privateScopeId = existing[0] ?? "scope:private";
  const noisyCount = noisyScopeCountFor(scopeCount);
  const needleCount = scopeCount - noisyCount;

  const noisyScopes: string[] = [];
  for (let rank = 0; rank < noisyCount; rank += 1) {
    const id = store.engine.createScope(
      { id: `scope:noisy-${rank}`, name: `noisy scope ${rank}`, kind: "team" },
      store.signer,
    ).id;
    noisyScopes.push(id);
  }

  const needleScopes: string[] = [privateScopeId];
  for (let index = 0; index < needleCount - 1; index += 1) {
    const id = store.engine.createScope(
      { id: `scope:needle-${index}`, name: `needle scope ${index}`, kind: "team" },
      store.signer,
    ).id;
    needleScopes.push(id);
  }

  const allScopes = store.engine.listScopes().map((scope) => scope.id);
  const plans: QueryPlan[] = buildQueryPlans(scopeCount, config.queriesPerTier).map(
    (plan) => {
      const targetScope = needleScopes[plan.targetIndex];
      if (!targetScope) {
        throw new Error(`tier ${scopeCount}: missing needle scope at index ${plan.targetIndex}`);
      }
      return { ...plan, targetScope };
    },
  );

  // Zipf-skewed noisy scopes: a few large distractor scopes sharing the
  // benchmark's domain vocabulary with every query.
  const topicPool = [...new Set(plans.flatMap((plan) => plan.topicWords))];
  const pool = topicPool.length > 0 ? topicPool : [vocabWord(0), vocabWord(1), vocabWord(2)];
  const noisySizes = zipfNoisySizes(noisyScopes.length, config.docsPerNoisyScope);
  let documentCount = 0;
  for (let rank = 0; rank < noisyScopes.length; rank += 1) {
    const scopeId = noisyScopes[rank];
    if (!scopeId) continue;
    const size = noisySizes[rank] ?? 1;
    for (let doc = 0; doc < size; doc += 1) {
      const picks = pool.slice();
      const content =
        `Routine ${picks.join(" ")} note for cycle ${rank}-${doc} ` +
        `in the ${rank === 0 ? "primary" : "regional"} workspace.`;
      await recordDocument(
        store,
        scopeId,
        content,
        `noise-source/scope-${rank}/doc-${doc}.md`,
        "distractor",
      );
      documentCount += 1;
    }
  }

  // Sparse needle scopes: every needle scope carries one fact; target scopes
  // carry the query's exact token, the rest carry unrelated filler tokens.
  const expectedByTargetIndex = new Map<number, string>();
  const planByTargetIndex = new Map<number, QueryPlan>();
  for (const plan of plans) planByTargetIndex.set(plan.targetIndex, plan);
  for (let index = 0; index < needleScopes.length; index += 1) {
    const scopeId = needleScopes[index];
    if (!scopeId) continue;
    const plan = planByTargetIndex.get(index);
    if (plan) {
      const sharedTerms = plan.topicWords.slice(0, 2).join(" ");
      const content =
        `The ${sharedTerms} procedure is documented in token ${plan.token}.`;
      const id = await recordDocument(
        store,
        scopeId,
        content,
        `${NEEDLE_SOURCE_PREFIX}fact-${scopeCount}-${index}.md`,
        "fact",
      );
      expectedByTargetIndex.set(index, id);
    } else {
      const fillerToken = `zephyrf${index}s${scopeCount}quartz`;
      const content = `Sparse ${pool.join(" ")} note records token ${fillerToken}.`;
      await recordDocument(
        store,
        scopeId,
        content,
        `filler-source/sparse-${scopeCount}-${index}.md`,
        "fact",
      );
    }
    documentCount += 1;
  }

  const queries: PlannedQuery[] = plans.map((plan) => {
    const expectedItemId = expectedByTargetIndex.get(plan.targetIndex);
    if (!expectedItemId) {
      throw new Error(`tier ${scopeCount}: target query ${plan.queryId} has no needle item`);
    }
    return {
      queryId: plan.queryId,
      query: plan.query,
      targetScope: plan.targetScope,
      targetIndex: plan.targetIndex,
      expectedItemId,
    };
  });

  return { queries, allScopes, noisyScopes, needleScopes, documentCount };
}

async function runSourceFilterProbe(
  client: LocalCortexClient,
  queries: readonly PlannedQuery[],
  scopeCount: number,
): Promise<SourceFilterProbeResult> {
  const perQuery: SourceFilterQueryDetail[] = [];
  for (const query of queries) {
    const response = await client.recall({
      scopeIds: ALL_SCOPES_WILDCARD,
      sourcePrefix: NEEDLE_SOURCE_PREFIX,
      query: query.query,
      k: BENCH_K,
    });
    const top = response.items.slice(0, BENCH_RECALL_AT);
    const hit = hasExpectedId(top, query.expectedItemId);
    const filteredBySource = response.abstentionReason === "filtered_by_source";
    perQuery.push({
      queryId: query.queryId,
      hit,
      filteredBySource,
      returned: response.items.length,
      ...(response.abstentionReason !== undefined
        ? { abstentionReason: response.abstentionReason }
        : {}),
    });
  }
  const total = perQuery.length;
  const hits = perQuery.filter((entry) => entry.hit).length;
  const filteredBySourceCount = perQuery.filter((entry) => entry.filteredBySource).length;
  return {
    scopeCount,
    sourcePrefix: NEEDLE_SOURCE_PREFIX,
    queries: total,
    hits,
    recall5: round(total > 0 ? hits / total : 0),
    filteredBySourceCount,
    falseFilteredBySourceRate: round(total > 0 ? filteredBySourceCount / total : 0),
    perQuery,
  };
}

interface TierRunOutcome {
  tier: MultiScopeTierResult;
  sourceFilter?: SourceFilterProbeResult;
}

async function runTier(
  scopeCount: number,
  config: BenchScaleConfig,
): Promise<TierRunOutcome> {
  const store = createTierStore(scopeCount);
  try {
    const seeded = await seedTier(store, scopeCount, config);
    const queries = seeded.queries;
    const queryCount = queries.length;
    const latencies: number[] = [];
    let oracleRecallSum = 0;
    let wildcardRecallSum = 0;
    let mrrSum = 0;
    let ndcgSum = 0;
    let prescreenHitCount = 0;
    let scopesScreenedMax = 0;
    let maxScopesQueried = 0;
    let crossScopeLeakCount = 0;
    let phaseSumExceedsElapsedCount = 0;
    const phaseTotals = {
      visibilityMs: 0,
      ftsMs: 0,
      vectorMs: 0,
      pprMs: 0,
      dbMs: 0,
    };

    for (const query of queries) {
      const oracle = await store.engine.recall({
        scopeId: query.targetScope,
        query: query.query,
        k: BENCH_K,
      });
      oracleRecallSum += recallAtK(oracle, [query.expectedItemId], BENCH_RECALL_AT);
      for (const item of oracle.items) {
        if (item.scopeId !== query.targetScope) crossScopeLeakCount += 1;
      }

      const wildcardStartedAt = performance.now();
      const wildcard = await store.engine.recall({
        scopeIds: ALL_SCOPES_WILDCARD,
        query: query.query,
        k: BENCH_K,
      });
      const wallMs = Math.max(0, performance.now() - wildcardStartedAt);
      latencies.push(wallMs);

      wildcardRecallSum += recallAtK(wildcard, [query.expectedItemId], BENCH_RECALL_AT);
      mrrSum += mrrAtK(wildcard, [query.expectedItemId], BENCH_K);
      ndcgSum += ndcgAtK(wildcard, [query.expectedItemId], BENCH_K);

      const queried = wildcard.scopesQueried ?? [];
      if (queried.includes(query.targetScope)) prescreenHitCount += 1;
      maxScopesQueried = Math.max(maxScopesQueried, queried.length);
      const screened = wildcard.stats.scopesScreened ?? 0;
      scopesScreenedMax = Math.max(scopesScreenedMax, screened);

      const phases = wildcard.stats.phases;
      phaseTotals.visibilityMs += phases?.visibilityMs ?? 0;
      phaseTotals.ftsMs += phases?.ftsMs ?? 0;
      phaseTotals.vectorMs += phases?.vectorMs ?? 0;
      phaseTotals.pprMs += phases?.pprMs ?? 0;
      phaseTotals.dbMs += phases?.dbMs ?? 0;
      const phaseSum = sumNonOverlappingPhaseMs(phases);
      const elapsedMs = wildcard.stats.elapsedMs;
      if (phaseSum > elapsedMs) phaseSumExceedsElapsedCount += 1;

      // Explicit single-scope decoy probe: pin another concrete scope and
      // assert zero cross-scope leakage plus absence of the target item.
      const decoyScope =
        seeded.noisyScopes.length > 0
          ? seeded.noisyScopes[0]
          : seeded.allScopes.find((scopeId) => scopeId !== query.targetScope);
      if (decoyScope !== undefined && decoyScope !== query.targetScope) {
        const decoy = await store.engine.recall({
          scopeId: decoyScope,
          query: query.query,
          k: BENCH_K,
        });
        for (const item of decoy.items) {
          if (item.scopeId !== decoyScope || item.id === query.expectedItemId) {
            crossScopeLeakCount += 1;
          }
        }
      }
    }

    const sortedLatencies = [...latencies].sort((a, b) => a - b);
    const oracleRecall5 = queryCount > 0 ? oracleRecallSum / queryCount : 0;
    const wildcardRecall5 = queryCount > 0 ? wildcardRecallSum / queryCount : 0;
    const tier: MultiScopeTierResult = {
      scopeCount,
      noisyScopeCount: seeded.noisyScopes.length,
      needleScopeCount: seeded.needleScopes.length,
      documentCount: seeded.documentCount,
      queryCount,
      oracleRecall5: round(oracleRecall5),
      wildcardRecall5: round(wildcardRecall5),
      recallRetentionRatio: round(
        oracleRecall5 > 0 ? wildcardRecall5 / oracleRecall5 : 0,
      ),
      wildcardMrr10: round(queryCount > 0 ? mrrSum / queryCount : 0),
      wildcardNdcg10: round(queryCount > 0 ? ndcgSum / queryCount : 0),
      prescreenHitRate: round(queryCount > 0 ? prescreenHitCount / queryCount : 0),
      prescreenHitCount,
      scopesScreenedMax,
      maxScopesQueried,
      crossScopeLeakCount,
      p50Ms: round(percentile(sortedLatencies, 50), 3),
      p95Ms: round(percentile(sortedLatencies, 95), 3),
      p99Ms: round(percentile(sortedLatencies, 99), 3),
      phases: {
        visibilityMs: round(queryCount > 0 ? phaseTotals.visibilityMs / queryCount : 0, 3),
        ftsMs: round(queryCount > 0 ? phaseTotals.ftsMs / queryCount : 0, 3),
        vectorMs: round(queryCount > 0 ? phaseTotals.vectorMs / queryCount : 0, 3),
        pprMs: round(queryCount > 0 ? phaseTotals.pprMs / queryCount : 0, 3),
        dbMs: round(queryCount > 0 ? phaseTotals.dbMs / queryCount : 0, 3),
      },
      phaseSumExceedsElapsedCount,
    };

    let sourceFilter: SourceFilterProbeResult | undefined;
    if (scopeCount === SOURCE_FILTER_TIER_SCOPE_COUNT) {
      if (!store.client) {
        throw new Error("20-scope tier must be backed by LocalCortexClient");
      }
      sourceFilter = await runSourceFilterProbe(store.client, queries, scopeCount);
    }

    return { tier, ...(sourceFilter !== undefined ? { sourceFilter } : {}) };
  } finally {
    store.close();
  }
}

export async function runMultiScopeBench(
  options: { scale?: BenchScale } = {},
): Promise<MultiScopeBenchReport> {
  const scale = options.scale ?? "quick";
  const config = BENCH_SCALE_CONFIGS[scale];
  if (!config) throw new Error(`unknown scale: ${String(scale)}`);

  const tiers: MultiScopeTierResult[] = [];
  let sourceFilter: SourceFilterProbeResult | undefined;
  for (const scopeCount of config.tiers) {
    const outcome = await runTier(scopeCount, config);
    tiers.push(outcome.tier);
    if (outcome.sourceFilter !== undefined) sourceFilter = outcome.sourceFilter;
  }
  if (sourceFilter === undefined) {
    throw new Error("bench config must include a 20-scope source-filter probe tier");
  }

  const totals: MultiScopeBenchTotals = {
    queries: tiers.reduce((sum, tier) => sum + tier.queryCount, 0),
    crossScopeLeakCount: tiers.reduce((sum, tier) => sum + tier.crossScopeLeakCount, 0),
    phaseSumExceedsElapsedCount: tiers.reduce(
      (sum, tier) => sum + tier.phaseSumExceedsElapsedCount,
      0,
    ),
  };

  return {
    schema: MULTI_SCOPE_BENCH_SCHEMA,
    scale,
    seed: BENCH_SEED,
    k: BENCH_K,
    recallAt: BENCH_RECALL_AT,
    prescreenThreshold: MULTI_SCOPE_PRESCREEN_THRESHOLD,
    maxActiveScopes: MULTI_SCOPE_MAX_ACTIVE,
    tiers,
    sourceFilter,
    totals,
  };
}

function formatNumber(value: number, digits: number): string {
  const formatted = value.toFixed(digits);
  return formatted.endsWith(`.${"0".repeat(digits)}`)
    ? formatted.slice(0, formatted.length - digits - 1)
    : formatted;
}

export function formatMultiScopeBenchMarkdown(report: MultiScopeBenchReport): string {
  const lines: string[] = [];
  lines.push(`# Multi-Scope Relevance & Tail-Latency Benchmark`);
  lines.push("");
  lines.push(`- schema: \`${report.schema}\``);
  lines.push(`- scale: \`${report.scale}\``);
  lines.push(
    `- seed: \`${report.seed}\` · k: \`${report.k}\` · recall@${report.recallAt}: top-${report.recallAt}`,
  );
  lines.push(
    `- pre-screen threshold: \`${report.prescreenThreshold}\` · max active scopes: \`${report.maxActiveScopes}\``,
  );
  lines.push("");
  lines.push(
    "| scopes | queries | oracle R@5 | wildcard R@5 | retention | MRR@10 | NDCG@10 | pre-screen hit | leaks | p50 ms | p95 ms | p99 ms |",
  );
  lines.push(
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const tier of report.tiers) {
    lines.push(
      `| ${tier.scopeCount} | ${tier.queryCount} | ${formatNumber(tier.oracleRecall5, 3)} | ` +
        `${formatNumber(tier.wildcardRecall5, 3)} | ${formatNumber(tier.recallRetentionRatio, 3)} | ` +
        `${formatNumber(tier.wildcardMrr10, 3)} | ${formatNumber(tier.wildcardNdcg10, 3)} | ` +
        `${formatNumber(tier.prescreenHitRate, 3)} | ${tier.crossScopeLeakCount} | ` +
        `${formatNumber(tier.p50Ms, 2)} | ${formatNumber(tier.p95Ms, 2)} | ${formatNumber(tier.p99Ms, 2)} |`,
    );
  }
  lines.push("");
  lines.push("## Phase breakdown (mean ms per wildcard query)");
  lines.push("");
  lines.push("| scopes | visibility ms | fts ms | vector ms | ppr ms | db ms | phase>elapsed |");
  lines.push("| ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const tier of report.tiers) {
    lines.push(
      `| ${tier.scopeCount} | ${formatNumber(tier.phases.visibilityMs, 2)} | ` +
        `${formatNumber(tier.phases.ftsMs, 2)} | ${formatNumber(tier.phases.vectorMs, 2)} | ` +
        `${formatNumber(tier.phases.pprMs, 2)} | ${formatNumber(tier.phases.dbMs, 2)} | ` +
        `${tier.phaseSumExceedsElapsedCount}/${tier.queryCount} |`,
    );
  }
  lines.push("");
  lines.push("## Source-filtered wildcard starvation probe");
  lines.push("");
  lines.push(
    `- scope count: \`${report.sourceFilter.scopeCount}\` · queries: \`${report.sourceFilter.queries}\` · ` +
      `recall@5: \`${formatNumber(report.sourceFilter.recall5, 3)}\` · ` +
      `false filtered_by_source rate: \`${formatNumber(report.sourceFilter.falseFilteredBySourceRate, 3)}\` ` +
      `(${report.sourceFilter.filteredBySourceCount}/${report.sourceFilter.queries})`,
  );
  lines.push("");
  lines.push(
    `Totals — queries: ${report.totals.queries}, cross-scope leaks: ${report.totals.crossScopeLeakCount}, ` +
      `phase sum > elapsed: ${report.totals.phaseSumExceedsElapsedCount}`,
  );
  lines.push("");
  return lines.join("\n");
}

function usage(): string {
  return [
    "Usage: bun run evals/multi-scope-bench/src/bench.ts [--scale quick|standard|full] [--json]",
    "",
    "  --scale <name>   quick (default), standard, or full (adds 100 scopes)",
    "  --json           emit the full JSON report instead of Markdown",
  ].join("\n");
}

export function parseBenchArgs(argv: readonly string[]): {
  scale: BenchScale;
  json: boolean;
  help: boolean;
} {
  let scale: BenchScale = "quick";
  let json = false;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--scale") {
      const value = argv[index + 1];
      if (value === undefined || !(value in BENCH_SCALE_CONFIGS)) {
        throw new Error(`invalid --scale value: ${String(value)}`);
      }
      scale = value as BenchScale;
      index += 1;
      continue;
    }
    if (arg.startsWith("--scale=")) {
      const value = arg.slice("--scale=".length);
      if (!(value in BENCH_SCALE_CONFIGS)) {
        throw new Error(`invalid --scale value: ${value}`);
      }
      scale = value as BenchScale;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return { scale, json, help };
}

async function main(argv: readonly string[]): Promise<void> {
  let parsed: { scale: BenchScale; json: boolean; help: boolean };
  try {
    parsed = parseBenchArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(`${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const report = await runMultiScopeBench({ scale: parsed.scale });
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatMultiScopeBenchMarkdown(report));
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
