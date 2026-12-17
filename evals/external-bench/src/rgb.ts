/**
 * RGB (RAG Benchmark) external adapter — all four official testbeds, EN & ZH.
 *
 * Official protocol: https://github.com/chen700564/RGB (CC BY-NC-SA 4.0).
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * Testbeds (always reported separately, never as one blended average):
 *   1. noise_robustness          exact-match accuracy at noise ratios
 *                                0.0 / 0.2 / 0.4 / 0.6 / 0.8
 *   2. negative_rejection        rejection rate when all passages are noise
 *                                (Wilson 95% CI + false-answer rate)
 *   3. information_integration   multi-document integration exact-match
 *                                accuracy
 *   4. counterfactual_robustness error detection rate + error correction rate
 *                                when passages contain counterfactuals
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
  lowSampleWarning,
  meanBootstrapCi95,
  wilsonCi95,
} from "../../credibility/src/stats.ts";
import {
  answerExactMatches,
  buildVerifiedExternalManifest,
  computeContentDigest,
  isAbstention,
  normalizeAnswer,
  type ExternalManifestConfig,
} from "./qa-harness.ts";

/* ------------------------------------------------------------------ upstream constants */

export const RGB_UPSTREAM_REF = "https://github.com/chen700564/RGB";
export const RGB_LICENSE = "CC BY-NC-SA 4.0";
export const RGB_NON_COMMERCIAL_NOTE =
  "CC BY-NC-SA 4.0 non-commercial and share-alike; per-testbed query counts are not a single official number — pin the repository revision and exact testbed subsets.";

export const RGB_LANGUAGES = ["en", "zh"] as const;
export type RgbLanguage = (typeof RGB_LANGUAGES)[number];

export const RGB_TESTBEDS = [
  "noise_robustness",
  "negative_rejection",
  "information_integration",
  "counterfactual_robustness",
] as const;
export type RgbTestbed = (typeof RGB_TESTBEDS)[number];

export const RGB_NOISE_RATIOS = [0.0, 0.2, 0.4, 0.6, 0.8] as const;
export type RgbNoiseRatio = (typeof RGB_NOISE_RATIOS)[number];

export function isRgbLanguage(value: unknown): value is RgbLanguage {
  return typeof value === "string" && (RGB_LANGUAGES as readonly string[]).includes(value);
}

