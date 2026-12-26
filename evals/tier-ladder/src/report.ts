/**
 * Report model and renderers for the 4-tier ladder.
 *
 * The JSON file is the machine-readable source of truth; the Markdown file is a
 * thin rendering of it. Both are public-safe by construction: the report only
 * ever carries model *names*, suite ids, scores, timings and counters. A leak
 * guard scans the rendered output for URLs, IPv4 addresses, bearer tokens and
 * key-shaped strings before writing, so a future field cannot quietly smuggle a
 * private endpoint into a committed artifact.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Scale, SuiteId } from "./suites.ts";
import type { ExtendedSuiteId, SynthesisType } from "./suites-multihop.ts";

/** Any suite the Wave 28 ladder can run: five frozen core plus two additive. */
export type AnySuiteId = SuiteId | ExtendedSuiteId;

/**
 * The five frozen Wave 27 core suites.
 *
 * `TierReport.macroComposite` stays a mean over exactly these, so a Wave 28
 * `A/B/C/D` composite compares apples-to-apples against `W27F`
 * (`68.10 / 72.81 / 85.85 / 88.04`). The additive Wave 28 suites are reported
 * beside it as `allSuitesComposite` and as the multi-hop separation block.
 */
export const CORE_SUITE_IDS: readonly SuiteId[] = [
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
  "crosslingual_semantic",
  "graphrag_governance",
] as const;

/** Suites in the Tier C → Tier D separation block (`D vs C`). */
export const MULTIHOP_BLOCK_SUITE_IDS: readonly AnySuiteId[] = [
  "musique_2wiki",
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
] as const;

/**
 * The two suites Cortex authored for Wave 28. They are never presented as an
 * external vendor benchmark (WAVE28-SPEC §4 rule 2).
 */
export const CORTEX_AUTHORED_SUITE_IDS: readonly AnySuiteId[] = [
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
] as const;

/**
 * Display order for synthesis families. A label outside the four known shapes
 * sorts after them instead of being dropped, so a new family never disappears
 * from the rendered breakdown.
 */
export const SYNTHESIS_TYPE_ORDER: readonly SynthesisType[] = [
  "comparative",
  "causal_chain",
  "thematic_overview",
  "temporal_evolution",
] as const;

export interface UsageCounters {
  embedTexts: number;
  embedCacheHits: number;
  rerankCalls: number;
  llmCalls: number;
  llmInputTokens: number;
  llmOutputTokens: number;
  decomposerCalls: number;
  /** Real provider HTTP 4xx/5xx responses observed (I5 zero-error tracking). */
  providerErrors?: number;
  /** Online escalated Heavy Mode LLM calls (router escalations only). */
  heavyLlmCalls?: number;
  /** Offline SG²RAG semantic-gain assessment calls. */
  semanticGainCalls?: number;
}

/**
 * Tier D enrichment receipt for one tier (Wave 33B).
 *
 * Every rate carries its numerator and denominator so no derived number can be
 * read without the counts behind it: `chunksPerMinute` is
 * `processedChunks / enrichMs`, `outputTokensPerChunk` is
 * `outputTokens / processedChunks`, and `graphComplete` is
 * `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`.
 *
 * `skippedLowSignal` is the honest count of stub chunks the extractor never
 * paid a token for; they are terminal, never reported as enriched.
 */
export interface TierEnrichmentStats {
  /**
   * The pipeline that actually ran. Wave 33B retired the `full`/`fast` split, so
   * a current run always reports `"tier-d-unified"`; `legacyProfileFlag` records
   * the deprecated `--profile` spelling a caller passed (tolerated, no-op).
   */
  pipeline: string;
  legacyProfileFlag?: "full" | "fast";
  chunksPerCall: number;
  maxWindowChars: number;
  retireAutoScaffolding: boolean;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  enrichMs: number;
  /** `processedChunks * 60_000 / enrichMs` (0 when nothing was enriched). */
  chunksPerMinute: number;
  /** `outputTokens / processedChunks` (0 when no chunk was processed). */
  outputTokensPerChunk: number;
  totalChunks: number;
  processedChunks: number;
  skippedChunks: number;
  /** Stub chunks stamped `skipped_low_signal` at 0 LLM calls. */
  skippedLowSignal: number;
  skippedAlreadyEnriched: number;
  failedChunks: number;
  activeEvidence: number;
  enrichedEvidence: number;
  skippedLowSignalEvidence: number;
  graphComplete: boolean;
  /**
   * Wave 34: per-phase call receipts of the run that produced this tier.
   * Additive and optional — a run payload that predates the counters renders
   * "—" rather than a fabricated zero.
   */
  phaseCalls?: {
    extract: number;
    bisections: number;
    salvaged: number;
    semanticGainLlm: number;
    semanticGainDet: number;
    communities: number;
  };
  /**
   * Wave 36 (P0): prompt tokens served from a prefix/KV cache, summed over the
   * runs that reported it. Absent when no endpoint reported cache telemetry.
   */
  cachedInputTokens?: number;
  /** Wave 36: the zero-token efficiency ledger of the tier's enrichment runs. */
  efficiency?: {
    wireAnswers: number;
    legacyAnswers: number;
    wireRejected: number;
    quoteDropped: number;
    claimAlgebraLinks: number;
    joinKeyLinks: number;
    valueClaimsAdded: number;
  };
  /** Wave 36 (P0): observed wall-clock milliseconds per enrichment phase. */
  phaseWallMs?: {
    extract?: number;
    consolidate?: number;
    vectorize?: number;
    claimAlgebra?: number;
    joinKeys?: number;
    semanticGain?: number;
    communities?: number;
  };
}

export interface GraphRichness {
  entities: number;
  typedEntities: number;
  relations: number;
  typedRelations: number;
  beliefs: number;
  communitySummaries: number;
  /** Wave 28 L1: stored sentence-scoped subject mentions. */
  subjectMentions?: number;
  /** Wave 28 L6: semantic-gain edges between evidence chunks. */
  semanticGainEdges?: number;
  /** Wave 28 L3: passage hop-chain evidence links. */
  evidenceLinks?: number;
  /** Wave 28 L8: claim facets extracted for conformal evidence sizing. */
  claimFacets?: number;
}

/**
 * Wave 28 router telemetry for one tier: how many queries the zero-oracle
 * confidence router answered on the fast path, how many it escalated, the
 * latency of each side, and how many abstentions were honest.
 */
export interface RouterTierStats {
  routedFast: number;
  escalated: number;
  escalationRate: number;
  fastP50Ms: number;
  escalatedP50Ms: number;
  escalatedP95Ms: number;
  abstentions: number;
  beyondReachabilityAbstentions: number;
  /**
   * Median Tier C (`tier-c-embeddings`) latency over exactly the
   * `(suite, queryId)` set this tier answered on the fast path.
   *
   * Present only when a Tier C baseline ran beside this tier and at least one
   * fast query had a baseline counterpart. Comparing the fast path against
   * Tier C's *overall* p50 is a Simpson's-paradox trap: the router tends to
   * keep long queries fast and escalate short ones, so C's overall p50 can sit
   * on a completely different query mix.
   */
  matchedFastCP50Ms?: number;
  /** `fastP50Ms / matchedFastCP50Ms`; ~1.0 means the fast path costs nothing. */
  fastVsMatchedCRatio?: number;
}

