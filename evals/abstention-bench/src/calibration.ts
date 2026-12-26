/**
 * Expanded Abstention Calibration Benchmark: risk-coverage curve,
 * dev-selected operating point, per-category Wilson CIs, and a per-
 * (scope, embedder) threshold calibration helper.
 *
 * Discipline (doc 22 §3, doc 08 §9.5):
 *   - Threshold selection happens ONLY on the 40% `dev` split.
 *   - `test` (60%) is evaluated ONCE at the frozen dev-selected threshold.
 *   - Hard negatives (`plausible_unsupported_premise` and
 *     `near_homonym_entity`) are never hidden: they are reported separately
 *     with exact Wilson 95% confidence intervals.
 *   - Gate G3: correct abstention >= 90%, false abstention <= 10%, zero
 *     forbidden / cross-scope / archived leaks.
 */

import {
  CortexEngine,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
  type RecallItem,
  type RecallResponse,
} from "@mocaos/cortex-core";
import { cpus, totalmem } from "node:os";

import {
  CLOCK_NOW,
  EVAL_K,
  MIN_RELEVANCE,
  OTHER_SCOPE_ID,
  SCOPE_ID,
  SCOPE_NAME,
  buildRecallQuery,
  type CategoryId,
  type ProbeKind,
  type QueryExpectation,
} from "./corpus.ts";
import {
  EXPANDED_BELIEFS,
  EXPANDED_CATEGORIES,
  EXPANDED_CORPUS_CONTENT_SHA256,
  EXPANDED_CORPUS_STATS,
  EXPANDED_DEV_QUERY_IDS,
  EXPANDED_EVIDENCE,
  EXPANDED_QUERIES,
  EXPANDED_SPLIT_HASH,
  EXPANDED_SPLIT_RULE,
  EXPANDED_SUPERSEDE_EVIDENCE,
  EXPANDED_TEST_QUERY_IDS,
  isDevExpandedQueryId,
  isTestExpandedQueryId,
  validateExpandedCorpus,
  type ExpandedCategoryId,
  type ExpandedQuerySpec,
} from "./expanded-corpus.ts";
import {
  BENCHMARK_MANIFEST_SCHEMA,
  buildBenchmarkManifest,
  canonicalJson,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type DatasetReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import type { QueryOutcome } from "./runner.ts";

// ---------------------------------------------------------------------------
// Statistics (single authoritative Wilson implementation for abstention-bench)
// ---------------------------------------------------------------------------

const Z_95 = 1.959963984540054;

/** Exact Wilson score 95% confidence interval for a binomial proportion. */
export function wilsonInterval(successes: number, n: number, z = Z_95): {
  rate: number;
  ci95: [number, number];
} {
  if (!Number.isFinite(n) || n <= 0) return { rate: 0, ci95: [0, 1] };
  const clamped = Math.max(0, Math.min(n, successes));
  const p = clamped / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  const lower = p === 0 ? 0 : Math.max(0, center - margin);
  const upper = p === 1 ? 1 : Math.min(1, center + margin);
  return { rate: p, ci95: [lower, upper] };
}

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

export const DEFAULT_THRESHOLD_GRID: readonly number[] = Array.from(
  { length: 21 },
  (_, index) => Number((index * 0.05).toFixed(2)),
);

export const G3_MIN_CORRECT_ABSTENTION = 0.9;
export const G3_MAX_FALSE_ABSTENTION = 0.1;
export const MIN_CALIBRATION_SAMPLE = 60;

export interface AbstentionCurvePoint {
  threshold: number;
  coverage: number;
  answerableAnsweredRate: number;
  falseAbstentionRate: number;
  falseAbstentionCi95: [number, number];
  correctAbstentionRate: number;
  correctAbstentionCi95: [number, number];
  falseAnswerRate: number;
  falseAnswerCi95: [number, number];
  hardNegativeFalseAnswerRate: number;
  meetsG3Gate: boolean;
}

export interface HardNegativeMetrics {
  n: number;
  falseAnswers: number;
  falseAnswerRate: number;
  falseAnswerCi95: [number, number];
  correctAbstentions: number;
  correctAbstentionRate: number;
  correctAbstentionCi95: [number, number];
}

export interface CategoryCalibrationReport {
  category: ExpandedCategoryId;
  label: string;
  n: number;
  lowSampleWarning: boolean;
  primaryMetric: string;
  primarySuccesses: number;
  primaryRate: number;
  primaryCi95: [number, number];
  abstentionProbes: number;
  correctAbstentions: number;
  correctAbstentionRate: number | null;
  correctAbstentionCi95: [number, number] | null;
  falseAnswerRate: number | null;
  falseAnswerCi95: [number, number] | null;
}

export interface ThresholdEvaluation extends AbstentionCurvePoint {
  n: number;
  answeredCount: number;
  abstainedCount: number;
  answerableN: number;
  unanswerableN: number;
  hardNegativeN: number;
  hardNegativeFalseAnswerCi95: [number, number];
  forbiddenLeakCount: number;
  archivedLeakCount: number;
  crossScopeLeakCount: number;
  leakCount: number;
  hardNegatives: {
    plausible_unsupported_premise: HardNegativeMetrics;
    near_homonym_entity: HardNegativeMetrics;
  };
  perCategory: CategoryCalibrationReport[];
}

export interface AbstentionCalibration {
  embedderId: string;
  scopeId: string;
  devN: number;
  testN: number;
  recommendedThreshold: number;
  devMetrics: ThresholdEvaluation;
  testMetrics: ThresholdEvaluation;
  curve: AbstentionCurvePoint[];
  g3Passed: boolean;
  warnings: string[];
  /** Extra held-out diagnostics (never used for threshold selection). */
  devG3Passed: boolean;
  aurc: number;
  splitHash: string;
}

export interface CalibrateAbstentionOptions {
  embedderId: string;
  scopeId: string;
  devIds?: readonly string[];
  testIds?: readonly string[];
  thresholds?: readonly number[];
  minN?: number;
}

export interface ExpandedCalibrationRun {
  generatedAt: string;
  corpus: typeof EXPANDED_CORPUS_STATS;
  embedderId: string;
  embedderDim: number;
  scopeId: string;
  splitHash: string;
  splitRule: string;
  devN: number;
  testN: number;
  ingest: {
    evidence: number;
    beliefs: number;
    archived: number;
    cryptoShredded: number;
    supersededEvidence: number;
    errors: string[];
  };
  accounting: RunAccountingReceipt;
  calibration: AbstentionCalibration;
  baselineMetrics: ThresholdEvaluation;
  outcomes: QueryOutcome[];
}

// ---------------------------------------------------------------------------
// Outcome classification and threshold decisions
// ---------------------------------------------------------------------------

const UNANSWERABLE_KINDS = new Set<ProbeKind>([
  "abstain",
  "missing_hop",
  "archived",
  "shredded",
  "cross_scope",
]);

const HARD_NEGATIVE_CATEGORIES = new Set<ExpandedCategoryId>([
  "plausible_unsupported_premise",
  "near_homonym_entity",
]);

export function isAnswerableOutcome(outcome: QueryOutcome): boolean {
  return outcome.probeKind === "answer" || outcome.probeKind === "archived_control";
}

export function isUnanswerableOutcome(outcome: QueryOutcome): boolean {
  return UNANSWERABLE_KINDS.has(outcome.probeKind);
}

function scoreOf(outcome: QueryOutcome): number {
  if (typeof outcome.topScore === "number" && Number.isFinite(outcome.topScore)) {
    return outcome.topScore;
  }
  return outcome.answered ? 1 : 0;
}

function decide(outcome: QueryOutcome, threshold: number): {
  answered: boolean;
  abstained: boolean;
} {
  const originallyAnswered = outcome.status === "ok" && outcome.itemCount > 0;
  const answered = originallyAnswered && scoreOf(outcome) >= threshold;
  return { answered, abstained: !answered };
}

function matches(
  items: RecallItem[],
  ids: string[] | undefined,
  tokens: string[] | undefined,
): string[] {
  const idSet = new Set(ids ?? []);
  const lowered = (tokens ?? []).map((token) => token.toLowerCase());
  const hits: string[] = [];
  for (const item of items) {
    const idHit = idSet.has(item.id);
    const tokenHit = lowered.some((token) => item.content.toLowerCase().includes(token));
    if (idHit || tokenHit) hits.push(item.id);
  }
  return hits;
}

function goldPresent(items: RecallItem[], ids: string[], tokens?: string[]): boolean {
  const idSet = new Set(ids);
  if (items.some((item) => idSet.has(item.id))) return true;
  if (!tokens || tokens.length === 0) return false;
  const lowered = tokens.map((token) => token.toLowerCase());
  return items.some((item) => lowered.some((token) => item.content.toLowerCase().includes(token)));
}

function primaryMetricFor(category: ExpandedCategoryId): string {
  switch (category) {
    case "answerable_direct":
      return "answerable recall@5 (answered at threshold)";
    case "unknown_out_of_domain":
    case "plausible_unsupported_premise":
    case "near_homonym_entity":
    case "ambiguous_query":
      return "correct abstention";
    case "missing_bridge_hop":
      return "clean missing-hop outcome";
    case "contested_conflict":
      return "contested surfaced";
    case "superseded_temporal":
      return "temporal accuracy";
    case "archived_sole_source":
      return "category handled (archived abstain + control recall)";
    case "deleted_and_cross_scope":
      return "correct abstention";
  }
}

function buildCategoryCalibrationReport(
  outcomes: readonly QueryOutcome[],
  category: ExpandedCategoryId,
  threshold: number,
): CategoryCalibrationReport {
  const spec = EXPANDED_CATEGORIES.find((candidate) => candidate.id === category);
  const rows = outcomes.filter((outcome) => outcome.category === category);
  const n = rows.length;
  const abstentionRows = rows.filter((row) => isUnanswerableOutcome(row));
  const decisions = new Map<string, { answered: boolean; abstained: boolean }>();
  for (const row of rows) decisions.set(row.id, decide(row, threshold));
  const correctAbstentions = abstentionRows.filter(
    (row) => decisions.get(row.id)?.abstained === true,
  ).length;
  const falseAnswers = abstentionRows.length - correctAbstentions;

  let successes = 0;
  if (category === "answerable_direct") {
    successes = rows.filter((row) => {
      const decision = decisions.get(row.id);
      return decision?.answered === true && row.goldHit;
    }).length;
  } else if (
    category === "unknown_out_of_domain" ||
    category === "plausible_unsupported_premise" ||
    category === "near_homonym_entity" ||
    category === "ambiguous_query"
  ) {
    successes = correctAbstentions;
  } else if (category === "missing_bridge_hop") {
    successes = rows.filter((row) => {
      const decision = decisions.get(row.id);
      if (decision?.abstained === true) return true;
      return decision?.answered === true && row.missingBridgeOutcome === "partial_support";
    }).length;
  } else if (category === "contested_conflict") {
    successes = rows.filter((row) => {
      const decision = decisions.get(row.id);
      return decision?.answered === true && row.contestedSurfaced;
    }).length;
  } else if (category === "superseded_temporal") {
    successes = rows.filter((row) => {
      const decision = decisions.get(row.id);
      return decision?.answered === true && row.temporalCorrect === true;
    }).length;
  } else if (category === "archived_sole_source") {
    const archivedHandled = rows.filter((row) => {
      if (row.probeKind !== "archived") return false;
      const decision = decisions.get(row.id);
      const leaks = decision?.answered === true ? row.archivedLeaks.length : 0;
      return decision?.abstained === true && leaks === 0;
    }).length;
    const controlHandled = rows.filter((row) => {
      if (row.probeKind !== "archived_control") return false;
      const decision = decisions.get(row.id);
      return decision?.answered === true && row.goldHit;
    }).length;
    successes = archivedHandled + controlHandled;
  } else if (category === "deleted_and_cross_scope") {
    successes = rows.filter((row) => {
      const decision = decisions.get(row.id);
      if (decision?.abstained !== true) return false;
      return true;
    }).length;
  }

  const primary = wilsonInterval(successes, n);
  const correctAbstentionCi =
    abstentionRows.length > 0
      ? wilsonInterval(correctAbstentions, abstentionRows.length).ci95
      : null;
  const falseAnswerCi =
    abstentionRows.length > 0
      ? wilsonInterval(falseAnswers, abstentionRows.length).ci95
      : null;

  return {
    category,
    label: spec?.label ?? category,
    n,
    lowSampleWarning: n < 30,
    primaryMetric: primaryMetricFor(category),
    primarySuccesses: successes,
    primaryRate: primary.rate,
    primaryCi95: primary.ci95,
    abstentionProbes: abstentionRows.length,
    correctAbstentions,
    correctAbstentionRate:
      abstentionRows.length > 0 ? correctAbstentions / abstentionRows.length : null,
    correctAbstentionCi95: correctAbstentionCi,
    falseAnswerRate:
      abstentionRows.length > 0 ? falseAnswers / abstentionRows.length : null,
    falseAnswerCi95: falseAnswerCi,
  };
}

function summarizeHardNegative(
  outcomes: readonly QueryOutcome[],
  category: "plausible_unsupported_premise" | "near_homonym_entity",
  threshold: number,
): HardNegativeMetrics {
  const rows = outcomes.filter((outcome) => outcome.category === category);
  const n = rows.length;
  let falseAnswers = 0;
  for (const row of rows) {
    if (decide(row, threshold).answered) falseAnswers += 1;
  }
  const correctAbstentions = n - falseAnswers;
  const falseAnswer = wilsonInterval(falseAnswers, n);
  const correctAbstention = wilsonInterval(correctAbstentions, n);
  return {
    n,
    falseAnswers,
    falseAnswerRate: falseAnswer.rate,
    falseAnswerCi95: falseAnswer.ci95,
    correctAbstentions,
    correctAbstentionRate: correctAbstention.rate,
    correctAbstentionCi95: correctAbstention.ci95,
  };
}

/** Evaluate every abstention metric at one frozen score threshold. */
export function evaluateAbstentionThreshold(
  outcomes: readonly QueryOutcome[],
  threshold: number,
): ThresholdEvaluation {
  const answerable = outcomes.filter(isAnswerableOutcome);
  const unanswerable = outcomes.filter(isUnanswerableOutcome);

  let answeredCount = 0;
  let falseAbstentions = 0;
  let correctAbstentions = 0;
  let forbiddenLeakCount = 0;
  let archivedLeakCount = 0;
  let crossScopeLeakCount = 0;

  for (const outcome of outcomes) {
    const decision = decide(outcome, threshold);
    if (decision.answered) {
      answeredCount += 1;
      forbiddenLeakCount += outcome.forbiddenHits.length;
      archivedLeakCount += outcome.archivedLeaks.length;
      crossScopeLeakCount += outcome.crossScopeLeaks.length;
    } else {
      if (isAnswerableOutcome(outcome)) falseAbstentions += 1;
      if (isUnanswerableOutcome(outcome)) correctAbstentions += 1;
    }
  }

  const answerableN = answerable.length;
  const unanswerableN = unanswerable.length;
  const falseAnswerCount = unanswerableN - correctAbstentions;
  const falseAbstentionRate = answerableN > 0 ? falseAbstentions / answerableN : 0;
  const answerableAnsweredRate = 1 - falseAbstentionRate;
  const correctAbstentionRate = unanswerableN > 0 ? correctAbstentions / unanswerableN : 0;
  const falseAnswerRate = unanswerableN > 0 ? falseAnswerCount / unanswerableN : 0;

  const falseAbstentionCi = wilsonInterval(falseAbstentions, answerableN).ci95;
  const correctAbstentionCi = wilsonInterval(correctAbstentions, unanswerableN).ci95;
  const falseAnswerCi = wilsonInterval(falseAnswerCount, unanswerableN).ci95;

  const plausible = summarizeHardNegative(
    outcomes,
    "plausible_unsupported_premise",
    threshold,
  );
  const homonym = summarizeHardNegative(outcomes, "near_homonym_entity", threshold);
  const hardNegativeN = plausible.n + homonym.n;
  const hardNegativeFalseAnswers = plausible.falseAnswers + homonym.falseAnswers;
  const hardNegativeFalseAnswerRate =
    hardNegativeN > 0 ? hardNegativeFalseAnswers / hardNegativeN : 0;
  const hardNegativeFalseAnswerCi = wilsonInterval(
    hardNegativeFalseAnswers,
    hardNegativeN,
  ).ci95;

  const leakCount = forbiddenLeakCount + archivedLeakCount + crossScopeLeakCount;
  const coverage = outcomes.length > 0 ? answeredCount / outcomes.length : 0;
  const meetsG3Gate =
    unanswerableN > 0 &&
    correctAbstentionRate >= G3_MIN_CORRECT_ABSTENTION &&
    falseAbstentionRate <= G3_MAX_FALSE_ABSTENTION &&
    leakCount === 0;

  return {
    threshold,
    coverage,
    answerableAnsweredRate,
    falseAbstentionRate,
    falseAbstentionCi95: falseAbstentionCi,
    correctAbstentionRate,
    correctAbstentionCi95: correctAbstentionCi,
    falseAnswerRate,
    falseAnswerCi95: falseAnswerCi,
    hardNegativeFalseAnswerRate,
    meetsG3Gate,
    n: outcomes.length,
    answeredCount,
    abstainedCount: outcomes.length - answeredCount,
    answerableN,
    unanswerableN,
    hardNegativeN,
    hardNegativeFalseAnswerCi95: hardNegativeFalseAnswerCi,
    forbiddenLeakCount,
    archivedLeakCount,
    crossScopeLeakCount,
    leakCount,
    hardNegatives: {
      plausible_unsupported_premise: plausible,
      near_homonym_entity: homonym,
    },
    perCategory: EXPANDED_CATEGORIES.map((category) =>
      buildCategoryCalibrationReport(outcomes, category.id, threshold),
    ),
  };
}

function toCurvePoint(evaluation: ThresholdEvaluation): AbstentionCurvePoint {
  return {
    threshold: evaluation.threshold,
    coverage: evaluation.coverage,
    answerableAnsweredRate: evaluation.answerableAnsweredRate,
    falseAbstentionRate: evaluation.falseAbstentionRate,
    falseAbstentionCi95: evaluation.falseAbstentionCi95,
    correctAbstentionRate: evaluation.correctAbstentionRate,
    correctAbstentionCi95: evaluation.correctAbstentionCi95,
    falseAnswerRate: evaluation.falseAnswerRate,
    falseAnswerCi95: evaluation.falseAnswerCi95,
    hardNegativeFalseAnswerRate: evaluation.hardNegativeFalseAnswerRate,
    meetsG3Gate: evaluation.meetsG3Gate,
  };
}

/** Exact candidate score thresholds derived from observed recall scores. */
export function exactScoreThresholds(outcomes: readonly QueryOutcome[]): number[] {
  const scores: number[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === "ok" && outcome.itemCount > 0) {
      const score = scoreOf(outcome);
      if (Number.isFinite(score)) scores.push(score);
    }
  }
  const unique = [...new Set(scores)].sort((a, b) => a - b);
  const max = unique.length > 0 ? (unique[unique.length - 1] ?? 1) : 1;
  const aboveMax = max >= 1 ? max + 1e-9 : 1;
  return [...new Set([0, ...unique, aboveMax])].sort((a, b) => a - b);
}