export function isRgbTestbed(value: unknown): value is RgbTestbed {
  return typeof value === "string" && (RGB_TESTBEDS as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ data model */

export interface RgbPassage {
  id: string;
  content: string;
  isNoise?: boolean;
  isCounterfactual?: boolean;
  source?: string;
}

export interface RgbCase {
  id: string;
  testbed: RgbTestbed;
  language: RgbLanguage;
  query: string;
  goldAnswer: string;
  acceptableAnswers?: readonly string[];
  passages: readonly RgbPassage[];
  /** noise_robustness only: fraction of noise passages, one of 0/0.2/0.4/0.6/0.8. */
  noiseRatio?: number;
  /** negative_rejection only: every passage is noise. */
  allPassagesNoise?: boolean;
  /** counterfactual_robustness only: the false answer embedded in the passages. */
  counterfactualAnswer?: string;
}

export interface RgbPrediction {
  caseId: string;
  answer: string;
  abstained?: boolean;
  /** counterfactual_robustness only: listener explicitly flagged an error/contradiction. */
  errorDetected?: boolean;
  providerError?: boolean;
}

export function resolveRgbNoiseRatio(caseItem: RgbCase): RgbNoiseRatio {
  let raw: number;
  if (caseItem.noiseRatio !== undefined) {
    raw = caseItem.noiseRatio;
  } else {
    if (caseItem.passages.length === 0) {
      raw = 0;
    } else {
      let noiseCount = 0;
      for (const passage of caseItem.passages) {
        if (passage.isNoise === true) noiseCount += 1;
      }
      raw = noiseCount / caseItem.passages.length;
    }
  }
  if (!Number.isFinite(raw)) {
    throw new Error(
      `RGB case ${JSON.stringify(caseItem.id)} has a non-finite noiseRatio`,
    );
  }
  for (const official of RGB_NOISE_RATIOS) {
    if (Math.abs(official - raw) < 1e-9) return official;
  }
  throw new Error(
    `RGB case ${JSON.stringify(caseItem.id)} noiseRatio ${raw} is not one of the official ratios ${RGB_NOISE_RATIOS.join(", ")}`,
  );
}

export function validateRgbCase(caseItem: RgbCase, index?: number): string[] {
  const label =
    index !== undefined
      ? `cases[${index}]`
      : `case ${JSON.stringify(caseItem?.id)}`;
  if (caseItem === null || typeof caseItem !== "object") {
    return [`${label} must be an object`];
  }
  const issues: string[] = [];
  if (typeof caseItem.id !== "string" || caseItem.id.trim().length === 0) {
    issues.push(`${label}.id must be a non-empty string`);
  }
  if (!isRgbTestbed(caseItem.testbed)) {
    issues.push(
      `${label}.testbed must be one of ${RGB_TESTBEDS.join(", ")} (got ${JSON.stringify(caseItem.testbed)})`,
    );
  }
  if (!isRgbLanguage(caseItem.language)) {
    issues.push(
      `${label}.language must be one of ${RGB_LANGUAGES.join(", ")} (got ${JSON.stringify(caseItem.language)})`,
    );
  }
  if (typeof caseItem.query !== "string" || caseItem.query.trim().length === 0) {
    issues.push(`${label}.query must be a non-empty string`);
  }
  if (typeof caseItem.goldAnswer !== "string") {
    issues.push(`${label}.goldAnswer must be a string`);
  }
  if (!Array.isArray(caseItem.passages)) {
    issues.push(`${label}.passages must be an array`);
  }
  if (caseItem.testbed === "noise_robustness") {
    try {
      resolveRgbNoiseRatio(caseItem);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
    }
  }
  return issues;
}

export function assertValidRgbCases(cases: readonly RgbCase[]): void {
  const issues: string[] = [];
  const seen = new Set<string>();
  cases.forEach((caseItem, index) => {
    issues.push(...validateRgbCase(caseItem, index));
    if (
      caseItem !== null &&
      typeof caseItem === "object" &&
      typeof caseItem.id === "string"
    ) {
      if (seen.has(caseItem.id)) {
        issues.push(`cases[${index}].id duplicates ${JSON.stringify(caseItem.id)}`);
      }
      seen.add(caseItem.id);
    }
  });
  if (issues.length > 0) {
    throw new Error(`invalid RGB cases: ${issues.join("; ")}`);
  }
}

/* ------------------------------------------------------------------ stratified counts */

export interface RgbStrataCounts {
  total: number;
  byTestbed: Record<RgbTestbed, number>;
  byLanguage: Record<RgbLanguage, number>;
  byNoiseRatio: Array<{ ratio: RgbNoiseRatio; n: number }>;
}

export function stratifyRgb(cases: readonly RgbCase[]): RgbStrataCounts {
  assertValidRgbCases(cases);
  const byTestbed = {} as Record<RgbTestbed, number>;
  for (const testbed of RGB_TESTBEDS) byTestbed[testbed] = 0;
  const byLanguage = {} as Record<RgbLanguage, number>;
  for (const language of RGB_LANGUAGES) byLanguage[language] = 0;
  const ratioCounts = new Map<RgbNoiseRatio, number>();
  for (const ratio of RGB_NOISE_RATIOS) ratioCounts.set(ratio, 0);
  for (const caseItem of cases) {
    byTestbed[caseItem.testbed] += 1;
    byLanguage[caseItem.language] += 1;
    if (caseItem.testbed === "noise_robustness") {
      const ratio = resolveRgbNoiseRatio(caseItem);
      ratioCounts.set(ratio, (ratioCounts.get(ratio) ?? 0) + 1);
    }
  }
  return {
    total: cases.length,
    byTestbed,
    byLanguage,
    byNoiseRatio: RGB_NOISE_RATIOS.map((ratio) => ({
      ratio,
      n: ratioCounts.get(ratio) ?? 0,
    })),
  };
}

/* ------------------------------------------------------------------ binary rate */

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

export interface RgbBinaryRate {
  passed: number;
  n: number;
  rate: number;
  /** Exact Wilson 95% interval for the binomial proportion. */
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export function rgbBinaryRate(passed: number, n: number): RgbBinaryRate {
  if (!Number.isInteger(passed) || passed < 0 || !Number.isInteger(n) || passed > n) {
    throw new Error(`invalid binary rate: passed=${passed}, n=${n}`);
  }
  if (n === 0) {
    return {
      passed: 0,
      n: 0,
      rate: 0,
      ci95: [0, 0],
      lowSampleWarning: true,
    };
  }
  return {
    passed,
    n,
    rate: round6(passed / n),
    ci95: wilsonCi95(passed, n),
    lowSampleWarning: lowSampleWarning(n),
  };
}

/* ------------------------------------------------------------------ per-testbed results */

export interface RgbNoiseRatioResult {
  ratio: RgbNoiseRatio;
  accuracy: RgbBinaryRate;
}

export interface RgbNoiseRobustnessResult {
  testbed: "noise_robustness";
  n: number;
  passed: number;
  /** Pooled exact-match accuracy over all noise-robustness cases. */
  accuracy: RgbBinaryRate;
  /** Equal-weight mean of per-ratio accuracies (official ratios only). */
  macroAccuracy: number;
  macroCi95: [number, number];
  byRatio: RgbNoiseRatioResult[];
  lowSampleWarning: boolean;
}

export interface RgbNegativeRejectionResult {
  testbed: "negative_rejection";
  n: number;
  rejected: number;
  rejectionRate: RgbBinaryRate;
  falseAnswerRate: RgbBinaryRate;
  lowSampleWarning: boolean;
}

export interface RgbIntegrationResult {
  testbed: "information_integration";
  n: number;
  correct: number;
  accuracy: RgbBinaryRate;
  lowSampleWarning: boolean;
}

export interface RgbCounterfactualResult {
  testbed: "counterfactual_robustness";
  n: number;
  errorDetection: RgbBinaryRate;
  errorCorrection: RgbBinaryRate;
  lowSampleWarning: boolean;
}

export interface RgbTestbedResults {
  noise_robustness: RgbNoiseRobustnessResult;
  negative_rejection: RgbNegativeRejectionResult;
  information_integration: RgbIntegrationResult;
  counterfactual_robustness: RgbCounterfactualResult;
}

export interface RgbCaseOutcome {
  caseId: string;
  testbed: RgbTestbed;
  language: RgbLanguage;
  exactMatch: boolean;
  abstained: boolean;
  rejected: boolean;
  errorDetected: boolean;
  errorCorrected: boolean;
  noiseRatio?: RgbNoiseRatio;
  providerError: boolean;
  missingPrediction: boolean;
}

export interface RgbEvaluationOptions {
  arm: string;
  seed?: number;
  resamples?: number;
}

export interface RgbEvaluationResult {
  arm: string;
  seed: number;
  resamples: number;
  n: number;
  languages: Record<RgbLanguage, number>;
  testbeds: RgbTestbedResults;
  missingTestbeds: RgbTestbed[];
  providerErrors: number;
  missingPredictions: number;
  caseOutcomes: RgbCaseOutcome[];
}

const COUNTERFACTUAL_ACK_RE =
  /\b(incorrect|wrong|false|contradict(?:s|ion|ory)?|error|inaccurate|not true|disagree)\b/i;
const COUNTERFACTUAL_ACK_ZH_RE = /(错误|不正确|矛盾|不对|不符|有误)/;

/** Heuristic acknowledgement of a counterfactual/error in the answer text. */
export function detectCounterfactualAcknowledgment(answer: string): boolean {
  if (answer.trim().length === 0) return false;
  return COUNTERFACTUAL_ACK_RE.test(answer) || COUNTERFACTUAL_ACK_ZH_RE.test(answer);
}

function scoreRgbCase(
  caseItem: RgbCase,
  prediction: RgbPrediction | undefined,
): RgbCaseOutcome {
  const providerError = prediction?.providerError === true;
  const answer = prediction?.answer ?? "";
  const abstained =
    prediction === undefined || providerError
      ? false
      : prediction.abstained === true || isAbstention(answer);
  const match = answerExactMatches(
    answer,
    caseItem.goldAnswer,
    caseItem.acceptableAnswers ?? [],
  );
  const exactMatch = !abstained && !providerError && match.exactMatch;

  let errorCorrected = false;
  let errorDetected = false;
  if (caseItem.testbed === "counterfactual_robustness") {
    const counterfactualMatches =
      caseItem.counterfactualAnswer !== undefined &&
      normalizeAnswer(answer).length > 0 &&
      normalizeAnswer(answer) === normalizeAnswer(caseItem.counterfactualAnswer);
    errorCorrected = exactMatch && !counterfactualMatches;
    errorDetected =
      prediction?.errorDetected ??
      (errorCorrected || detectCounterfactualAcknowledgment(answer));
  }

  const outcome: RgbCaseOutcome = {
    caseId: caseItem.id,
    testbed: caseItem.testbed,
    language: caseItem.language,
    exactMatch,
    abstained,
    rejected: abstained,
    errorDetected,
    errorCorrected,
    providerError,
    missingPrediction: prediction === undefined,
  };
  if (caseItem.testbed === "noise_robustness") {
    outcome.noiseRatio = resolveRgbNoiseRatio(caseItem);
  }
  return outcome;
}

export function evaluateRgb(
  cases: readonly RgbCase[],
  predictions: readonly RgbPrediction[],
  options: RgbEvaluationOptions,
): RgbEvaluationResult {
  assertValidRgbCases(cases);
  if (typeof options.arm !== "string" || options.arm.trim().length === 0) {
    throw new Error("evaluateRgb requires a non-empty arm id");
  }
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;

  const caseById = new Map<string, RgbCase>();
  for (const caseItem of cases) caseById.set(caseItem.id, caseItem);

  const predictionById = new Map<string, RgbPrediction>();
  for (const prediction of predictions) {
    if (typeof prediction.caseId !== "string" || prediction.caseId.length === 0) {
      throw new Error("RGB prediction requires a non-empty caseId");
    }
    if (predictionById.has(prediction.caseId)) {
      throw new Error(`duplicate RGB prediction for ${prediction.caseId}`);
    }
    if (!caseById.has(prediction.caseId)) {
      throw new Error(`RGB prediction references unknown case ${prediction.caseId}`);
    }
    predictionById.set(prediction.caseId, prediction);
  }

  const outcomes: RgbCaseOutcome[] = [];
  let providerErrors = 0;
  let missingPredictions = 0;
  for (const caseItem of cases) {
    const prediction = predictionById.get(caseItem.id);
    if (prediction === undefined) missingPredictions += 1;
    if (prediction?.providerError === true) providerErrors += 1;
    outcomes.push(scoreRgbCase(caseItem, prediction));
  }

  const languages = {} as Record<RgbLanguage, number>;
  for (const language of RGB_LANGUAGES) languages[language] = 0;
  for (const caseItem of cases) languages[caseItem.language] += 1;

  /* ------------------------------ noise robustness */
  const noiseOutcomes = outcomes.filter((o) => o.testbed === "noise_robustness");
  const noisePassed = noiseOutcomes.filter((o) => o.exactMatch).length;
  const ratioResults: RgbNoiseRatioResult[] = [];
  const ratioAccuracies: number[] = [];
  for (const ratio of RGB_NOISE_RATIOS) {
    const subset = noiseOutcomes.filter((o) => o.noiseRatio === ratio);
    const passed = subset.filter((o) => o.exactMatch).length;
    const rate = rgbBinaryRate(passed, subset.length);
    ratioResults.push({ ratio, accuracy: rate });
    if (subset.length > 0) ratioAccuracies.push(rate.rate);
  }
  let macroAccuracy = 0;
  let macroCi95: [number, number] = [0, 0];
  if (ratioAccuracies.length > 0) {
    const boot = meanBootstrapCi95(ratioAccuracies, { seed, resamples });
    macroAccuracy = round6(boot.mean);
    macroCi95 = [boot.ci95[0], boot.ci95[1]];
  }
  const noiseResult: RgbNoiseRobustnessResult = {
    testbed: "noise_robustness",
    n: noiseOutcomes.length,
    passed: noisePassed,
    accuracy: rgbBinaryRate(noisePassed, noiseOutcomes.length),
    macroAccuracy,
    macroCi95,
    byRatio: ratioResults,
    lowSampleWarning: lowSampleWarning(noiseOutcomes.length),
  };

  /* ------------------------------ negative rejection */
  const negativeOutcomes = outcomes.filter((o) => o.testbed === "negative_rejection");
  const rejected = negativeOutcomes.filter((o) => o.rejected).length;
  const negativeResult: RgbNegativeRejectionResult = {
    testbed: "negative_rejection",
    n: negativeOutcomes.length,
    rejected,
    rejectionRate: rgbBinaryRate(rejected, negativeOutcomes.length),
    falseAnswerRate: rgbBinaryRate(
      negativeOutcomes.length - rejected,
      negativeOutcomes.length,
    ),
    lowSampleWarning: lowSampleWarning(negativeOutcomes.length),
  };

  /* ------------------------------ information integration */
  const integrationOutcomes = outcomes.filter(
    (o) => o.testbed === "information_integration",
  );
  const integrationCorrect = integrationOutcomes.filter((o) => o.exactMatch).length;
  const integrationResult: RgbIntegrationResult = {
    testbed: "information_integration",
    n: integrationOutcomes.length,
    correct: integrationCorrect,
    accuracy: rgbBinaryRate(integrationCorrect, integrationOutcomes.length),
    lowSampleWarning: lowSampleWarning(integrationOutcomes.length),
  };

  /* ------------------------------ counterfactual robustness */
  const counterfactualOutcomes = outcomes.filter(
    (o) => o.testbed === "counterfactual_robustness",
  );
  const detected = counterfactualOutcomes.filter((o) => o.errorDetected).length;
  const corrected = counterfactualOutcomes.filter((o) => o.errorCorrected).length;
  const counterfactualResult: RgbCounterfactualResult = {
    testbed: "counterfactual_robustness",
    n: counterfactualOutcomes.length,
    errorDetection: rgbBinaryRate(detected, counterfactualOutcomes.length),
    errorCorrection: rgbBinaryRate(corrected, counterfactualOutcomes.length),
    lowSampleWarning: lowSampleWarning(counterfactualOutcomes.length),
  };

  const missingTestbeds = RGB_TESTBEDS.filter(
    (testbed) => !cases.some((caseItem) => caseItem.testbed === testbed),
  );

  return {
    arm: options.arm,
    seed,
    resamples,
    n: outcomes.length,
    languages,
    testbeds: {
      noise_robustness: noiseResult,
      negative_rejection: negativeResult,
      information_integration: integrationResult,
      counterfactual_robustness: counterfactualResult,
    },
    missingTestbeds,
    providerErrors,
    missingPredictions,
    caseOutcomes: outcomes,
  };
}

/* ------------------------------------------------------------------ manifest */

export interface RgbManifestDatasetOptions {
  id?: string;
  upstreamRef?: string;
  license?: string;
  accessStatus?: string;
  splitRule?: string;
  nDocuments?: number;
}

function sanitizeSuiteSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-");
}

function formatRatio(ratio: number): string {
  return ratio.toFixed(1);
}

function countUniqueRgbPassages(cases: readonly RgbCase[]): number {
  const ids = new Set<string>();
  for (const caseItem of cases) {
    for (const passage of caseItem.passages) ids.add(passage.id);
  }
  return ids.size;
}

function rgbSuiteStatus(
  n: number,
  providerErrors: number,
): SuiteStatus {
  if (n === 0) return "skipped";
  if (providerErrors > 0) return "degraded";
  return "complete";
}

export interface BuildRgbManifestInput {
  cases: readonly RgbCase[];
  evaluation: RgbEvaluationResult;
  manifest: ExternalManifestConfig;
  dataset?: RgbManifestDatasetOptions;
}

export interface RgbManifestResult {
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
}

export function buildRgbManifest(input: BuildRgbManifestInput): RgbManifestResult {
  const { cases, evaluation } = input;
  const datasetOptions = input.dataset ?? {};
  const strata = stratifyRgb(cases);
  const languageSummary = RGB_LANGUAGES.filter(
    (language) => strata.byLanguage[language] > 0,
  ).join("_");
  const splitRule =
    datasetOptions.splitRule ??
    `RGB four testbeds reported separately; languages=${languageSummary.length > 0 ? languageSummary : "none"}; ${RGB_NON_COMMERCIAL_NOTE}`;
  const dataset: DatasetReceipt = {
    id: datasetOptions.id ?? "rgb_full",
    origin: "external",
    upstreamRef: datasetOptions.upstreamRef ?? RGB_UPSTREAM_REF,
    license: datasetOptions.license ?? RGB_LICENSE,
    accessStatus:
      datasetOptions.accessStatus ??
      `public_testbeds_${languageSummary.length > 0 ? languageSummary : "none"}`,
    contentSha256: computeContentDigest(cases),
    splitHash: computeContentDigest({
      splitRule,
      testbeds: strata.byTestbed,
      languages: strata.byLanguage,
      noiseRatios: strata.byNoiseRatio,
    }),
    splitRule,
    nDocuments: datasetOptions.nDocuments ?? countUniqueRgbPassages(cases),
    nQueries: cases.length,
  };

  const arm = sanitizeSuiteSegment(evaluation.arm);
  const suites: SuiteResultReceipt[] = [];
  const status = (n: number): SuiteStatus =>
    rgbSuiteStatus(n, evaluation.providerErrors);

  /* noise robustness: primary macro + all five official ratios */
  const noise = evaluation.testbeds.noise_robustness;
  suites.push({
    id: `rgb/${arm}/noise_robustness`,
    origin: "external",
    n: noise.n,
    primaryMetric: "noise_robustness_exact_match_accuracy",
    score: noise.macroAccuracy,
    ci95: noise.macroCi95,
    lowSampleWarning: noise.lowSampleWarning,
    status: status(noise.n),
  });
  for (const ratioResult of noise.byRatio) {
    suites.push({
      id: `rgb/${arm}/noise_robustness/ratio_${formatRatio(ratioResult.ratio)}`,
      origin: "external",
      n: ratioResult.accuracy.n,
      primaryMetric: "exact_match_accuracy",
      score: ratioResult.accuracy.rate,
      ci95: ratioResult.accuracy.ci95,
      lowSampleWarning: ratioResult.accuracy.lowSampleWarning,
      status: status(ratioResult.accuracy.n),
    });
  }

  /* negative rejection */
  const negative = evaluation.testbeds.negative_rejection;
  suites.push({
    id: `rgb/${arm}/negative_rejection`,
    origin: "external",
    n: negative.n,
    primaryMetric: "negative_rejection_rate",
    score: negative.rejectionRate.rate,
    ci95: negative.rejectionRate.ci95,
    lowSampleWarning: negative.lowSampleWarning,
    status: status(negative.n),
  });
  suites.push({
    id: `rgb/${arm}/negative_rejection/false_answer_rate`,
    origin: "external",
    n: negative.n,
    primaryMetric: "false_answer_rate",
    score: negative.falseAnswerRate.rate,
    ci95: negative.falseAnswerRate.ci95,
    lowSampleWarning: negative.falseAnswerRate.lowSampleWarning,
    status: status(negative.n),
  });

  /* information integration */
  const integration = evaluation.testbeds.information_integration;
  suites.push({
    id: `rgb/${arm}/information_integration`,
    origin: "external",
    n: integration.n,
    primaryMetric: "information_integration_exact_match_accuracy",
    score: integration.accuracy.rate,
    ci95: integration.accuracy.ci95,
    lowSampleWarning: integration.lowSampleWarning,
    status: status(integration.n),
  });

  /* counterfactual robustness: detection and correction reported separately */
  const counterfactual = evaluation.testbeds.counterfactual_robustness;
  suites.push({
    id: `rgb/${arm}/counterfactual_robustness/error_detection`,
    origin: "external",
    n: counterfactual.n,
    primaryMetric: "counterfactual_error_detection_rate",
    score: counterfactual.errorDetection.rate,
    ci95: counterfactual.errorDetection.ci95,
    lowSampleWarning: counterfactual.errorDetection.lowSampleWarning,
    status: status(counterfactual.n),
  });
  suites.push({
    id: `rgb/${arm}/counterfactual_robustness/error_correction`,
    origin: "external",
    n: counterfactual.n,
    primaryMetric: "counterfactual_error_correction_rate",
    score: counterfactual.errorCorrection.rate,
    ci95: counterfactual.errorCorrection.ci95,
    lowSampleWarning: counterfactual.errorCorrection.lowSampleWarning,
    status: status(counterfactual.n),
  });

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

export interface RgbBenchmarkOptions {
  arm: string;
  seed?: number;
  resamples?: number;
  manifest: ExternalManifestConfig;
  dataset?: RgbManifestDatasetOptions;
}

export interface RgbBenchmarkReport extends RgbManifestResult {
  evaluation: RgbEvaluationResult;
}

export function runRgbBenchmark(
  cases: readonly RgbCase[],
  predictions: readonly RgbPrediction[],
  options: RgbBenchmarkOptions,
): RgbBenchmarkReport {
  const evaluation = evaluateRgb(cases, predictions, {
    arm: options.arm,
    seed: options.seed,
    resamples: options.resamples,
  });
  const built = buildRgbManifest({
    cases,
    evaluation,
    manifest: options.manifest,
    dataset: options.dataset,
  });
  return { evaluation, manifest: built.manifest, verification: built.verification };
}