/**
 * One suite's router attribution inside one tier.
 *
 * The counts come from the suite's `RouterRunAccumulator` (the same numbers the
 * tier-level fields are folded from, so the breakdown always sums to the
 * headline); `byReason` comes from the per-query `reasonCodes` the engine
 * stamped, which is the only place the *why* exists.
 */
export interface RouterSuiteAttribution {
  suite: string;
  routedFast: number;
  escalated: number;
  escalationRate: number;
  abstentions: number;
  /** Decision count this suite contributed (`routedFast + escalated`). */
  decisions: number;
  /** Reason code → number of this suite's queries the router stamped it on. */
  byReason: Record<string, number>;
}

/**
 * Additive router attribution carried beside the tier's `RouterTierStats`.
 *
 * Backwards-compatible by construction: `RouterTierStats` keeps every existing
 * field with the same meaning, and this only adds the breakdowns a receipt
 * reader needs to attribute escalation to a suite and to a reason code.
 */
export interface RouterAttribution {
  /** Per-suite breakdown, in suite execution order. */
  bySuite: RouterSuiteAttribution[];
  /** Union of every reason code, strongest first (deterministic tie-break). */
  byReason: Record<string, number>;
  /** Queries whose decision carried at least one reason code. */
  attributedDecisions: number;
}

/** `RouterTierStats` plus the additive attribution block. */
export type RouterTierAttribution = RouterTierStats & RouterAttribution;

/**
 * One query's latency sample, keyed by the identical `(suite, queryId)` pair the
 * ladder executes on every tier. Router telemetry may extend this shape; the
 * matched-baseline join only needs the identity and the latency.
 */
export interface QueryLatencySample {
  suite: string;
  queryId: string;
  latencyMs: number;
}

/** Nearest-rank percentile, identical to the ladder's own latency reporting. */
function nearestRank(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[index] ?? 0).toFixed(3));
}

/**
 * Median latency of `baseline` on exactly the queries in `fastQueries`.
 *
 * The join key is `(suite, queryId)`, so a query the router answered fast is
 * compared against the *same* query on the baseline tier — never against the
 * baseline's overall median, which is a different query mix. Returns
 * `undefined` when no fast query has a baseline counterpart instead of folding
 * a missing sample in as zero.
 */
export function matchedFastBaselineP50(
  fastQueries: readonly QueryLatencySample[],
  baseline: readonly QueryLatencySample[],
): number | undefined {
  if (fastQueries.length === 0 || baseline.length === 0) return undefined;
  const byKey = new Map<string, number>();
  for (const sample of baseline) {
    byKey.set(`${sample.suite}::${sample.queryId}`, sample.latencyMs);
  }
  const matched: number[] = [];
  for (const sample of fastQueries) {
    const latency = byKey.get(`${sample.suite}::${sample.queryId}`);
    if (latency !== undefined) matched.push(latency);
  }
  if (matched.length === 0) return undefined;
  return nearestRank(matched, 50);
}

/* ------------------------------------------- Wave 41 diagnostic helpers */

const SUPPORT_CONTEXT_BUDGETS = [512, 1024, 2048, 4096] as const;

/**
 * Coarse token estimate matching `packages/core/src/excerpt.ts`: four
 * characters per token, never less than one token.
 */
export function estimateContentTokens(content: string): number {
  return Math.max(1, Math.ceil(content.length / 4));
}

/**
 * Deterministic failure stage of one query's required support ids against the
 * ranked result list. Returns `undefined` when the query names no support id.
 */
export function supportStage(
  supportIds: readonly string[],
  ranked: readonly string[],
): SupportStage | undefined {
  if (supportIds.length === 0) return undefined;
  const top5 = new Set(ranked.slice(0, 5));
  const top10 = new Set(ranked.slice(0, 10));
  if (supportIds.every((id) => top5.has(id))) return "allInTop5";
  if (supportIds.every((id) => top10.has(id))) return "allInTop10NotTop5";
  return "missingFromTop10";
}

function emptyStageCounts(): SupportStageCounts {
  return { totalQueries: 0, allInTop5: 0, allInTop10NotTop5: 0, missingFromTop10: 0 };
}

function addStage(counts: SupportStageCounts, stage: SupportStage): void {
  counts.totalQueries += 1;
  if (stage === "allInTop5") counts.allInTop5 += 1;
  else if (stage === "allInTop10NotTop5") counts.allInTop10NotTop5 += 1;
  else counts.missingFromTop10 += 1;
}

/**
 * Fold per-query support samples into deterministic failure-stage counts,
 * a per-suite breakdown and the grounded-context budget coverage fractions.
 * Returns `undefined` when no sample carried any support id.
 */
export function summarizeSupportAttribution(
  samples: readonly SupportSample[],
): SupportAttributionSummary | undefined {
  const total = emptyStageCounts();
  const bySuite = new Map<string, SupportSuiteAttribution>();
  const budgetCounts: Record<string, number> = { "512": 0, "1024": 0, "2048": 0, "4096": 0 };
  let classified = 0;
  for (const sample of samples) {
    const stage = supportStage(sample.supportIds, sample.ranked);
    if (stage === undefined) continue;
    classified += 1;
    addStage(total, stage);
    let suite = bySuite.get(sample.suite);
    if (!suite) {
      suite = { suite: sample.suite, ...emptyStageCounts() };
      bySuite.set(sample.suite, suite);
    }
    addStage(suite, stage);

    // Grounded-context budget coverage over the returned (packed) supporting
    // excerpts: every required id must have been retrieved with non-empty
    // content, and the sum of `max(1, ceil(len / 4))` token estimates across
    // those contents must fit inside the budget. Missing and empty/whitespace
    // content is incomplete, never a "0-token complete" excerpt.
    const contentById = new Map<string, string>();
    for (const [index, id] of sample.ranked.entries()) {
      if (contentById.has(id)) continue;
      const content = sample.rankedContents?.[index];
      if (content !== undefined) contentById.set(id, content);
    }
    let complete = true;
    let tokens = 0;
    for (const id of sample.supportIds) {
      const content = contentById.get(id);
      if (content === undefined || content.trim().length === 0) {
        complete = false;
        break;
      }
      tokens += estimateContentTokens(content);
    }
    if (!complete) continue;
    for (const budget of SUPPORT_CONTEXT_BUDGETS) {
      if (tokens <= budget) budgetCounts[String(budget)] = (budgetCounts[String(budget)] ?? 0) + 1;
    }
  }
  if (classified === 0) return undefined;
  const fraction = (count: number): number => Number((count / classified).toFixed(4));
  return {
    ...total,
    bySuite: [...bySuite.values()],
    completeGroundedContextAtBudgets: {
      "512": fraction(budgetCounts["512"] ?? 0),
      "1024": fraction(budgetCounts["1024"] ?? 0),
      "2048": fraction(budgetCounts["2048"] ?? 0),
      "4096": fraction(budgetCounts["4096"] ?? 0),
    },
  };
}