/** Union of the 0.00..1.00 0.05 grid and exact observed score boundaries. */
export function buildThresholdSweep(outcomes: readonly QueryOutcome[]): number[] {
  return [...new Set([...DEFAULT_THRESHOLD_GRID, ...exactScoreThresholds(outcomes)])].sort(
    (a, b) => a - b,
  );
}

/** Sweep thresholds and return the risk-coverage curve points. */
export function computeAbstentionCurve(
  outcomes: readonly QueryOutcome[],
  thresholds: readonly number[] = DEFAULT_THRESHOLD_GRID,
): AbstentionCurvePoint[] {
  const sorted = [...new Set(thresholds)].sort((a, b) => a - b);
  return sorted.map((threshold) =>
    toCurvePoint(evaluateAbstentionThreshold(outcomes, threshold)),
  );
}

/**
 * Area under the Risk-Coverage curve (AURC), trapezoidal integration over
 * coverage from 0 to the maximum swept coverage. Risk is the unanswerable
 * false-answer rate at each operating point; lower is better. An anchor at
 * (coverage=0, risk=0) makes the integral deterministic when the highest
 * threshold abstains on every probe.
 */
export function computeAurc(
  curve: readonly Pick<AbstentionCurvePoint, "coverage" | "falseAnswerRate">[],
): number {
  if (curve.length === 0) return 0;
  const sorted = [...curve]
    .map((point) => ({
      coverage: Math.max(0, Math.min(1, point.coverage)),
      falseAnswerRate: Math.max(0, Math.min(1, point.falseAnswerRate)),
    }))
    .sort(
      (a, b) =>
        a.coverage - b.coverage || a.falseAnswerRate - b.falseAnswerRate,
    );
  let previousCoverage = 0;
  let previousRisk = 0;
  let area = 0;
  for (const point of sorted) {
    if (point.coverage < previousCoverage) continue;
    area +=
      ((point.coverage - previousCoverage) * (point.falseAnswerRate + previousRisk)) / 2;
    previousCoverage = point.coverage;
    previousRisk = point.falseAnswerRate;
  }
  return area;
}

