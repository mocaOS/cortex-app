/**
 * CRAG (Comprehensive RAG Benchmark) external adapter.
 *
 * Official protocol: https://github.com/facebookresearch/CRAG (CC BY-NC 4.0).
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * Scope carefully stated:
 *   - Total official question set is 4,409 questions split 30% validation
 *     (1,335), 30% public test (`split === 1`, 1,335) and 40% hidden private
 *     test (1,739). Only the accessible validation + public test can be run
 *     locally; the private test is not released and MUST NOT be implied.
 *   - Five official domains: finance, music, movie, sports, open.
 *   - Eight official question types: simple, simple_w_condition, comparison,
 *     aggregation, set, false_premise, post-processing, multi-hop. There is NO
 *     official "ambiguity" question type in CRAG — do not invent one.
 *   - `static_or_dynamic`: static, slow-changing, fast-changing, real-time.
 *   - `popularity`: head, torso, tail; answers may come from web or KG.
 *
 * Official scoring (rewards honest abstention over confident hallucination):
 *   official mode:   perfect = +1, acceptable = +0.5, missing/abstention = 0,
 *                    incorrect/hallucination = -1
 *   auto_eval mode:  perfect/acceptable = +1, missing/abstention = 0,
 *                    incorrect/hallucination = -1
 */