export const PAIRED_BOOTSTRAP_SEED = 42;
export const PAIRED_BOOTSTRAP_RESAMPLES = 2000;
const PAIRED_DELTA_EPSILON = 1e-6;

/** Small deterministic PRNG (mulberry32) for the seeded paired bootstrap. */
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

/**
 * Exact two-sided sign test over non-tied pairs (binomial p = 0.5).
 *
 * Probabilities are summed in log-space with loop-computed log-factorials so
 * large-n cases stay exact and cannot underflow: `n = 2000` balanced used to
 * evaluate `0.5^2000 = 0` and return `0` instead of `1`.
 */
export function signTestTwoSided(wins: number, losses: number): number {
  const n = wins + losses;
  if (n === 0) return 1;
  if (wins === losses) return 1;
  const k = Math.min(wins, losses);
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
  // Trim the last log/exp rounding noise (e.g. 0.6249999999999999 -> 0.625)
  // while preserving 12 significant digits and tiny probabilities.
  return Number(Math.min(1, p).toPrecision(12));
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

interface PairedDeltaStats {
  n: number;
  wins: number;
  losses: number;
  ties: number;
  meanDelta: number;
  signTestP: number;
  ci95Delta: [number, number];
}

function pairedDeltaStats(
  deltas: readonly number[],
  seed: number,
  resamples: number,
): PairedDeltaStats {
  const n = deltas.length;
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let sum = 0;
  for (const delta of deltas) {
    sum += delta;
    if (delta > PAIRED_DELTA_EPSILON) wins += 1;
    else if (delta < -PAIRED_DELTA_EPSILON) losses += 1;
    else ties += 1;
  }
  const meanDelta = n === 0 ? 0 : sum / n;
  const signTestP = signTestTwoSided(wins, losses);
  let ci95Delta: [number, number] = [0, 0];
  if (n > 0 && resamples > 0) {
    const rng = mulberry32(seed);
    const means: number[] = new Array(resamples);
    for (let r = 0; r < resamples; r += 1) {
      let total = 0;
      for (let i = 0; i < n; i += 1) {
        const index = Math.min(n - 1, Math.floor(rng() * n));
        total += deltas[index] ?? 0;
      }
      means[r] = total / n;
    }
    means.sort((left, right) => left - right);
    ci95Delta = [
      Number(quantileSorted(means, 0.025).toFixed(6)),
      Number(quantileSorted(means, 0.975).toFixed(6)),
    ];
  } else if (n > 0) {
    ci95Delta = [Number(meanDelta.toFixed(6)), Number(meanDelta.toFixed(6))];
  }
  return {
    n,
    wins,
    losses,
    ties,
    meanDelta: Number(meanDelta.toFixed(6)),
    signTestP,
    ci95Delta,
  };
}

/**
 * Paired comparison of `candidate` (Tier D) against `baseline` (Tier C),
 * matched by `(suite, queryId)` in deterministic `(suite, queryId)` order.
 * Unmatched keys are ignored; returns `undefined` when nothing matches.
 */
export function summarizePairedComparison(
  baseline: readonly PairedQueryScore[],
  candidate: readonly PairedQueryScore[],
  options: { seed?: number; resamples?: number } = {},
): PairedComparisonSummary | undefined {
  const seed = options.seed ?? PAIRED_BOOTSTRAP_SEED;
  const resamples = options.resamples ?? PAIRED_BOOTSTRAP_RESAMPLES;
  const candidateByKey = new Map<string, number>();
  for (const sample of candidate) {
    candidateByKey.set(`${sample.suite}::${sample.queryId}`, sample.score);
  }
  const seen = new Set<string>();
  const matched: Array<{ suite: string; queryId: string; delta: number }> = [];
  for (const baselineSample of baseline) {
    const key = `${baselineSample.suite}::${baselineSample.queryId}`;
    if (seen.has(key)) continue;
    const candidateScore = candidateByKey.get(key);
    if (candidateScore === undefined) continue;
    if (!Number.isFinite(candidateScore) || !Number.isFinite(baselineSample.score)) continue;
    seen.add(key);
    matched.push({
      suite: baselineSample.suite,
      queryId: baselineSample.queryId,
      delta: candidateScore - baselineSample.score,
    });
  }
  if (matched.length === 0) return undefined;
  matched.sort(
    (left, right) =>
      left.suite.localeCompare(right.suite) || left.queryId.localeCompare(right.queryId),
  );
  const overall = pairedDeltaStats(
    matched.map((row) => row.delta),
    seed,
    resamples,
  );
  const deltaBySuite = new Map<string, number[]>();
  for (const row of matched) {
    const list = deltaBySuite.get(row.suite);
    if (list) list.push(row.delta);
    else deltaBySuite.set(row.suite, [row.delta]);
  }
  const bySuite: PairedSuiteComparison[] = [...deltaBySuite.entries()].map(
    ([suite, deltas]) => ({
      suite,
      ...pairedDeltaStats(deltas, seed, resamples),
    }),
  );
  return {
    ...overall,
    bootstrap: { seed, resamples },
    bySuite,
  };
}

/**
 * The Tier C → Tier D separation block: a composite over whichever of
 * `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` ran, plus
 * the delta and ratio against Tier C's identical block.
 */
export interface MultihopBlockStats {
  suites: string[];
  /** 0–100 block composite, same scale as `macroComposite`. */
  score: number;
  /** Percentage points versus Tier C's block (`100 * (tier - c)`). */
  deltaVsC?: number;
  /** `tier / c` on the [0,1] block mean; `0` when Tier C scored 0. */
  ratioVsC?: number;
}

export interface SuiteScore {
  suite: AnySuiteId;
  label: string;
  primaryMetric: string;
  score: number;
  queries: number;
  documents: number;
  metrics: Record<string, number>;
  extra?: Record<string, number>;
  /**
   * Wave 28: the same suite split by reasoning hop depth (`2hop`, `3hop`,
   * `4hop`). Attached for `musique_2wiki` (by required-passage count) and
   * `multihop_hidden_bridge` (by chain depth).
   */
  byHopDepth?: Record<
    string,
    { queries: number; score: number; allSupport5?: number; ndcg10?: number }
  >;
  /** Wave 28: `crossdoc_synthesis` split by synthesis family. */
  bySynthesisType?: Record<
    string,
    {
      queries: number;
      score: number;
      themeCoverage8: number;
      evidenceRecall8: number;
      nonRedundancy8: number;
    }
  >;
}

export interface SuiteDetail {
  suite: AnySuiteId;
  documents: number;
  queries: number;
  source: "cache" | "authored";
  splitHash: string;
  ingestMs: number;
  autoGraphMs: number;
  enrichMs: number;
  graph: GraphRichness;
  retractedEvidence: number;
  forbiddenHits: number;
  notes: string[];
}

/** Truthful execution mode of each neural-capable role (never a silent fallback). */
export interface TierEffectiveModes {
  embedder: "hash" | "remote" | "onnx";
  reranker: "cpu" | "gpu" | "onnx";
}

export interface TierMode {
  embedder: string;
  reranker: string;
  ingestModel: string | null;
  decomposer: string | null;
  concurrency: number;
  degraded: string[];
  mock: boolean;
  /** Observed role modes; additive so older receipts without it still parse. */
  effectiveModes?: TierEffectiveModes;
}

/**
 * Wave 41: missing-support failure-stage counts.
 *
 * Every query that names required/gold support ids (via `required` or the
 * relevance keys) lands in exactly one stage:
 *
 * - `allInTop5`: every required support id is in the returned top 5;
 * - `allInTop10NotTop5`: every required id is in the top 10, but not all in top 5;
 * - `missingFromTop10`: at least one required id fell outside the top 10.
 */
export type SupportStage = "allInTop5" | "allInTop10NotTop5" | "missingFromTop10";

export interface SupportStageCounts {
  totalQueries: number;
  allInTop5: number;
  allInTop10NotTop5: number;
  missingFromTop10: number;
}

export interface SupportSuiteAttribution extends SupportStageCounts {
  suite: string;
}

/**
 * Fraction of support queries whose required evidence contents fit inside
 * each estimated-token budget. Budgets evaluate the returned (packed)
 * supporting excerpts: a query only counts as complete at a budget when every
 * required support id was retrieved with non-empty content and the sum of
 * `max(1, ceil(content.length / 4))` over those contents is at most the budget.
 */
export interface SupportBudgetCoverage {
  "512": number;
  "1024": number;
  "2048": number;
  "4096": number;
}

export interface SupportAttributionSummary extends SupportStageCounts {
  bySuite: SupportSuiteAttribution[];
  completeGroundedContextAtBudgets: SupportBudgetCoverage;
}

/** One per-query input to `summarizeSupportAttribution`. */
export interface SupportSample {
  suite: string;
  /** Required support ids (from `required` or the relevance gold keys). */
  supportIds: readonly string[];
  /** Ranked retrieved ids, in order. */
  ranked: readonly string[];
  /** Retrieved content per ranked id, parallel to `ranked` (for budget coverage). */
  rankedContents?: readonly string[];
}

/** One matched per-query score used by the paired D-vs-C summary. */
export interface PairedQueryScore {
  suite: string;
  queryId: string;
  score: number;
}

export interface PairedSuiteComparison {
  suite: string;
  n: number;
  wins: number;
  losses: number;
  ties: number;
  meanDelta: number;
  signTestP: number;
  ci95Delta: [number, number];
}

/**
 * Wave 41: deterministic paired comparison of Tier D against Tier C over the
 * identical `(suite, queryId)` query set. `wins` means `D > C + 1e-6`, `losses`
 * means `D < C - 1e-6`, everything else is a tie. `signTestP` is the exact
 * two-sided sign test over non-tied pairs; `ci95Delta` is a seeded bootstrap
 * 95% confidence interval over the mean paired delta.
 */
export interface PairedComparisonSummary {
  n: number;
  wins: number;
  losses: number;
  ties: number;
  meanDelta: number;
  signTestP: number;
  ci95Delta: [number, number];
  bootstrap: { seed: number; resamples: number };
  bySuite: PairedSuiteComparison[];
}

export interface TierReport {
  id: string;
  tier: "A" | "B" | "C" | "D";
  label: string;
  lights: [string, string, string];
  description: string;
  mode: TierMode;
  suites: SuiteScore[];
  suiteDetail: SuiteDetail[];
  /** 0–100 mean over the five frozen core suites (W27F-comparable). */
  macroComposite: number;
  /** 0–100 mean over every executed suite, additive Wave 28 suites included. */
  allSuitesComposite?: number;
  /** Tier C → Tier D separation block over the multi-hop & synthesis suites. */
  multihopBlock?: MultihopBlockStats;
  /**
   * Wave 28 router escalation and abstention telemetry, plus the additive
   * per-suite / per-reason attribution. A run that predates the attribution
   * block still satisfies the narrower `RouterTierStats` arm.
   */
  routerStats?: RouterTierStats | RouterTierAttribution;
  /** Wave 33B: Tier D enrichment receipt (absent on tiers A–C). */
  enrichment?: TierEnrichmentStats;
  /** Wave 41: missing-support failure-stage attribution for this tier. */
  supportAttribution?: SupportAttributionSummary;
  /** Wave 41: paired per-query comparison against Tier C (Tier D, when C ran). */
  pairedVsC?: PairedComparisonSummary;
  deltaVsTierA: number;
  ingestMs: number;
  enrichMs: number;
  queryLatency: { p50Ms: number; p95Ms: number; count: number };
  graph: GraphRichness;
  usage: UsageCounters;
  forbiddenHits: number;
  documents: number;
  queries: number;
}

export interface SuiteManifest {
  id: AnySuiteId;
  label: string;
  primaryMetric: string;
  documents: number;
  queries: number;
  source: "cache" | "authored";
  splitHash: string;
}

export interface TierLadderReport {
  schema: "cortex-tier-ladder/1";
  generatedAt: string;
  /**
   * Wave 41: actual wall-clock UTC ISO timestamp of the live run. Omitted for
   * deterministic/mock runs unless explicitly requested, so `generatedAt` keeps
   * the deterministic engine clock that snapshots compare against.
   */
  executedAt?: string;
  scale: Scale;
  mock: boolean;
  outDir: string;
  suites: SuiteManifest[];
  tiers: TierReport[];
  cache: { vectors: number; embedTexts: number; embedCacheHits: number };
  mockStats: Record<string, number> | null;
  notes: string[];
}

export interface BuildReportInput {
  scale: Scale;
  mock: boolean;
  generatedAt: string;
  executedAt?: string;
  tiers: TierReport[];
  suites: SuiteManifest[];
  cache: { vectors: number; embedTexts: number; embedCacheHits: number };
  mockStats: Record<string, number> | null;
  notes: string[];
  outDir?: string;
}

/** Repo-relative label for the default output directory (never a machine path). */
export const RESULTS_RELATIVE = "evals/tier-ladder/results";

/** Map an absolute or relative output directory to a public-safe label. */
function publicOutDir(dir: string): string {
  const normalized = dir.replace(/\\/gu, "/");
  const marker = "/evals/tier-ladder/";
  const index = normalized.indexOf(marker);
  if (index >= 0) return normalized.slice(index + 1);
  if (normalized.startsWith("evals/tier-ladder/")) return normalized;
  return "custom-output-dir";
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

/** Suite score for one id, or `undefined` when this tier never ran it. */
function scoreOf(tier: TierReport, id: AnySuiteId): number | undefined {
  return tier.suites.find((suite) => suite.suite === id)?.score;
}

/**
 * Finalize the report: composite, delta versus Tier A, the Wave 28 separation
 * block, and the tier ordering A→D regardless of the requested run order.
 *
 * `macroComposite` is deliberately a mean over the five frozen *core* suites so
 * a Wave 28 composite is comparable to `W27F`; `allSuitesComposite` is the mean
 * over every executed suite and is the only place the two additive Wave 28
 * suites move the number.
 */
export function buildComparisonReport(input: BuildReportInput): TierLadderReport {
  const order: Record<string, number> = { A: 1, B: 2, C: 3, D: 4 };
  const tiers = [...input.tiers].sort((left, right) => (order[left.tier] ?? 9) - (order[right.tier] ?? 9));
  for (const tier of tiers) {
    const core = tier.suites.filter((suite) =>
      (CORE_SUITE_IDS as readonly string[]).includes(suite.suite),
    );
    // Falling back to every suite keeps an extended-only run meaningful instead
    // of reporting a 0 composite over an empty core selection.
    const basis = core.length > 0 ? core : tier.suites;
    tier.macroComposite = round2(100 * mean(basis.map((suite) => suite.score)));
    tier.allSuitesComposite = round2(100 * mean(tier.suites.map((suite) => suite.score)));
  }

  // The separation block: whichever of the three suites this tier actually ran.
  const blockScores = new Map<TierReport, number>();
  const blockSuites = new Map<TierReport, string[]>();
  for (const tier of tiers) {
    const selected: string[] = [];
    const fractions: number[] = [];
    for (const id of MULTIHOP_BLOCK_SUITE_IDS) {
      const score = scoreOf(tier, id);
      if (score === undefined) continue;
      selected.push(id);
      fractions.push(score);
    }
    if (selected.length === 0) continue;
    const blockMean = mean(fractions);
    blockScores.set(tier, blockMean);
    blockSuites.set(tier, selected);
    tier.multihopBlock = {
      suites: selected,
      score: round2(100 * blockMean),
    };
  }
  const baselineBlockTier = tiers.find((tier) => tier.tier === "C");
  const cBlock = baselineBlockTier === undefined ? undefined : blockScores.get(baselineBlockTier);
  for (const [tier, blockMean] of blockScores.entries()) {
    const stats = tier.multihopBlock;
    if (!stats) continue;
    if (cBlock === undefined) continue;
    stats.deltaVsC = round2(100 * (blockMean - cBlock));
    stats.ratioVsC = cBlock > 0 ? round3(blockMean / cBlock) : 0;
  }

  const baseline = tiers.find((tier) => tier.tier === "A");
  for (const tier of tiers) {
    tier.deltaVsTierA =
      baseline === undefined ? 0 : round2(tier.macroComposite - baseline.macroComposite);
  }
  return {
    schema: "cortex-tier-ladder/1",
    generatedAt: input.generatedAt,
    ...(input.executedAt !== undefined ? { executedAt: input.executedAt } : {}),
    scale: input.scale,
    mock: input.mock,
    outDir: publicOutDir(input.outDir ?? RESULTS_RELATIVE),
    suites: input.suites,
    tiers,
    cache: input.cache,
    mockStats: input.mockStats,
    notes: input.notes,
  };
}

/* --------------------------------------------------------------- leak guard */

const LEAK_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "url", pattern: /https?:\/\//iu },
  { name: "ws-url", pattern: /wss?:\/\//iu },
  { name: "ipv4", pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/u },
  { name: "bearer", pattern: /bearer\s+[A-Za-z0-9._-]{8,}/iu },
  { name: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{8,}/u },
  { name: "key-assignment", pattern: /\b(?:api[_-]?key|secret|password)\s*[:=]\s*\S+/iu },
];

/** Returns the leak class names found in `text` (empty = public-safe). */
export function findLeaks(text: string): string[] {
  const hits: string[] = [];
  for (const { name, pattern } of LEAK_PATTERNS) {
    if (pattern.test(text)) hits.push(name);
  }
  return hits;
}

/** Model labels are reduced to a bare name; never a URL, port or key. */
export function sanitizeModelLabel(label: string | null | undefined): string {
  if (!label) return "none";
  const trimmed = String(label).trim();
  const tail = trimmed.split(/[/\\]/u).filter(Boolean).pop() ?? trimmed;
  const cleaned = tail
    .replace(/^(https?|wss?):/iu, "")
    .replace(/^[a-z0-9.-]+:\d+\/?/iu, "")
    .replace(/sk-[A-Za-z0-9_-]+/gu, "redacted-key")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "unnamed-model";
}

/* ------------------------------------------------------------------ render */

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function points(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)} pts`;
}

function lightLine(tier: TierReport): string {
  return tier.lights.join(" ");
}

/** Optional integer cell: an absent additive count is a dash, never a fake 0. */
function optInt(value: number | undefined): string {
  return value === undefined ? "—" : String(value);
}

/** Optional fixed cell for the additive breakdown tables. */
function optFixed(value: number | undefined, digits: number): string {
  return value === undefined || !Number.isFinite(value) ? "—" : value.toFixed(digits);
}

function isCortexAuthoredSuite(id: string): boolean {
  return (CORTEX_AUTHORED_SUITE_IDS as readonly string[]).includes(id);
}

/** Index of a synthesis family in the canonical display order; unknown last. */
function synthesisOrder(type: string): number {
  const index = SYNTHESIS_TYPE_ORDER.indexOf(type as SynthesisType);
  return index === -1 ? SYNTHESIS_TYPE_ORDER.length : index;
}

const CORTEX_AUTHORED_NOTE =
  "`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).";