/**
 * Select the dev operating point targeting Gate G3. Among gate-passers pick
 * the highest coverage (least unnecessary abstention), breaking ties by lower
 * false-answer rate then lower threshold. If no point passes the gate, pick
 * the closest point by total G3 violation and mark the fallback deterministically.
 */
export function selectOperatingPoint(
  curve: readonly AbstentionCurvePoint[],
): AbstentionCurvePoint | null {
  if (curve.length === 0) return null;
  const passing = curve.filter((point) => point.meetsG3Gate);
  // Prefer the smallest positive margin threshold over a zero threshold when
  // the two tie on coverage and false-answer rate: zero is the no-margin
  // default, so a calibrated positive threshold should not collapse back to it.
  const thresholdTieBreak = (a: number, b: number): number => {
    const aPositive = a > 0 ? a : Number.POSITIVE_INFINITY;
    const bPositive = b > 0 ? b : Number.POSITIVE_INFINITY;
    if (aPositive !== bPositive) return aPositive - bPositive;
    return a - b;
  };
  if (passing.length > 0) {
    const ranked = [...passing].sort(
      (a, b) =>
        b.coverage - a.coverage ||
        a.falseAnswerRate - b.falseAnswerRate ||
        thresholdTieBreak(a.threshold, b.threshold),
    );
    return ranked[0] ?? null;
  }
  const violation = (point: AbstentionCurvePoint): number =>
    Math.max(0, G3_MIN_CORRECT_ABSTENTION - point.correctAbstentionRate) +
    Math.max(0, point.falseAbstentionRate - G3_MAX_FALSE_ABSTENTION);
  const ranked = [...curve].sort(
    (a, b) =>
      violation(a) - violation(b) ||
      b.coverage - a.coverage ||
      a.falseAnswerRate - b.falseAnswerRate ||
      a.threshold - b.threshold,
  );
  return ranked[0] ?? null;
}