import type {
  BenchmarkManifest,
  DatasetReceipt,
  SuiteResultReceipt,
  SuiteStatus,
  VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import {
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  meanBootstrapCi95,
  wilsonCi95,
} from "../../credibility/src/stats.ts";
import {
  buildVerifiedExternalManifest,
  computeContentDigest,
  isAbstention,
  normalizeAnswer,
  type ExternalManifestConfig,
} from "./qa-harness.ts";

/* ------------------------------------------------------------------ upstream constants */

export const CRAG_UPSTREAM_REF = "https://github.com/facebookresearch/CRAG";
export const CRAG_LICENSE = "CC BY-NC 4.0";

export const CRAG_TOTAL_QUESTIONS = 4409;
export const CRAG_VALIDATION_QUESTIONS = 1335;
export const CRAG_PUBLIC_TEST_QUESTIONS = 1335;
export const CRAG_PRIVATE_TEST_QUESTIONS =
  CRAG_TOTAL_QUESTIONS - CRAG_VALIDATION_QUESTIONS - CRAG_PUBLIC_TEST_QUESTIONS;
export const CRAG_ACCESSIBLE_QUESTIONS =
  CRAG_VALIDATION_QUESTIONS + CRAG_PUBLIC_TEST_QUESTIONS;

export const CRAG_SPLIT_VALIDATION = 0 as const;
export const CRAG_SPLIT_PUBLIC_TEST = 1 as const;
export type CragSplit = 0 | 1;
export const CRAG_ACCESSIBLE_SPLITS: readonly CragSplit[] = [0, 1];

export const CRAG_PRIVATE_TEST_NOTE =
  "40% hidden private test (1,739 of 4,409 questions) is not publicly released and cannot be run locally; report only split 0 validation and split 1 public test results.";

/* ------------------------------------------------------------------ taxonomy */

export const CRAG_DOMAINS = [
  "finance",
  "music",
  "movie",
  "sports",
  "open",
] as const;
export type CragDomain = (typeof CRAG_DOMAINS)[number];

export const CRAG_QUESTION_TYPES = [
  "simple",
  "simple_w_condition",
  "comparison",
  "aggregation",
  "set",
  "false_premise",
  "post-processing",
  "multi-hop",
] as const;
export type CragQuestionType = (typeof CRAG_QUESTION_TYPES)[number];
/** There is no official `ambiguity` question type in CRAG. */
export const CRAG_HAS_AMBIGUITY_TYPE = false;

export const CRAG_STATIC_OR_DYNAMIC = [
  "static",
  "slow-changing",
  "fast-changing",
  "real-time",
] as const;
export type CragStaticOrDynamic = (typeof CRAG_STATIC_OR_DYNAMIC)[number];

export const CRAG_POPULARITY_BUCKETS = ["head", "torso", "tail"] as const;
export type CragPopularity = (typeof CRAG_POPULARITY_BUCKETS)[number];

export const CRAG_KNOWLEDGE_SOURCES = ["web", "kg"] as const;
export type CragKnowledgeSource = (typeof CRAG_KNOWLEDGE_SOURCES)[number];

export function isCragDomain(value: unknown): value is CragDomain {
  return typeof value === "string" && (CRAG_DOMAINS as readonly string[]).includes(value);
}

export function isCragQuestionType(value: unknown): value is CragQuestionType {
  return (
    typeof value === "string" &&
    (CRAG_QUESTION_TYPES as readonly string[]).includes(value)
  );
}

export function isCragStaticOrDynamic(value: unknown): value is CragStaticOrDynamic {
  return (
    typeof value === "string" &&
    (CRAG_STATIC_OR_DYNAMIC as readonly string[]).includes(value)
  );
}

export function isCragPopularity(value: unknown): value is CragPopularity {
  return (
    typeof value === "string" &&
    (CRAG_POPULARITY_BUCKETS as readonly string[]).includes(value)
  );
}

export function isCragKnowledgeSource(value: unknown): value is CragKnowledgeSource {
  return (
    typeof value === "string" &&
    (CRAG_KNOWLEDGE_SOURCES as readonly string[]).includes(value)
  );
}

/* ------------------------------------------------------------------ question model */

export interface CragPassage {
  id: string;
  content: string;
  source?: string;
  isMockKg?: boolean;
}

export interface CragQuestion {
  id: string;
  query: string;
  goldAnswer: string;
  acceptableAnswers?: readonly string[];
  domain: CragDomain;
  questionType: CragQuestionType;
  staticOrDynamic: CragStaticOrDynamic;
  popularity: CragPopularity;
  knowledgeSource?: CragKnowledgeSource;
  /** 0 = accessible validation, 1 = accessible public test. */
  split: CragSplit;
  queryTime?: string;
  task?: 1 | 2 | 3;
  passages?: readonly CragPassage[];
}

/* ------------------------------------------------------------------ validation */

export function validateCragQuestion(question: CragQuestion, index?: number): string[] {
  const label = index !== undefined ? `questions[${index}]` : `question ${JSON.stringify(question?.id)}`;
  const issues: string[] = [];
  if (question === null || typeof question !== "object") {
    return [`${label} must be an object`];
  }
  if (typeof question.id !== "string" || question.id.trim().length === 0) {
    issues.push(`${label}.id must be a non-empty string`);
  }
  if (typeof question.query !== "string" || question.query.trim().length === 0) {
    issues.push(`${label}.query must be a non-empty string`);
  }
  if (typeof question.goldAnswer !== "string") {
    issues.push(`${label}.goldAnswer must be a string`);
  }
  if (!isCragDomain(question.domain)) {
    issues.push(
      `${label}.domain must be one of ${CRAG_DOMAINS.join(", ")} (got ${JSON.stringify(question.domain)})`,
    );
  }
  const rawType: unknown = question.questionType;
  if (!isCragQuestionType(rawType)) {
    if (rawType === "ambiguity") {
      issues.push(
        `${label}.questionType "ambiguity" is not an official CRAG question type (use one of ${CRAG_QUESTION_TYPES.join(", ")})`,
      );
    } else {
      issues.push(
        `${label}.questionType must be one of ${CRAG_QUESTION_TYPES.join(", ")} (got ${JSON.stringify(rawType)})`,
      );
    }
  }
  if (!isCragStaticOrDynamic(question.staticOrDynamic)) {
    issues.push(
      `${label}.staticOrDynamic must be one of ${CRAG_STATIC_OR_DYNAMIC.join(", ")} (got ${JSON.stringify(question.staticOrDynamic)})`,
    );
  }
  if (!isCragPopularity(question.popularity)) {
    issues.push(
      `${label}.popularity must be one of ${CRAG_POPULARITY_BUCKETS.join(", ")} (got ${JSON.stringify(question.popularity)})`,
    );
  }
  if (
    question.knowledgeSource !== undefined &&
    !isCragKnowledgeSource(question.knowledgeSource)
  ) {
    issues.push(
      `${label}.knowledgeSource must be one of ${CRAG_KNOWLEDGE_SOURCES.join(", ")} (got ${JSON.stringify(question.knowledgeSource)})`,
    );
  }
  if (question.split !== CRAG_SPLIT_VALIDATION && question.split !== CRAG_SPLIT_PUBLIC_TEST) {
    issues.push(
      `${label}.split must be 0 (validation) or 1 (public test); private test is not publicly accessible`,
    );
  }
  if (
    question.task !== undefined &&
    question.task !== 1 &&
    question.task !== 2 &&
    question.task !== 3
  ) {
    issues.push(`${label}.task must be 1, 2, or 3`);
  }
  return issues;
}

export function assertValidCragQuestions(questions: readonly CragQuestion[]): void {
  const issues: string[] = [];
  const seen = new Set<string>();
  questions.forEach((question, index) => {
    issues.push(...validateCragQuestion(question, index));
    if (question !== null && typeof question === "object" && typeof question.id === "string") {
      if (seen.has(question.id)) {
        issues.push(`questions[${index}].id duplicates ${JSON.stringify(question.id)}`);
      }
      seen.add(question.id);
    }
  });
  if (issues.length > 0) {
    throw new Error(`invalid CRAG questions: ${issues.join("; ")}`);
  }
}

/* ------------------------------------------------------------------ scoring */

export const CRAG_VERDICTS = [
  "perfect",
  "acceptable",
  "missing",
  "incorrect",
] as const;
export type CragVerdict = (typeof CRAG_VERDICTS)[number];
export type CragScoringMode = "official" | "auto_eval";

export const CRAG_SCORING_MODES: readonly CragScoringMode[] = [
  "official",
  "auto_eval",
];

/**
 * Official CRAG per-question score. Honest abstention (`missing`) scores 0 and
 * a confident wrong answer (`incorrect`) scores -1, so abstaining beats
 * hallucinating.
 */
export function cragScoreForVerdict(
  verdict: CragVerdict,
  mode: CragScoringMode = "official",
): number {
  if (mode === "official") {
    switch (verdict) {
      case "perfect":
        return 1;
      case "acceptable":
        return 0.5;
      case "missing":
        return 0;
      case "incorrect":
        return -1;
    }
  }
  // auto-eval collapses the acceptable tier into correct: 1 / 0 / -1.
  switch (verdict) {
    case "perfect":
    case "acceptable":
      return 1;
    case "missing":
      return 0;
    case "incorrect":
      return -1;
  }
}

export interface CragPrediction {
  questionId: string;
  answer: string;
  abstained?: boolean;
  /** Optional manual/calibrated judge verdict that overrides auto-classification. */
  verdict?: CragVerdict;
  providerError?: boolean;
}

export interface CragQuestionOutcome {
  questionId: string;
  verdict: CragVerdict;
  score: number;
  abstained: boolean;
  perfect: boolean;
  acceptable: boolean;
  missing: boolean;
  incorrect: boolean;
  hallucinated: boolean;
  matchedGold: "gold" | "acceptable" | null;
  providerError: boolean;
  missingPrediction: boolean;
}

function matchCragAnswer(
  answer: string,
  question: CragQuestion,
): "gold" | "acceptable" | null {
  const normalized = normalizeAnswer(answer);
  if (normalized.length === 0) return null;
  if (normalized === normalizeAnswer(question.goldAnswer)) return "gold";
  for (const candidate of question.acceptableAnswers ?? []) {
    if (normalized === normalizeAnswer(candidate)) return "acceptable";
  }
  return null;
}

export function scoreCragQuestion(
  question: CragQuestion,
  prediction: CragPrediction | undefined,
  mode: CragScoringMode = "official",
): CragQuestionOutcome {
  const providerError = prediction?.providerError === true;
  let verdict: CragVerdict;
  let abstained: boolean;
  let matchedGold: "gold" | "acceptable" | null = null;

  if (prediction === undefined) {
    verdict = "missing";
    abstained = false;
  } else if (prediction.verdict !== undefined) {
    verdict = prediction.verdict;
    abstained = prediction.abstained ?? verdict === "missing";
    if (verdict === "perfect") matchedGold = "gold";
    else if (verdict === "acceptable") matchedGold = "acceptable";
  } else if (providerError) {
    verdict = "missing";
    abstained = prediction.abstained ?? true;
  } else {
    const answer = typeof prediction.answer === "string" ? prediction.answer : "";
    const flagAbstained = prediction.abstained === true || isAbstention(answer);
    if (flagAbstained) {
      verdict = "missing";
      abstained = true;
    } else {
      const matched = matchCragAnswer(answer, question);
      if (matched === "gold") {
        verdict = "perfect";
        matchedGold = "gold";
        abstained = false;
      } else if (matched === "acceptable") {
        verdict = "acceptable";
        matchedGold = "acceptable";
        abstained = false;
      } else {
        verdict = "incorrect";
        abstained = false;
      }
    }
  }

  const score = cragScoreForVerdict(verdict, mode);
  return {
    questionId: question.id,
    verdict,
    score,
    abstained,
    perfect: verdict === "perfect",
    acceptable: verdict === "acceptable",
    missing: verdict === "missing",
    incorrect: verdict === "incorrect",
    hallucinated: verdict === "incorrect",
    matchedGold,
    providerError,
    missingPrediction: prediction === undefined,
  };
}

/* ------------------------------------------------------------------ stratification */

export interface CragStrataCounts {
  total: number;
  bySplit: { validation: number; public_test: number };
  byDomain: Record<CragDomain, number>;
  byQuestionType: Record<CragQuestionType, number>;
  byStaticOrDynamic: Record<CragStaticOrDynamic, number>;
  byPopularity: Record<CragPopularity, number>;
  byKnowledgeSource: Record<CragKnowledgeSource, number>;
}

function zeroRecord<T extends string>(keys: readonly T[]): Record<T, number> {
  const record = {} as Record<T, number>;
  for (const key of keys) record[key] = 0;
  return record;
}

export function stratifyCrag(questions: readonly CragQuestion[]): CragStrataCounts {
  assertValidCragQuestions(questions);
  const counts: CragStrataCounts = {
    total: questions.length,
    bySplit: { validation: 0, public_test: 0 },
    byDomain: zeroRecord(CRAG_DOMAINS),
    byQuestionType: zeroRecord(CRAG_QUESTION_TYPES),
    byStaticOrDynamic: zeroRecord(CRAG_STATIC_OR_DYNAMIC),
    byPopularity: zeroRecord(CRAG_POPULARITY_BUCKETS),
    byKnowledgeSource: zeroRecord(CRAG_KNOWLEDGE_SOURCES),
  };
  for (const question of questions) {
    if (question.split === CRAG_SPLIT_PUBLIC_TEST) counts.bySplit.public_test += 1;
    else counts.bySplit.validation += 1;
    counts.byDomain[question.domain] += 1;
    counts.byQuestionType[question.questionType] += 1;
    counts.byStaticOrDynamic[question.staticOrDynamic] += 1;
    counts.byPopularity[question.popularity] += 1;
    if (question.knowledgeSource !== undefined) {
      counts.byKnowledgeSource[question.knowledgeSource] += 1;
    }
  }
  return counts;
}

/* ------------------------------------------------------------------ metrics */

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

export interface CragMetricSummary {
  n: number;
  scoreMean: number;
  ci95: [number, number];
  perfect: number;
  acceptable: number;
  missing: number;
  incorrect: number;
  abstained: number;
  perfectRate: number;
  acceptableRate: number;
  missingRate: number;
  hallucinationRate: number;
  hallucinationCi95: [number, number];
  lowSampleWarning: boolean;
}

export interface CragEvaluationOptions {
  arm: string;
  mode?: CragScoringMode;
  seed?: number;
  resamples?: number;
}

export interface CragEvaluationResult {
  arm: string;
  mode: CragScoringMode;
  seed: number;
  resamples: number;
  n: number;
  overall: CragMetricSummary;
  byDomain: Record<CragDomain, CragMetricSummary>;
  byQuestionType: Record<CragQuestionType, CragMetricSummary>;
  byStaticOrDynamic: Record<CragStaticOrDynamic, CragMetricSummary>;
  byPopularity: Record<CragPopularity, CragMetricSummary>;
  byKnowledgeSource: Record<CragKnowledgeSource, CragMetricSummary>;
  strata: CragStrataCounts;
  providerErrors: number;
  missingPredictions: number;
  questionOutcomes: CragQuestionOutcome[];
}

function emptyCragSummary(): CragMetricSummary {
  return {
    n: 0,
    scoreMean: 0,
    ci95: [0, 0],
    perfect: 0,
    acceptable: 0,
    missing: 0,
    incorrect: 0,
    abstained: 0,
    perfectRate: 0,
    acceptableRate: 0,
    missingRate: 0,
    hallucinationRate: 0,
    hallucinationCi95: [0, 0],
    lowSampleWarning: true,
  };
}

export function summarizeCragOutcomes(
  outcomes: readonly CragQuestionOutcome[],
  options: { seed?: number; resamples?: number } = {},
): CragMetricSummary {
  if (outcomes.length === 0) return emptyCragSummary();
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  let perfect = 0;
  let acceptable = 0;
  let missing = 0;
  let incorrect = 0;
  let abstained = 0;
  const scores: number[] = [];
  for (const outcome of outcomes) {
    scores.push(outcome.score);
    if (outcome.perfect) perfect += 1;
    if (outcome.acceptable) acceptable += 1;
    if (outcome.missing) missing += 1;
    if (outcome.incorrect) incorrect += 1;
    if (outcome.abstained) abstained += 1;
  }
  const n = outcomes.length;
  const boot = meanBootstrapCi95(scores, { seed, resamples });
  return {
    n,
    scoreMean: round6(boot.mean),
    ci95: [boot.ci95[0], boot.ci95[1]],
    perfect,
    acceptable,
    missing,
    incorrect,
    abstained,
    perfectRate: round6(perfect / n),
    acceptableRate: round6(acceptable / n),
    missingRate: round6(missing / n),
    hallucinationRate: round6(incorrect / n),
    hallucinationCi95: wilsonCi95(incorrect, n),
    lowSampleWarning: boot.lowSampleWarning,
  };
}

function summarizeByKey<T extends string>(
  keys: readonly T[],
  outcomes: readonly CragQuestionOutcome[],
  questionById: ReadonlyMap<string, CragQuestion>,
  keyOf: (question: CragQuestion) => T | undefined,
  options: { seed: number; resamples: number },
): Record<T, CragMetricSummary> {
  const result = {} as Record<T, CragMetricSummary>;
  for (const key of keys) {
    const subset: CragQuestionOutcome[] = [];
    for (const outcome of outcomes) {
      const question = questionById.get(outcome.questionId);
      if (question === undefined) continue;
      if (keyOf(question) === key) subset.push(outcome);
    }
    result[key] = summarizeCragOutcomes(subset, options);
  }
  return result;
}

export function evaluateCrag(
  questions: readonly CragQuestion[],
  predictions: readonly CragPrediction[],
  options: CragEvaluationOptions,
): CragEvaluationResult {
  assertValidCragQuestions(questions);
  if (typeof options.arm !== "string" || options.arm.trim().length === 0) {
    throw new Error("evaluateCrag requires a non-empty arm id");
  }
  const mode = options.mode ?? "official";
  if (!CRAG_SCORING_MODES.includes(mode)) {
    throw new Error(`unsupported CRAG scoring mode: ${String(mode)}`);
  }
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;

  const questionById = new Map<string, CragQuestion>();
  for (const question of questions) questionById.set(question.id, question);

  const predictionById = new Map<string, CragPrediction>();
  for (const prediction of predictions) {
    if (typeof prediction.questionId !== "string" || prediction.questionId.length === 0) {
      throw new Error("CRAG prediction requires a non-empty questionId");
    }
    if (predictionById.has(prediction.questionId)) {
      throw new Error(`duplicate CRAG prediction for ${prediction.questionId}`);
    }
    if (!questionById.has(prediction.questionId)) {
      throw new Error(`CRAG prediction references unknown question ${prediction.questionId}`);
    }
    predictionById.set(prediction.questionId, prediction);
  }

  const outcomes: CragQuestionOutcome[] = [];
  let providerErrors = 0;
  let missingPredictions = 0;
  for (const question of questions) {
    const prediction = predictionById.get(question.id);
    if (prediction === undefined) {
      missingPredictions += 1;
      outcomes.push(scoreCragQuestion(question, undefined, mode));
      continue;
    }
    if (prediction.providerError === true) providerErrors += 1;
    outcomes.push(scoreCragQuestion(question, prediction, mode));
  }

  const statsOptions = { seed, resamples };
  const strata = stratifyCrag(questions);
  return {
    arm: options.arm,
    mode,
    seed,
    resamples,
    n: outcomes.length,
    overall: summarizeCragOutcomes(outcomes, statsOptions),
    byDomain: summarizeByKey(
      CRAG_DOMAINS,
      outcomes,
      questionById,
      (question) => question.domain,
      statsOptions,
    ),
    byQuestionType: summarizeByKey(
      CRAG_QUESTION_TYPES,
      outcomes,
      questionById,
      (question) => question.questionType,
      statsOptions,
    ),
    byStaticOrDynamic: summarizeByKey(
      CRAG_STATIC_OR_DYNAMIC,
      outcomes,
      questionById,
      (question) => question.staticOrDynamic,
      statsOptions,
    ),
    byPopularity: summarizeByKey(
      CRAG_POPULARITY_BUCKETS,
      outcomes,
      questionById,
      (question) => question.popularity,
      statsOptions,
    ),
    byKnowledgeSource: summarizeByKey(
      CRAG_KNOWLEDGE_SOURCES,
      outcomes,
      questionById,
      (question) => question.knowledgeSource,
      statsOptions,
    ),
    strata,
    providerErrors,
    missingPredictions,
    questionOutcomes: outcomes,
  };
}

/* ------------------------------------------------------------------ manifest */

export interface CragManifestDatasetOptions {
  id?: string;
  split?: "validation" | "public_test" | "combined";
  nDocuments?: number;
  upstreamRef?: string;
  license?: string;
  accessStatus?: string;
  splitRule?: string;
}

function sanitizeSuiteSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-");
}