export function renderComparisonMarkdown(report: TierLadderReport): string {
  const lines: string[] = [];
  lines.push("# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder");
  lines.push("");
  const executedAt = report.executedAt ? ` · executed ${report.executedAt}` : "";
  lines.push(
    `${report.mock ? "Deterministic mock transport" : "Live model roles"} · scale \`${report.scale}\` · generated ${report.generatedAt}${executedAt}`,
  );
  lines.push("");
  lines.push(
    "All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.",
  );
  lines.push("");

  lines.push("## Headline matrix");
  lines.push("");
  lines.push(
    "| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const tier of report.tiers) {
    lines.push(
      `| **${tier.tier}** ${tier.label} | ${lightLine(tier)} | **${tier.macroComposite.toFixed(2)}** | ${tier.allSuitesComposite === undefined ? "—" : tier.allSuitesComposite.toFixed(2)} | ${points(tier.deltaVsTierA)} | ${tier.ingestMs.toFixed(0)} ms | ${tier.enrichMs.toFixed(0)} ms | ${tier.queryLatency.p50Ms.toFixed(1)} / ${tier.queryLatency.p95Ms.toFixed(1)} ms | ${tier.forbiddenHits} |`,
    );
  }
  lines.push("");

  lines.push("## Per-suite primary scores");
  lines.push("");
  const header = ["Tier", ...report.suites.map((suite) => suite.id)];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${header.map(() => "---").join(" | ")} |`);
  for (const tier of report.tiers) {
    const cells = report.suites.map((manifest) => {
      const score = tier.suites.find((suite) => suite.suite === manifest.id);
      return score ? score.score.toFixed(3) : "—";
    });
    lines.push(`| **${tier.tier}** | ${cells.join(" | ")} |`);
  }
  lines.push("");
  if (report.suites.some((suite) => isCortexAuthoredSuite(suite.id))) {
    lines.push(CORTEX_AUTHORED_NOTE);
    lines.push("");
  }
  lines.push(
    report.suites
      .map((suite) => {
        const attribution = isCortexAuthoredSuite(suite.id)
          ? " · Cortex-authored Wave 28 separation suite (not an external vendor claim)"
          : "";
        return `- \`${suite.id}\`: ${suite.primaryMetric} (${suite.queries} queries / ${suite.documents} docs, ${suite.source})${attribution}`;
      })
      .join("\n"),
  );
  lines.push("");

  lines.push("## Sub-metrics per tier");
  for (const tier of report.tiers) {
    lines.push("");
    lines.push(`### Tier ${tier.tier} — ${tier.label}`);
    lines.push("");
    lines.push(`Lights: ${lightLine(tier)}`);
    lines.push("");
    lines.push(
      `Roles: embedder \`${tier.mode.embedder}\` · reranker \`${tier.mode.reranker}\` · ingest \`${tier.mode.ingestModel ?? "off"}\` · decomposer \`${tier.mode.decomposer ?? "off"}\` · concurrency ${tier.mode.concurrency || "—"}`,
    );
    if (tier.mode.effectiveModes) {
      lines.push(
        `Effective modes: embedder \`${tier.mode.effectiveModes.embedder}\` · reranker \`${tier.mode.effectiveModes.reranker}\``,
      );
    }
    if (tier.mode.degraded.length > 0) {
      lines.push("");
      lines.push(`Degraded: ${tier.mode.degraded.map((entry) => `\`${entry}\``).join(", ")}`);
    }
    lines.push("");
    lines.push("| Suite | Primary | Score | Detail |");
    lines.push("|---|---|---|---|");
    for (const suite of tier.suites) {
      const detail = Object.entries(suite.metrics)
        .map(([key, value]) => `${key} ${pct(value)}`)
        .join(", ");
      lines.push(`| ${suite.suite} | ${suite.primaryMetric} | ${suite.score.toFixed(3)} | ${detail} |`);
    }
  }
  lines.push("");

  lines.push("## Multi-Hop & Synthesis Separation Block (D vs C)");
  lines.push("");
  lines.push(
    "Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.",
  );
  lines.push("");
  const blockTiers = report.tiers.filter((tier) => tier.multihopBlock !== undefined);
  if (blockTiers.length === 0) {
    lines.push("_No multi-hop block suites were executed._");
  } else {
    lines.push("| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |");
    lines.push("|---|---|---|---|---|");
    for (const tier of blockTiers) {
      const block = tier.multihopBlock;
      if (!block) continue;
      const delta = block.deltaVsC === undefined ? "—" : points(block.deltaVsC);
      const ratio = block.ratioVsC === undefined ? "—" : block.ratioVsC.toFixed(3);
      lines.push(
        `| **${tier.tier}** | ${block.suites.join(", ")} | ${block.score.toFixed(2)} | ${delta} | ${ratio} |`,
      );
    }
  }
  lines.push("");
  lines.push(CORTEX_AUTHORED_NOTE);
  lines.push("");

  lines.push("## Per-hop-depth breakdown (2/3/4-hop)");
  lines.push("");
  const hopRows: Array<{
    tier: string;
    suite: AnySuiteId;
    depth: string;
    depthValue: number;
    bucket: { queries: number; score: number; allSupport5?: number; ndcg10?: number };
  }> = [];
  for (const tier of report.tiers) {
    for (const suite of tier.suites) {
      for (const [depth, bucket] of Object.entries(suite.byHopDepth ?? {})) {
        hopRows.push({
          tier: tier.tier,
          suite: suite.suite,
          depth,
          depthValue: Number.parseInt(depth, 10) || Number.MAX_SAFE_INTEGER,
          bucket,
        });
      }
    }
  }
  if (hopRows.length === 0) {
    lines.push("_No hop-depth-labelled suites were executed._");
  } else {
    hopRows.sort(
      (left, right) =>
        (left.tier < right.tier ? -1 : left.tier > right.tier ? 1 : 0) ||
        left.suite.localeCompare(right.suite) ||
        left.depthValue - right.depthValue,
    );
    lines.push("| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const row of hopRows) {
      lines.push(
        `| **${row.tier}** | ${row.suite} | ${row.depth} | ${row.bucket.queries} | ${optFixed(row.bucket.score, 3)} | ${optFixed(row.bucket.allSupport5, 3)} | ${optFixed(row.bucket.ndcg10, 3)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Per-synthesis-type breakdown");
  lines.push("");
  const synthesisRows: Array<{
    tier: string;
    suite: AnySuiteId;
    type: string;
    bucket: {
      queries: number;
      score: number;
      themeCoverage8: number;
      evidenceRecall8: number;
      nonRedundancy8: number;
    };
  }> = [];
  for (const tier of report.tiers) {
    for (const suite of tier.suites) {
      for (const [type, bucket] of Object.entries(suite.bySynthesisType ?? {})) {
        synthesisRows.push({ tier: tier.tier, suite: suite.suite, type, bucket });
      }
    }
  }
  if (synthesisRows.length === 0) {
    lines.push("_No synthesis-type-labelled suites were executed._");
  } else {
    synthesisRows.sort(
      (left, right) =>
        (left.tier < right.tier ? -1 : left.tier > right.tier ? 1 : 0) ||
        left.suite.localeCompare(right.suite) ||
        synthesisOrder(left.type) - synthesisOrder(right.type) ||
        left.type.localeCompare(right.type),
    );
    lines.push(
      "| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |",
    );
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const row of synthesisRows) {
      lines.push(
        `| **${row.tier}** | ${row.suite} | ${row.type} | ${row.bucket.queries} | ${optFixed(row.bucket.score, 3)} | ${optFixed(row.bucket.themeCoverage8, 3)} | ${optFixed(row.bucket.evidenceRecall8, 3)} | ${optFixed(row.bucket.nonRedundancy8, 3)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Router escalation, fast vs escalated latency & abstentions");
  lines.push("");
  const routerTiers = report.tiers.filter((tier) => tier.routerStats !== undefined);
  if (routerTiers.length === 0) {
    lines.push("_The Wave 28 confidence router reported no telemetry on this run._");
  } else {
    lines.push(
      "| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |",
    );
    lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
    for (const tier of routerTiers) {
      const stats = tier.routerStats;
      if (!stats) continue;
      const matchedP50 =
        stats.matchedFastCP50Ms === undefined ? "—" : `${stats.matchedFastCP50Ms.toFixed(1)} ms`;
      const matchedRatio =
        stats.fastVsMatchedCRatio === undefined ? "—" : stats.fastVsMatchedCRatio.toFixed(3);
      lines.push(
        `| **${tier.tier}** | ${stats.routedFast} | ${stats.escalated} | ${pct(stats.escalationRate)} | ${stats.fastP50Ms.toFixed(1)} ms | ${matchedP50} | ${matchedRatio} | ${stats.escalatedP50Ms.toFixed(1)} ms | ${stats.escalatedP95Ms.toFixed(1)} ms | ${stats.abstentions} | ${stats.beyondReachabilityAbstentions} |`,
      );
    }
  }
  lines.push("");

  const enrichmentTiers = report.tiers.filter(
    (tier) => tier.enrichment !== undefined,
  );
  if (enrichmentTiers.length > 0) {
    lines.push("## Tier D enrichment receipts (per tier, with numerators and denominators)");
    lines.push("");
    lines.push(
      "`--profile fast|full` is a deprecated no-op: every Tier D run uses the single compact pipeline " +
        `(chunksPerCall / maxBatchChars / retireAutoScaffolding recorded below). ` +
        "`graphComplete` is `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`; " +
        "a `skipped_low_signal` stub is terminal but never counted as enriched.",
    );
    lines.push("");
    lines.push(
      "| Tier | Pipeline | chunksPerCall | maxWindowChars | retire scaffolding | Enrich wall-clock | LLM calls | Output tokens / chunk | Chunks / minute | skippedLowSignal | graphComplete |",
    );
    lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
    for (const tier of enrichmentTiers) {
      const stats = tier.enrichment;
      if (!stats) continue;
      const complete = stats.graphComplete ? "true" : "false";
      const legacy = stats.legacyProfileFlag ? ` (\`--profile ${stats.legacyProfileFlag}\` no-op)` : "";
      lines.push(
        `| **${tier.tier}** | ${stats.pipeline}${legacy} | ${stats.chunksPerCall} | ${stats.maxWindowChars} | ${stats.retireAutoScaffolding ? "on" : "off"} | ${(stats.enrichMs / 1000).toFixed(1)} s | ${stats.llmCalls} | ${stats.outputTokensPerChunk.toFixed(1)} | ${stats.chunksPerMinute.toFixed(1)} | ${stats.skippedLowSignal} | ${complete} (${stats.enrichedEvidence} enriched + ${stats.skippedLowSignalEvidence} skipped / ${stats.activeEvidence}) |`,
      );
    }
    lines.push("");
    lines.push(
      "| Tier | Chunks total | Processed | Skipped | Skipped low-signal | Skipped already-enriched | Failed | Input tokens | Output tokens |",
    );
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const tier of enrichmentTiers) {
      const stats = tier.enrichment;
      if (!stats) continue;
      lines.push(
        `| **${tier.tier}** | ${stats.totalChunks} | ${stats.processedChunks} | ${stats.skippedChunks} | ${stats.skippedLowSignal} | ${stats.skippedAlreadyEnriched} | ${stats.failedChunks} | ${stats.inputTokens} | ${stats.outputTokens} |`,
      );
    }
    lines.push("");

    const phaseTiers = enrichmentTiers.filter(
      (tier) => tier.enrichment?.phaseCalls !== undefined,
    );
    if (phaseTiers.length > 0) {
      lines.push("### Per-phase call receipts (Wave 34)");
      lines.push("");
      lines.push(
        "`bisections` counts batches split after a failed or partly salvaged answer, `salvaged` counts answers recovered from truncated JSON. " +
          "`SG²RAG deterministic pairs` is a CPU-work receipt (zero sockets), `SG²RAG LLM calls` the compact digest adjudication only.",
      );
      lines.push("");
      lines.push(
        "| Tier | Extraction calls | Bisections | Salvaged answers | SG²RAG LLM calls | SG²RAG deterministic pairs | Community calls |",
      );
      lines.push("|---|---|---|---|---|---|---|");
      for (const tier of phaseTiers) {
        const phaseCalls = tier.enrichment?.phaseCalls;
        if (phaseCalls === undefined) continue;
        lines.push(
          `| **${tier.tier}** | ${phaseCalls.extract} | ${phaseCalls.bisections} | ${phaseCalls.salvaged} | ${phaseCalls.semanticGainLlm} | ${phaseCalls.semanticGainDet} | ${phaseCalls.communities} |`,
        );
      }
      lines.push("");
    }

    /**
     * Wave 36 — the efficiency ledger row. Every number carries an explicit
     * "—" when the payload predates the counter, so a zero is only ever a
     * measured zero: `cached prompt tokens` is the provider's own
     * prefix-cache report, the link/claim counters are zero-socket work, and
     * the phase timings are `performance.now()` observations.
     */
    const efficiencyTiers = enrichmentTiers.filter(
      (tier) =>
        tier.enrichment?.efficiency !== undefined ||
        typeof tier.enrichment?.cachedInputTokens === "number" ||
        tier.enrichment?.phaseWallMs !== undefined,
    );
    if (efficiencyTiers.length > 0) {
      lines.push("### Wave 36 efficiency ledger (zero-token levers + cache telemetry)");
      lines.push("");
      lines.push(
        "`wire` answers use the indexed `cortex/extract-wire@1` form; `wire rejected` were demoted and retried; " +
          "`claim-algebra` / `join-key` links and `value claims` are zero-LLM work; `cached prompt tokens` is what the provider " +
          "served from its prefix cache (— when unreported). Phase timings are `performance.now()` observations.",
      );
      lines.push("");
      lines.push(
        "| Tier | Wire answers | Legacy answers | Wire rejected | Quotes dropped | Claim-algebra links | Join-key links | Value claims added | Cached prompt tokens | Extract ms | Consolidate ms | Vectorize ms | SG²RAG ms | Communities ms |",
      );
      lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
      for (const tier of efficiencyTiers) {
        const stats = tier.enrichment;
        if (stats === undefined) continue;
        const efficiency = stats.efficiency;
        const wall = stats.phaseWallMs;
        const opt = (value: number | undefined): string =>
          value === undefined ? "—" : String(Number(value.toFixed(1)));
        const optCount = (value: number | undefined): string =>
          value === undefined ? "—" : String(value);
        lines.push(
          `| **${tier.tier}** | ${optCount(efficiency?.wireAnswers)} | ${optCount(efficiency?.legacyAnswers)} | ${optCount(efficiency?.wireRejected)} | ${optCount(efficiency?.quoteDropped)} | ${optCount(efficiency?.claimAlgebraLinks)} | ${optCount(efficiency?.joinKeyLinks)} | ${optCount(efficiency?.valueClaimsAdded)} | ${optCount(stats.cachedInputTokens)} | ${opt(wall?.extract)} | ${opt(wall?.consolidate)} | ${opt(wall?.vectorize)} | ${opt(wall?.semanticGain)} | ${opt(wall?.communities)} |`,
        );
      }
      lines.push("");
    }
  }

  lines.push("## Enriched graph richness (all suites, per tier)");
  lines.push("");
  lines.push(
    "| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const tier of report.tiers) {
    lines.push(
      `| **${tier.tier}** | ${tier.graph.entities} | ${tier.graph.typedEntities} | ${tier.graph.relations} | ${tier.graph.typedRelations} | ${tier.graph.beliefs} | ${tier.graph.communitySummaries} | ${optInt(tier.graph.subjectMentions)} | ${optInt(tier.graph.semanticGainEdges)} | ${optInt(tier.graph.evidenceLinks)} | ${optInt(tier.graph.claimFacets)} |`,
    );
  }
  lines.push("");

  const supportTiers = report.tiers.filter(
    (tier) => tier.supportAttribution !== undefined,
  );
  if (supportTiers.length > 0) {
    lines.push("## Missing-support failure-stage attribution");
    lines.push("");
    lines.push(
      "Every query carrying required/gold support ids lands in one stage: `allInTop5` = all required ids in the top 5, `top10 not top5` = all required ids in the top 10 but not all in top 5, `missing from top10` = at least one required id outside the top 10. Context-fit is the fraction of support queries whose returned (packed) supporting excerpts are non-empty, cover every required id, and fit inside 512 / 1024 / 2048 / 4096 estimated tokens (`max(1, ceil(len/4))`).",
    );
    lines.push("");
    lines.push(
      "| Tier | Support queries | All in top 5 | Top10 not top5 | Missing from top10 | Context ≤512 | ≤1024 | ≤2048 | ≤4096 |",
    );
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const tier of supportTiers) {
      const stats = tier.supportAttribution;
      if (!stats) continue;
      const rate = (count: number): string =>
        pct(stats.totalQueries === 0 ? 0 : count / stats.totalQueries);
      const budgets = stats.completeGroundedContextAtBudgets;
      lines.push(
        `| **${tier.tier}** | ${stats.totalQueries} | ${stats.allInTop5} (${rate(stats.allInTop5)}) | ${stats.allInTop10NotTop5} (${rate(stats.allInTop10NotTop5)}) | ${stats.missingFromTop10} (${rate(stats.missingFromTop10)}) | ${pct(budgets["512"])} | ${pct(budgets["1024"])} | ${pct(budgets["2048"])} | ${pct(budgets["4096"])} |`,
      );
    }
    lines.push("");
    lines.push(
      "| Tier | Suite | Support queries | All in top 5 | Top10 not top5 | Missing from top10 |",
    );
    lines.push("|---|---|---|---|---|---|");
    for (const tier of supportTiers) {
      for (const suite of tier.supportAttribution?.bySuite ?? []) {
        lines.push(
          `| **${tier.tier}** | ${suite.suite} | ${suite.totalQueries} | ${suite.allInTop5} | ${suite.allInTop10NotTop5} | ${suite.missingFromTop10} |`,
        );
      }
    }
    lines.push("");
  }

  const pairedTiers = report.tiers.filter((tier) => tier.pairedVsC !== undefined);
  if (pairedTiers.length > 0) {
    lines.push("## Paired D vs C per-query comparison");
    lines.push("");
    lines.push(
      "Matched by `(suite, queryId)` on the identical frozen slices: `D wins` = D > C + 1e-6, `D losses` = D < C − 1e-6, everything else is a tie. `sign-test p` is the exact two-sided sign test over non-tied pairs; `bootstrap 95% CI` is seeded (seed 42, 2000 resamples) over the paired mean delta.",
    );
    lines.push("");
    lines.push(
      "| Tier | Matched n | D wins | D losses | Ties | Mean Δ | Sign-test p | Bootstrap 95% CI |",
    );
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const tier of pairedTiers) {
      const stats = tier.pairedVsC;
      if (!stats) continue;
      lines.push(
        `| **${tier.tier}** | ${stats.n} | ${stats.wins} | ${stats.losses} | ${stats.ties} | ${stats.meanDelta.toFixed(4)} | ${stats.signTestP.toFixed(4)} | [${stats.ci95Delta[0].toFixed(4)}, ${stats.ci95Delta[1].toFixed(4)}] |`,
      );
    }
    lines.push("");
    lines.push(
      "| Tier | Suite | Matched n | D wins | D losses | Ties | Mean Δ | Sign-test p | Bootstrap 95% CI |",
    );
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const tier of pairedTiers) {
      for (const suite of tier.pairedVsC?.bySuite ?? []) {
        lines.push(
          `| **${tier.tier}** | ${suite.suite} | ${suite.n} | ${suite.wins} | ${suite.losses} | ${suite.ties} | ${suite.meanDelta.toFixed(4)} | ${suite.signTestP.toFixed(4)} | [${suite.ci95Delta[0].toFixed(4)}, ${suite.ci95Delta[1].toFixed(4)}] |`,
        );
      }
    }
    lines.push("");
  }

  lines.push("## Model / token usage");
  lines.push("");
  lines.push(
    "| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const tier of report.tiers) {
    lines.push(
      `| **${tier.tier}** | ${tier.usage.embedTexts} | ${tier.usage.embedCacheHits} | ${tier.usage.rerankCalls} | ${tier.usage.llmCalls} | ${tier.usage.llmInputTokens} / ${tier.usage.llmOutputTokens} | ${tier.usage.decomposerCalls} | ${optInt(tier.usage.heavyLlmCalls)} | ${optInt(tier.usage.semanticGainCalls)} |`,
    );
  }
  lines.push("");

  lines.push("## Provider errors");
  lines.push("");
  lines.push(
    "I5 zero-error tracking: every non-OK HTTP status a configured provider role returns is counted here, so a run can prove it did not silently degrade through a 4xx/5xx.",
  );
  lines.push("");
  lines.push("| Tier | Provider errors |");
  lines.push("|---|---|");
  for (const tier of report.tiers) {
    lines.push(`| **${tier.tier}** | ${optInt(tier.usage.providerErrors)} |`);
  }
  lines.push("");

  lines.push("## Frozen slices (reproducibility receipt)");
  lines.push("");
  lines.push("| Suite | Docs | Queries | Source | Split hash |");
  lines.push("|---|---|---|---|---|");
  for (const suite of report.suites) {
    lines.push(
      `| ${suite.id} | ${suite.documents} | ${suite.queries} | ${suite.source} | \`${suite.splitHash.slice(0, 16)}\` |`,
    );
  }
  lines.push("");
  lines.push(
    `Run embedding cache: ${report.cache.vectors} unique vectors, ${report.cache.embedTexts} texts embedded, ${report.cache.embedCacheHits} cache hits.`,
  );
  if (report.mockStats) {
    lines.push("");
    lines.push(
      `Mock transport: ${report.mockStats.embeddings ?? 0} embed requests, ${report.mockStats.reranks ?? 0} rerank requests, ${report.mockStats.chats ?? 0} chat completions (${report.mockStats.extractions ?? 0} extractions, ${report.mockStats.summaries ?? 0} summaries, ${report.mockStats.decompositions ?? 0} decompositions).`,
    );
  }
  lines.push("");
  lines.push("## Notes");
  lines.push("");
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push("");
  return lines.join("\n");
}

export interface WrittenReport {
  outDir: string;
  jsonPath: string;
  markdownPath: string;
  leaks: string[];
}

/**
 * Write `tier-comparison.json` + `tier-comparison.md`. The JSON is serialized
 * first and scanned as text, so a leaked URL anywhere in the tree fails loudly
 * instead of being committed.
 */
export function writeComparisonReport(report: TierLadderReport, outDir: string): WrittenReport {
  mkdirSync(outDir, { recursive: true });
  const labeled = { ...report, outDir: publicOutDir(outDir) };
  const json = `${JSON.stringify(labeled, null, 2)}\n`;
  const markdown = renderComparisonMarkdown(labeled);
  const leaks = [...new Set([...findLeaks(json), ...findLeaks(markdown)])];
  const jsonPath = join(outDir, "tier-comparison.json");
  const markdownPath = join(outDir, "tier-comparison.md");
  writeFileSync(jsonPath, json, "utf8");
  writeFileSync(markdownPath, markdown, "utf8");
  return { outDir, jsonPath, markdownPath, leaks };
}