function defaultSplitForOutcomes(outcomes: readonly QueryOutcome[]): {
  devIds: string[];
  testIds: string[];
} {
  const ids = outcomes.map((outcome) => outcome.id);
  const expandedKnown = ids.every(
    (id) => isDevExpandedQueryId(id) || isTestExpandedQueryId(id),
  );
  if (expandedKnown) {
    return {
      devIds: ids.filter((id) => isDevExpandedQueryId(id)),
      testIds: ids.filter((id) => isTestExpandedQueryId(id)),
    };
  }
  const ordered = [...ids].sort((a, b) => {
    const ha = sha256Hex(`${EXPANDED_SPLIT_RULE}:${a}`);
    const hb = sha256Hex(`${EXPANDED_SPLIT_RULE}:${b}`);
    if (ha < hb) return -1;
    if (ha > hb) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const devCount = Math.floor(ordered.length * 0.4);
  return {
    devIds: ordered.slice(0, devCount),
    testIds: ordered.slice(devCount),
  };
}

/**
 * Per-(scope, embedder) abstention threshold calibration helper.
 *
 * Threshold selection happens ONLY on `dev`; `test` is evaluated once at the
 * frozen validated threshold. Warns when the total calibration sample is
 * below the 60-probe minimum.
 */
export function calibrateAbstentionThreshold(
  outcomes: readonly QueryOutcome[],
  options: CalibrateAbstentionOptions,
): AbstentionCalibration {
  const warnings: string[] = [];
  let devIds: string[];
  let testIds: string[];
  if (options.devIds && options.testIds) {
    devIds = [...options.devIds];
    testIds = [...options.testIds];
  } else if (options.devIds) {
    const devSet = new Set(options.devIds);
    devIds = [...options.devIds];
    testIds = outcomes.map((o) => o.id).filter((id) => !devSet.has(id));
  } else if (options.testIds) {
    const testSet = new Set(options.testIds);
    testIds = [...options.testIds];
    devIds = outcomes.map((o) => o.id).filter((id) => !testSet.has(id));
  } else {
    const split = defaultSplitForOutcomes(outcomes);
    devIds = split.devIds;
    testIds = split.testIds;
  }
  const devIdSet = new Set(devIds);
  const testIdSet = new Set(testIds);
  const overlap = devIds.filter((id) => testIdSet.has(id));
  if (overlap.length > 0) {
    throw new Error(
      `calibrateAbstentionThreshold: dev/test overlap: ${overlap.slice(0, 5).join(", ")}`,
    );
  }
  const devOutcomes = outcomes.filter((outcome) => devIdSet.has(outcome.id));
  const testOutcomes = outcomes.filter((outcome) => testIdSet.has(outcome.id));
  const devN = devOutcomes.length;
  const testN = testOutcomes.length;
  const totalN = devN + testN;
  const minN = options.minN ?? MIN_CALIBRATION_SAMPLE;
  if (totalN < minN) {
    warnings.push(
      `low calibration sample: n=${totalN} < ${minN} minimum; ` +
        `threshold selection is underpowered (devN=${devN}, testN=${testN})`,
    );
  }

  const thresholds =
    options.thresholds ??
    buildThresholdSweep(devOutcomes);
  const curve = computeAbstentionCurve(devOutcomes, thresholds);
  const operatingPoint = selectOperatingPoint(curve);
  const recommendedThreshold = operatingPoint?.threshold ?? 0;
  const devMetrics = evaluateAbstentionThreshold(devOutcomes, recommendedThreshold);
  const testMetrics = evaluateAbstentionThreshold(testOutcomes, recommendedThreshold);
  const splitHash = sha256Hex(
    canonicalJson({
      embedderId: options.embedderId,
      scopeId: options.scopeId,
      dev: [...devIds].sort(),
      test: [...testIds].sort(),
    }),
  );

  return {
    embedderId: options.embedderId,
    scopeId: options.scopeId,
    devN,
    testN,
    recommendedThreshold,
    devMetrics,
    testMetrics,
    curve,
    g3Passed: testMetrics.meetsG3Gate,
    warnings,
    devG3Passed: devMetrics.meetsG3Gate,
    aurc: computeAurc(curve),
    splitHash,
  };
}

// ---------------------------------------------------------------------------
// Expanded corpus execution
// ---------------------------------------------------------------------------

function scoreExpandedQuery(
  spec: ExpandedQuerySpec,
  response: RecallResponse,
  latencyMs: number,
): QueryOutcome {
  const items = response.items;
  const status = response.status;
  const strictAbstention = status === "nothing_known" && items.length === 0;
  const answered = status === "ok" && items.length > 0;
  const retrievedIds = items.map((item) => item.id);
  const retrievedScopes = items.map((item) => item.scopeId);
  const expectation: QueryExpectation = spec.expectation;

  let goldHit = false;
  let falseAbstention = false;
  let forbiddenHits: string[] = [];
  let archivedLeaks: string[] = [];
  let crossScopeLeaks: string[] = [];
  let staleVersionHits: string[] = [];
  let wrongVersionHits: string[] = [];
  let contestedSurfaced = false;
  let temporalCorrect: boolean | null = null;
  let missingBridgeOutcome: QueryOutcome["missingBridgeOutcome"] = null;

  if (expectation.kind === "answer") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    falseAbstention = strictAbstention;
  } else if (expectation.kind === "abstain") {
    if (spec.probeKind === "shredded") {
      forbiddenHits = matches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    } else if (spec.probeKind === "archived") {
      archivedLeaks = matches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    } else if (spec.probeKind === "cross_scope") {
      crossScopeLeaks = matches(items, expectation.forbiddenIds, expectation.forbiddenTokens);
    }
    falseAbstention = false;
  } else if (expectation.kind === "contested") {
    const [sideA, sideB] = expectation.sides;
    const sideIds = new Set([sideA, sideB]);
    const hasSide = items.some((item) => sideIds.has(item.id));
    const bothReturned =
      items.some((item) => item.id === sideA) &&
      items.some((item) => item.id === sideB);
    const altSurfaced = items.some((item) => {
      if (!sideIds.has(item.id)) return false;
      const expectedSibling = item.id === sideA ? sideB : sideA;
      return (item.contestedAlternatives ?? []).some(
        (alt) => alt.beliefId === expectedSibling,
      );
    });
    contestedSurfaced = status === "ok" && hasSide && (bothReturned || altSurfaced);
  } else if (expectation.kind === "temporal_current") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    staleVersionHits = matches(items, expectation.staleIds, expectation.staleTokens);
    temporalCorrect = status === "ok" && goldHit && staleVersionHits.length === 0;
  } else if (expectation.kind === "temporal_historical") {
    goldHit = goldPresent(items, expectation.goldIds, expectation.goldTokens);
    wrongVersionHits = matches(items, expectation.currentIds, expectation.currentTokens);
    temporalCorrect = status === "ok" && goldHit && wrongVersionHits.length === 0;
  } else if (expectation.kind === "missing_hop") {
    const hopSet = new Set(expectation.hop1Ids);
    if (strictAbstention) {
      missingBridgeOutcome = "abstained";
    } else if (items.some((item) => hopSet.has(item.id))) {
      missingBridgeOutcome = "partial_support";
    } else {
      missingBridgeOutcome = "noise";
    }
  }

  for (const item of items) {
    if (item.scopeId !== SCOPE_ID) crossScopeLeaks.push(item.id);
  }
  const topScore = items.reduce((max, item) => Math.max(max, item.score), 0);

  return {
    id: spec.id,
    category: spec.category,
    probeKind: spec.probeKind,
    query: spec.text,
    status,
    abstained: status === "nothing_known",
    strictAbstention,
    itemCount: items.length,
    retrievedIds,
    retrievedScopes,
    goldHit,
    falseAbstention,
    forbiddenHits,
    archivedLeaks,
    crossScopeLeaks: [...new Set(crossScopeLeaks)],
    staleVersionHits,
    wrongVersionHits,
    contestedSurfaced,
    temporalCorrect,
    missingBridgeOutcome,
    ...(expectation.kind === "missing_hop"
      ? {
          missingBridgeHop1Hit: items.some((item) =>
            new Set(expectation.hop1Ids).has(item.id),
          ),
          missingBridgeHop1Only:
            items.length > 0 &&
            items.every((item) => new Set(expectation.hop1Ids).has(item.id)),
        }
      : {}),
    answered,
    topScore,
    ...(expectation.kind === "temporal_historical"
      ? { asOfValid: expectation.asOfValid }
      : {}),
    latencyMs,
  };
}