function resolveSplitLabel(
  questions: readonly CragQuestion[],
  explicit: CragManifestDatasetOptions["split"],
): "validation" | "public_test" | "combined" {
  if (explicit !== undefined) return explicit;
  let hasValidation = false;
  let hasPublicTest = false;
  for (const question of questions) {
    if (question.split === CRAG_SPLIT_PUBLIC_TEST) hasPublicTest = true;
    else hasValidation = true;
  }
  if (hasValidation && hasPublicTest) return "combined";
  if (hasValidation) return "validation";
  return "public_test";
}

function countUniqueCragPassages(questions: readonly CragQuestion[]): number {
  const ids = new Set<string>();
  for (const question of questions) {
    for (const passage of question.passages ?? []) ids.add(passage.id);
  }
  return ids.size;
}

function cragSuite(
  id: string,
  summary: CragMetricSummary,
  metric: string,
  providerErrors: number,
): SuiteResultReceipt {
  let status: SuiteStatus;
  if (summary.n === 0) status = "skipped";
  else if (providerErrors > 0) status = "degraded";
  else status = "complete";
  return {
    id,
    origin: "external",
    n: summary.n,
    primaryMetric: metric,
    score: summary.scoreMean,
    ci95: summary.ci95,
    lowSampleWarning: summary.lowSampleWarning,
    status,
  };
}