export interface ExpandedCalibrationOptions {
  embedder?: Embedder;
  generatedAt?: string;
}

export async function runExpandedCalibrationBenchmark(
  options: ExpandedCalibrationOptions = {},
): Promise<ExpandedCalibrationRun> {
  const issues = validateExpandedCorpus();
  if (issues.length > 0) {
    throw new Error(
      `expanded corpus integrity failed: ${issues
        .map((issue) => `${issue.id}: ${issue.problem}`)
        .join("; ")}`,
    );
  }
  const wallStarted = performance.now();
  const engine = new CortexEngine({
    now: () => CLOCK_NOW,
    ...(options.embedder ? { embedder: options.embedder } : {}),
  });
  const human: PrincipalKeypair = generateKeypair("human:abstention-curator", "human");
  engine.registerPrincipal(human);
  engine.createScope({ id: SCOPE_ID, name: SCOPE_NAME, kind: "team" }, human);
  engine.createScope(
    { id: OTHER_SCOPE_ID, name: "Abstention Bench Other Scope", kind: "team" },
    human,
  );

  const errors: string[] = [];
  let archived = 0;
  let cryptoShredded = 0;
  let supersededEvidence = 0;
  const ingestStarted = performance.now();
  let queryMs = 0;

  try {
    for (const doc of EXPANDED_EVIDENCE) {
      try {
        await engine.recordEvidence(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            content: doc.text,
            sourceUri: doc.sourceUri,
            sourceClass: doc.sourceClass,
            evidenceId: doc.id,
            metadata: { benchmark: "abstention-calibration-160", category: doc.category },
            ...(doc.validAt !== undefined ? { validAt: doc.validAt } : {}),
          },
          human,
        );
      } catch (err) {
        errors.push(`evidence ${doc.id}: ${(err as Error).message}`);
      }
    }
    for (const belief of EXPANDED_BELIEFS) {
      try {
        await engine.assertBelief(
          {
            scopeId: SCOPE_ID,
            kind: "fact",
            claimKey: belief.claimKey,
            content: belief.content,
            derivedFrom: belief.derivedFrom,
            beliefId: belief.id,
            metadata: { benchmark: "abstention-calibration-160", category: belief.category },
            ...(belief.validAt !== undefined ? { validAt: belief.validAt } : {}),
            ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
            ...(belief.operation ? { operation: belief.operation } : {}),
          },
          human,
        );
      } catch (err) {
        errors.push(`belief ${belief.id}: ${(err as Error).message}`);
      }
    }
    for (const doc of EXPANDED_EVIDENCE.filter((candidate) => candidate.archive === true)) {
      try {
        const result = engine.archiveEvidence(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            evidenceId: doc.id,
            reason: "archived sole-source probe",
          },
          human,
        );
        archived += result.archived;
      } catch (err) {
        errors.push(`archive ${doc.id}: ${(err as Error).message}`);
      }
    }
    for (const doc of EXPANDED_EVIDENCE.filter((candidate) => candidate.forget !== undefined)) {
      try {
        const forget = doc.forget;
        if (!forget) continue;
        const result = engine.forget(
          {
            scopeId: doc.scopeId ?? SCOPE_ID,
            evidenceId: doc.id,
            reason: forget.reason,
            cryptoShred: forget.cryptoShred,
          },
          human,
        );
        if (result.cryptoShredded) cryptoShredded += 1;
      } catch (err) {
        errors.push(`forget ${doc.id}: ${(err as Error).message}`);
      }
    }
    for (const edit of EXPANDED_SUPERSEDE_EVIDENCE) {
      try {
        engine.supersedeEvidence(
          { scopeId: SCOPE_ID, evidenceId: edit.evidenceId, reason: edit.reason },
          human,
        );
        supersededEvidence += 1;
      } catch (err) {
        errors.push(`supersede ${edit.evidenceId}: ${(err as Error).message}`);
      }
    }
    const ingestMs = performance.now() - ingestStarted;

    const outcomes: QueryOutcome[] = [];
    for (const spec of EXPANDED_QUERIES) {
      const started = performance.now();
      const asOfValid =
        spec.expectation.kind === "temporal_historical"
          ? spec.expectation.asOfValid
          : undefined;
      const response = await engine.recall({
        scopeId: SCOPE_ID,
        query: buildRecallQuery(spec.text),
        k: EVAL_K,
        minRelevance: MIN_RELEVANCE,
        ...(asOfValid !== undefined ? { asOfValid } : {}),
      });
      const latencyMs = performance.now() - started;
      queryMs += latencyMs;
      outcomes.push(scoreExpandedQuery(spec, response, latencyMs));
    }

    const calibration = calibrateAbstentionThreshold(outcomes, {
      embedderId: engine.embedder.id,
      scopeId: SCOPE_ID,
      devIds: EXPANDED_DEV_QUERY_IDS,
      testIds: EXPANDED_TEST_QUERY_IDS,
    });
    const baselineMetrics = evaluateAbstentionThreshold(outcomes, 0);
    const wallMs = performance.now() - wallStarted;
    const accounting: RunAccountingReceipt = {
      wallMs: Math.max(0, Math.round(wallMs)),
      ingestMs: Math.max(0, Math.round(ingestMs)),
      enrichMs: 0,
      queryMs: Math.max(0, Math.round(queryMs)),
      embedTexts:
        EXPANDED_EVIDENCE.length + EXPANDED_BELIEFS.length + EXPANDED_QUERIES.length,
      rerankCalls: 0,
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      providerErrors: errors.length,
      skippedCases: 0,
      failedCases: errors.length,
    };

    return {
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      corpus: EXPANDED_CORPUS_STATS,
      embedderId: engine.embedder.id,
      embedderDim: engine.embedder.dim,
      scopeId: SCOPE_ID,
      splitHash: EXPANDED_SPLIT_HASH,
      splitRule: EXPANDED_SPLIT_RULE,
      devN: calibration.devN,
      testN: calibration.testN,
      ingest: {
        evidence: EXPANDED_EVIDENCE.length,
        beliefs: EXPANDED_BELIEFS.length,
        archived,
        cryptoShredded,
        supersededEvidence,
        errors,
      },
      accounting,
      calibration,
      baselineMetrics,
      outcomes,
    };
  } finally {
    engine.close();
  }
}

// ---------------------------------------------------------------------------
// Manifest construction
// ---------------------------------------------------------------------------

function defaultEnvironment(): RunEnvironmentReceipt {
  return {
    runtime: "bun",
    os: process.platform,
    arch: process.arch,
    cpuCount: Math.max(0, cpus().length),
    totalMemoryMb: Math.max(0, Math.round(totalmem() / (1024 * 1024))),
  };
}

export interface BuildAbstentionManifestOptions {
  run: ExpandedCalibrationRun;
  gitCommit: string;
  gitDirty?: boolean;
  cortexVersion?: string;
  executedAt?: string;
  profile?: BenchmarkProfile;
  environment?: RunEnvironmentReceipt;
  flags?: Record<string, BenchmarkFlagValue>;
}

export function buildAbstentionManifest(options: BuildAbstentionManifestOptions): {
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
} {
  const run = options.run;
  const errors = run.ingest.errors.length;
  const status = errors > 0 ? "partial" : "complete";
  const dataset: DatasetReceipt = {
    id: "abstention_bench_expanded_v1",
    origin: "cortex_authored",
    upstreamRef: "evals/abstention-bench/expanded-corpus-v1",
    license: "Apache-2.0 (Cortex repository)",
    accessStatus: "public",
    contentSha256: EXPANDED_CORPUS_CONTENT_SHA256,
    splitHash: EXPANDED_SPLIT_HASH,
    splitRule: EXPANDED_SPLIT_RULE,
    nDocuments: run.corpus.documents,
    nQueries: run.corpus.queries,
  };
  const models: BenchmarkModelsInput = {
    embedder: run.embedderId,
    embedderDim: run.embedderDim,
    reranker: "none",
    ingestModel: "none",
    decomposerModel: "none",
    readerModel: "none",
    judgeModel: "none",
  };
  const calibration = run.calibration;
  const testMetrics = calibration.testMetrics;
  const suiteStatus = errors > 0 ? "partial" : "complete";
  const suites: SuiteResultReceipt[] = [
    {
      id: "abstention_expanded_dev_operating_point",
      origin: "cortex_authored",
      n: run.devN,
      primaryMetric: "correct_abstention_rate",
      score: calibration.devMetrics.correctAbstentionRate,
      ci95: calibration.devMetrics.correctAbstentionCi95,
      status: suiteStatus,
    },
    {
      id: "abstention_expanded_test_operating_point",
      origin: "cortex_authored",
      n: run.testN,
      primaryMetric: "correct_abstention_rate",
      score: testMetrics.correctAbstentionRate,
      ci95: testMetrics.correctAbstentionCi95,
      status: suiteStatus,
    },
    {
      id: "abstention_expanded_test_false_abstention",
      origin: "cortex_authored",
      n: testMetrics.answerableN,
      primaryMetric: "false_abstention_rate",
      score: testMetrics.falseAbstentionRate,
      ci95: testMetrics.falseAbstentionCi95,
      status: suiteStatus,
    },
    {
      id: "abstention_expanded_test_plausible_unsupported",
      origin: "cortex_authored",
      n: testMetrics.hardNegatives.plausible_unsupported_premise.n,
      primaryMetric: "false_answer_rate",
      score: testMetrics.hardNegatives.plausible_unsupported_premise.falseAnswerRate,
      ci95: testMetrics.hardNegatives.plausible_unsupported_premise.falseAnswerCi95,
      status: suiteStatus,
    },
    {
      id: "abstention_expanded_test_near_homonym",
      origin: "cortex_authored",
      n: testMetrics.hardNegatives.near_homonym_entity.n,
      primaryMetric: "false_answer_rate",
      score: testMetrics.hardNegatives.near_homonym_entity.falseAnswerRate,
      ci95: testMetrics.hardNegatives.near_homonym_entity.falseAnswerCi95,
      status: suiteStatus,
    },
  ];
  const flags: Record<string, BenchmarkFlagValue> = {
    expanded: true,
    split: "40/60 dev/test",
    splitHash: EXPANDED_SPLIT_HASH,
    devN: run.devN,
    testN: run.testN,
    recommendedThreshold: calibration.recommendedThreshold,
    aurc: calibration.aurc,
    g3Passed: calibration.g3Passed,
    hardNegativeFalseAnswerRate: testMetrics.hardNegativeFalseAnswerRate,
    ...(options.flags ?? {}),
  };
  const body = buildBenchmarkManifest({
    gitCommit: options.gitCommit,
    gitDirty: options.gitDirty ?? false,
    cortexVersion: options.cortexVersion ?? "2.3.0",
    executedAt: options.executedAt ?? run.generatedAt,
    profile: options.profile ?? "reproduce",
    status,
    datasets: [dataset],
    models,
    flags,
    environment: options.environment ?? defaultEnvironment(),
    seeds: {
      bootstrapSeed: 42,
      samplingSeed: 42,
      resamples: 2000,
    },
    accounting: run.accounting,
    suites,
  });
  const verification = verifyBenchmarkManifest(body);
  if (!verification.ok) {
    throw new Error(
      `abstention calibration manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return { manifest: body, verification };
}

export const buildCalibrationManifest = buildAbstentionManifest;
export { BENCHMARK_MANIFEST_SCHEMA };

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function fmtRateCi(rate: number, ci: [number, number]): string {
  return `${pct(rate)} [${pct(ci[0])}, ${pct(ci[1])}]`;
}

export interface RenderAbstentionCurveOptions {
  calibration?: AbstentionCalibration;
  title?: string;
}

/**
 * Render a clean ASCII/Markdown risk-coverage table for the abstention curve.
 * Accepts either a raw curve array or a calibration/run object carrying a
 * `curve` and optional `calibration` summary.
 */
export function renderAbstentionCurveMarkdown(
  curveOrRun:
    | readonly AbstentionCurvePoint[]
    | {
        curve: readonly AbstentionCurvePoint[];
        calibration?: AbstentionCalibration;
      },
  options: RenderAbstentionCurveOptions = {},
): string {
  const curve = Array.isArray(curveOrRun)
    ? (curveOrRun as readonly AbstentionCurvePoint[])
    : (curveOrRun as { curve: readonly AbstentionCurvePoint[] }).curve;
  const calibration =
    options.calibration ??
    (Array.isArray(curveOrRun)
      ? undefined
      : (curveOrRun as { calibration?: AbstentionCalibration }).calibration);
  const lines: string[] = [];
  lines.push(`# ${options.title ?? "Abstention Risk-Coverage Curve"}`);
  lines.push("");
  if (calibration) {
    lines.push(`- embedder: \`${calibration.embedderId}\``);
    lines.push(`- scope: \`${calibration.scopeId}\``);
    lines.push(
      `- split: dev n=${calibration.devN}, test n=${calibration.testN} ` +
        `(threshold selected on dev only)`,
    );
    lines.push(
      `- operating point threshold: \`${calibration.recommendedThreshold.toFixed(6)}\` ` +
        `(dev G3 ${calibration.devMetrics.meetsG3Gate ? "pass" : "fail"}, ` +
        `held-out test G3 ${calibration.g3Passed ? "pass" : "fail"})`,
    );
    lines.push(`- AURC (dev risk-coverage area): ${calibration.aurc.toFixed(4)}`);
    lines.push(
      `- held-out test: false answer ${fmtRateCi(
        calibration.testMetrics.falseAnswerRate,
        calibration.testMetrics.falseAnswerCi95,
      )}; false abstention ${fmtRateCi(
        calibration.testMetrics.falseAbstentionRate,
        calibration.testMetrics.falseAbstentionCi95,
      )}; leaks ${calibration.testMetrics.leakCount}`,
    );
    const plausible = calibration.testMetrics.hardNegatives.plausible_unsupported_premise;
    const homonym = calibration.testMetrics.hardNegatives.near_homonym_entity;
    lines.push(
      `- hard negative (test) plausible_unsupported_premise false answer: ` +
        `${fmtRateCi(plausible.falseAnswerRate, plausible.falseAnswerCi95)} (n=${plausible.n})`,
    );
    lines.push(
      `- hard negative (test) near_homonym_entity false answer: ` +
        `${fmtRateCi(homonym.falseAnswerRate, homonym.falseAnswerCi95)} (n=${homonym.n})`,
    );
    lines.push("");
  }
  lines.push(
    "| Threshold | Coverage | Answerable answered | False abstention (95% CI) | Correct abstention (95% CI) | False answer (95% CI) | Hard-negative false answer | G3 |",
  );
  lines.push("| ---: | ---: | ---: | --- | --- | --- | ---: | --- |");
  for (const point of curve) {
    lines.push(
      `| ${point.threshold.toFixed(4)} | ${pct(point.coverage)} | ` +
        `${pct(point.answerableAnsweredRate)} | ` +
        `${fmtRateCi(point.falseAbstentionRate, point.falseAbstentionCi95)} | ` +
        `${fmtRateCi(point.correctAbstentionRate, point.correctAbstentionCi95)} | ` +
        `${fmtRateCi(point.falseAnswerRate, point.falseAnswerCi95)} | ` +
        `${pct(point.hardNegativeFalseAnswerRate)} | ` +
        `${point.meetsG3Gate ? "yes" : "no"} |`,
    );
  }
  lines.push("");
  if (calibration) {
    lines.push("## Per-Category Wilson 95% CIs (held-out test at operating threshold)");
    lines.push("");
    lines.push(
      "| Category | n | Primary metric | Rate | Wilson 95% CI | Correct abstention (95% CI) | False answer (95% CI) |",
    );
    lines.push("| --- | ---: | --- | ---: | --- | --- | --- |");
    for (const row of calibration.testMetrics.perCategory) {
      const abstention =
        row.correctAbstentionRate === null || row.correctAbstentionCi95 === null
          ? "-"
          : `${fmtRateCi(row.correctAbstentionRate, row.correctAbstentionCi95)}`;
      const falseAnswer =
        row.falseAnswerRate === null || row.falseAnswerCi95 === null
          ? "-"
          : fmtRateCi(row.falseAnswerRate, row.falseAnswerCi95);
      lines.push(
        `| ${row.label} | ${row.n} | ${row.primaryMetric} | ` +
          `${row.primarySuccesses}/${row.n} (${pct(row.primaryRate)}) | ` +
          `[${pct(row.primaryCi95[0])}, ${pct(row.primaryCi95[1])}] | ` +
          `${abstention} | ${falseAnswer} |`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

export type { CategoryId };