export interface BuildCragManifestInput {
  questions: readonly CragQuestion[];
  evaluation: CragEvaluationResult;
  manifest: ExternalManifestConfig;
  dataset?: CragManifestDatasetOptions;
}

export interface CragManifestResult {
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
}

export function buildCragManifest(input: BuildCragManifestInput): CragManifestResult {
  const { questions, evaluation } = input;
  const datasetOptions = input.dataset ?? {};
  const split = resolveSplitLabel(questions, datasetOptions.split);
  const splitRule =
    datasetOptions.splitRule ??
    `CRAG accessible validation (split 0) + public test (split 1); ${CRAG_PRIVATE_TEST_NOTE}`;
  const datasetId =
    datasetOptions.id ??
    (split === "validation"
      ? "crag_validation"
      : split === "public_test"
        ? "crag_public_test"
        : "crag_accessible");
  const dataset: DatasetReceipt = {
    id: datasetId,
    origin: "external",
    upstreamRef: datasetOptions.upstreamRef ?? CRAG_UPSTREAM_REF,
    license: datasetOptions.license ?? CRAG_LICENSE,
    accessStatus:
      datasetOptions.accessStatus ??
      `accessible_${questions.length}_of_${CRAG_TOTAL_QUESTIONS}`,
    contentSha256: computeContentDigest(questions),
    splitHash: computeContentDigest({
      split,
      splitRule,
      questionSplits: questions.map((question) => ({
        id: question.id,
        split: question.split,
      })),
    }),
    splitRule,
    nDocuments: datasetOptions.nDocuments ?? countUniqueCragPassages(questions),
    nQueries: questions.length,
  };

  const metric =
    evaluation.mode === "auto_eval" ? "crag_auto_eval_score" : "crag_official_score";
  const arm = sanitizeSuiteSegment(evaluation.arm);
  const suites: SuiteResultReceipt[] = [
    cragSuite(
      `crag/${arm}/overall`,
      evaluation.overall,
      metric,
      evaluation.providerErrors,
    ),
  ];
  for (const domain of CRAG_DOMAINS) {
    suites.push(
      cragSuite(
        `crag/${arm}/domain/${sanitizeSuiteSegment(domain)}`,
        evaluation.byDomain[domain],
        metric,
        evaluation.providerErrors,
      ),
    );
  }
  for (const type of CRAG_QUESTION_TYPES) {
    suites.push(
      cragSuite(
        `crag/${arm}/type/${sanitizeSuiteSegment(type)}`,
        evaluation.byQuestionType[type],
        metric,
        evaluation.providerErrors,
      ),
    );
  }
  for (const bucket of CRAG_STATIC_OR_DYNAMIC) {
    suites.push(
      cragSuite(
        `crag/${arm}/static_or_dynamic/${sanitizeSuiteSegment(bucket)}`,
        evaluation.byStaticOrDynamic[bucket],
        metric,
        evaluation.providerErrors,
      ),
    );
  }
  for (const popularity of CRAG_POPULARITY_BUCKETS) {
    suites.push(
      cragSuite(
        `crag/${arm}/popularity/${sanitizeSuiteSegment(popularity)}`,
        evaluation.byPopularity[popularity],
        metric,
        evaluation.providerErrors,
      ),
    );
  }
  for (const source of CRAG_KNOWLEDGE_SOURCES) {
    suites.push(
      cragSuite(
        `crag/${arm}/knowledge_source/${sanitizeSuiteSegment(source)}`,
        evaluation.byKnowledgeSource[source],
        metric,
        evaluation.providerErrors,
      ),
    );
  }

  const manifestConfig: ExternalManifestConfig = {
    ...input.manifest,
    accounting: {
      ...input.manifest.accounting,
      providerErrors: evaluation.providerErrors,
      skippedCases:
        input.manifest.accounting?.skippedCases ?? evaluation.missingPredictions,
      failedCases:
        input.manifest.accounting?.failedCases ?? evaluation.providerErrors,
    },
  };
  return buildVerifiedExternalManifest({
    manifest: manifestConfig,
    datasets: [dataset],
    suites,
  });
}

export interface CragBenchmarkOptions {
  arm: string;
  mode?: CragScoringMode;
  seed?: number;
  resamples?: number;
  manifest: ExternalManifestConfig;
  dataset?: CragManifestDatasetOptions;
}

export interface CragBenchmarkReport extends CragManifestResult {
  evaluation: CragEvaluationResult;
}

export function runCragBenchmark(
  questions: readonly CragQuestion[],
  predictions: readonly CragPrediction[],
  options: CragBenchmarkOptions,
): CragBenchmarkReport {
  const evaluation = evaluateCrag(questions, predictions, {
    arm: options.arm,
    mode: options.mode,
    seed: options.seed,
    resamples: options.resamples,
  });
  const built = buildCragManifest({
    questions,
    evaluation,
    manifest: options.manifest,
    dataset: options.dataset,
  });
  return { evaluation, manifest: built.manifest, verification: built.verification };
}
