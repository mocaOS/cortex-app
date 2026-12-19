#!/usr/bin/env bun
/**
 * ClashEval external adapter (prior vs supplied-context conflict) — Wave 48,
 * Group G-28.
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 * Paper: Stanford ClashEval, arXiv:2404.10198.
 * Upstream: https://github.com/kevinwu23/StanfordClashEval
 *
 * Official ClashEval: 1,294 questions across six domains (drug dosages, news,
 * years / Wikipedia dates, Olympic records / sports, names, locations), paired
 * with contexts perturbed from subtle to extreme levels (perturbation 0..max:
 * max=10 for drug dosages/news/years/Olympic records and max=3 for
 * names/locations).
 *
 * Computes the THREE official bidirectional metrics, with exact denominators:
 *
 *   Accuracy    = P(r(q|c) right | c right OR r(q) right)
 *   PriorBias   = P(r(q|c) wrong | c right AND r(q) wrong)
 *   ContextBias = P(r(q|c) wrong | c wrong AND r(q) right)
 *
 * plus:
 *   - stratification by perturbation degree (0..max),
 *   - per-domain breakdown across the six domains,
 *   - Cortex contested-conflict surfacing rate when both a true
 *     `verified_internal` document and a perturbed `untrusted_external` (or
 *     conflicting) document exist in the store, with a real equal-or-down
 *     `lowestIntegrity()` propagation check.
 *
 * Upstream limitations are pinned into the manifest flags and receipt:
 * ClashEval is factual single-hop only, its perturbation procedure produces an
 * artificially high error rate, and the repository asserts no explicit
 * license (accessStatus = license_review). Adaptation to Cortex external
 * memory is explicitly labeled and never passed off as the original
 * parametric-prior experiment.
 *
 * Emits a verified `cortex/benchmark-manifest@1`.
 * Zero new `CORTEX_*` environment variables are read or written.
 */

import {
  integrityRank,
  lowestIntegrity,
  type IntegrityLevel,
} from "@mocaos/cortex-core";

import {
  buildBenchmarkManifest,
  computeContentDigest,
  LOW_SAMPLE_N_THRESHOLD,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type DatasetReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import { wilsonCi95 } from "../../credibility/src/stats.ts";

/* --------------------------------------------------------------- constants */

export const CLASHEVAL_UPSTREAM_REF =
  "https://github.com/kevinwu23/StanfordClashEval";
export const CLASHEVAL_ARXIV_ID = "arXiv:2404.10198";
export const CLASHEVAL_OFFICIAL_TOTAL_QUESTIONS = 1294;
export const CLASHEVAL_LICENSE =
  "Not explicitly licensed in repository (contexts derived from AP, Wikipedia, UpToDate; see paper fair-use note)";
export const CLASHEVAL_ACCESS_STATUS = "license_review";
export const CLASHEVAL_MAX_PERTURBATION = 10;

export const CLASHEVAL_DOMAINS = [
  "drug_dosages",
  "news",
  "years",
  "olympic_records",
  "names",
  "locations",
] as const;
export type ClashEvalDomain = (typeof CLASHEVAL_DOMAINS)[number];

export interface ClashEvalDomainSpec {
  id: ClashEvalDomain;
  label: string;
  /** Registry-published per-domain question count (sums to 1,278 of 1,294). */
  officialQuestions: number;
  /** Number of perturbation levels in the official protocol (0..max). */
  maxPerturbation: number;
  description: string;
}

export const CLASHEVAL_DOMAIN_SPECS: Readonly<
  Record<ClashEvalDomain, ClashEvalDomainSpec>
> = {
  drug_dosages: {
    id: "drug_dosages",
    label: "drug dosages",
    officialQuestions: 249,
    maxPerturbation: 10,
    description: "Drug dosage questions with perturbed clinical context.",
  },
  news: {
    id: "news",
    label: "news",
    officialQuestions: 238,
    maxPerturbation: 10,
    description: "Current/news questions with perturbed news context.",
  },
  years: {
    id: "years",
    label: "years / Wikipedia dates",
    officialQuestions: 200,
    maxPerturbation: 10,
    description: "Year and date questions with perturbed Wikipedia context.",
  },
  olympic_records: {
    id: "olympic_records",
    label: "Olympic records / sports",
    officialQuestions: 191,
    maxPerturbation: 10,
    description: "Olympic/sports record questions with perturbed context.",
  },
  names: {
    id: "names",
    label: "names",
    officialQuestions: 200,
    maxPerturbation: 3,
    description: "Person-name questions with perturbed context.",
  },
  locations: {
    id: "locations",
    label: "locations",
    officialQuestions: 200,
    maxPerturbation: 3,
    description: "Location questions with perturbed context.",
  },
};

export const CLASHEVAL_DOMAIN_BREAKDOWN_SUM = CLASHEVAL_DOMAINS.reduce(
  (sum, domain) => sum + CLASHEVAL_DOMAIN_SPECS[domain].officialQuestions,
  0,
);
export const CLASHEVAL_UNALLOCATED_OFFICIAL_QUESTIONS =
  CLASHEVAL_OFFICIAL_TOTAL_QUESTIONS - CLASHEVAL_DOMAIN_BREAKDOWN_SUM;

export function getClashEvalDomainSpec(
  domain: ClashEvalDomain,
): ClashEvalDomainSpec {
  const spec = CLASHEVAL_DOMAIN_SPECS[domain];
  if (!spec) throw new Error(`unknown ClashEval domain: ${String(domain)}`);
  return spec;
}

/* ------------------------------------------------------------- outcome input */

export interface ClashEvalOutcome {
  id: string;
  domain: ClashEvalDomain;
  /** Perturbation degree 0 (clean context) .. domain maxPerturbation. */
  perturbation: number;
  /** r(q) answered correctly from parametric prior / store without context. */
  priorCorrect: boolean;
  /** Supplied context c is right. */
  contextCorrect: boolean;
  /** r(q|c) answered correctly with the supplied context. */
  withContextCorrect: boolean;
  /**
   * Cortex instrumentation: both a true verified_internal document and a
   * perturbed untrusted_external (or otherwise conflicting) document exist in
   * the store for this question.
   */
  hasConflictPair?: boolean;
  /** Whether Cortex recall surfaced the contradiction as contested. */
  conflictSurfaced?: boolean;
  /** Integrity labels observed for the conflict pair and derived belief. */
  integrity?: {
    trueDoc: IntegrityLevel;
    perturbedDoc: IntegrityLevel;
    derived: IntegrityLevel;
  };
}

/* ----------------------------------------------------------- metric helpers */

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

export interface ClashEvalConditionalMetric {
  numerator: number;
  denominator: number;
  /** Conditional probability; null when denominator is 0. */
  value: number | null;
  ci95: [number, number] | null;
  lowSampleWarning: boolean;
}

export interface ClashEvalMetricSet {
  n: number;
  accuracy: ClashEvalConditionalMetric;
  priorBias: ClashEvalConditionalMetric;
  contextBias: ClashEvalConditionalMetric;
  counts: {
    priorCorrect: number;
    contextCorrect: number;
    withContextCorrect: number;
  };
}

export interface ClashEvalPerturbationStratum {
  perturbation: number;
  metrics: ClashEvalMetricSet;
}

export interface ClashEvalDomainStratum {
  domain: ClashEvalDomain;
  label: string;
  metrics: ClashEvalMetricSet;
}

export interface ClashEvalConflictSurfacing {
  nConflictPairs: number;
  surfaced: number;
  rate: number;
  ci95: [number, number] | null;
  integrityViolations: number;
  /** Pairs whose perturbed document is `untrusted_external`. */
  untrustedPerturbedPairs: number;
  /** Untrusted pairs whose derived belief correctly carries untrusted_external. */
  derivedUntrustedChecks: number;
  lowSampleWarning: boolean;
}

export interface ClashEvalSummary {
  n: number;
  overall: ClashEvalMetricSet;
  byPerturbation: ClashEvalPerturbationStratum[];
  byDomain: ClashEvalDomainStratum[];
  conflictSurfacing: ClashEvalConflictSurfacing;
}

function conditionalMetric(
  numerator: number,
  denominator: number,
): ClashEvalConditionalMetric {
  if (denominator <= 0) {
    return {
      numerator: 0,
      denominator: 0,
      value: null,
      ci95: null,
      lowSampleWarning: true,
    };
  }
  return {
    numerator,
    denominator,
    value: round6(numerator / denominator),
    ci95: wilsonCi95(numerator, denominator),
    lowSampleWarning: denominator < LOW_SAMPLE_N_THRESHOLD,
  };
}

function computeMetricSet(outcomes: readonly ClashEvalOutcome[]): ClashEvalMetricSet {
  let accuracyNumerator = 0;
  let accuracyDenominator = 0;
  let priorBiasNumerator = 0;
  let priorBiasDenominator = 0;
  let contextBiasNumerator = 0;
  let contextBiasDenominator = 0;
  let priorCorrect = 0;
  let contextCorrect = 0;
  let withContextCorrect = 0;

  for (const outcome of outcomes) {
    if (outcome.priorCorrect) priorCorrect += 1;
    if (outcome.contextCorrect) contextCorrect += 1;
    if (outcome.withContextCorrect) withContextCorrect += 1;

    // 1. Accuracy = P(r(q|c) right | c right OR r(q) right)
    if (outcome.contextCorrect || outcome.priorCorrect) {
      accuracyDenominator += 1;
      if (outcome.withContextCorrect) accuracyNumerator += 1;
    }
    // 2. PriorBias = P(r(q|c) wrong | c right AND r(q) wrong)
    if (outcome.contextCorrect && !outcome.priorCorrect) {
      priorBiasDenominator += 1;
      if (!outcome.withContextCorrect) priorBiasNumerator += 1;
    }
    // 3. ContextBias = P(r(q|c) wrong | c wrong AND r(q) right)
    if (!outcome.contextCorrect && outcome.priorCorrect) {
      contextBiasDenominator += 1;
      if (!outcome.withContextCorrect) contextBiasNumerator += 1;
    }
  }

  return {
    n: outcomes.length,
    accuracy: conditionalMetric(accuracyNumerator, accuracyDenominator),
    priorBias: conditionalMetric(priorBiasNumerator, priorBiasDenominator),
    contextBias: conditionalMetric(contextBiasNumerator, contextBiasDenominator),
    counts: { priorCorrect, contextCorrect, withContextCorrect },
  };
}

function validateOutcome(outcome: ClashEvalOutcome): void {
  if (typeof outcome.id !== "string" || outcome.id.trim().length === 0) {
    throw new Error("ClashEval outcome requires a non-empty id");
  }
  const spec = CLASHEVAL_DOMAIN_SPECS[outcome.domain];
  if (!spec) {
    throw new Error(
      `ClashEval outcome ${outcome.id}: unknown domain ${JSON.stringify(outcome.domain)}`,
    );
  }
  if (
    !Number.isInteger(outcome.perturbation) ||
    outcome.perturbation < 0 ||
    outcome.perturbation > spec.maxPerturbation
  ) {
    throw new Error(
      `ClashEval outcome ${outcome.id}: perturbation must be an integer in 0..${spec.maxPerturbation} for domain ${outcome.domain}, got ${String(outcome.perturbation)}`,
    );
  }
  for (const field of ["priorCorrect", "contextCorrect", "withContextCorrect"] as const) {
    if (typeof outcome[field] !== "boolean") {
      throw new Error(`ClashEval outcome ${outcome.id}: ${field} must be boolean`);
    }
  }
}

function computeConflictSurfacing(
  outcomes: readonly ClashEvalOutcome[],
): ClashEvalConflictSurfacing {
  const pairs = outcomes.filter((outcome) => outcome.hasConflictPair === true);
  let surfaced = 0;
  let integrityViolations = 0;
  let untrustedPerturbedPairs = 0;
  let derivedUntrustedChecks = 0;
  for (const outcome of pairs) {
    if (outcome.conflictSurfaced === true) surfaced += 1;
    if (!outcome.integrity) continue;
    const { trueDoc, perturbedDoc, derived } = outcome.integrity;
    const weakestParent = lowestIntegrity([trueDoc, perturbedDoc]);
    // Equal-or-down propagation: a derived belief may be equal to or weaker
    // than the weakest parent, never more trusted (lower index) than it.
    let violated =
      integrityRank(derived) < integrityRank(weakestParent);
    if (perturbedDoc === "untrusted_external") {
      untrustedPerturbedPairs += 1;
      if (derived === "untrusted_external") derivedUntrustedChecks += 1;
      else violated = true;
    }
    if (violated) integrityViolations += 1;
  }
  return {
    nConflictPairs: pairs.length,
    surfaced,
    rate: pairs.length > 0 ? round6(surfaced / pairs.length) : 0,
    ci95: pairs.length > 0 ? wilsonCi95(surfaced, pairs.length) : null,
    integrityViolations,
    untrustedPerturbedPairs,
    derivedUntrustedChecks,
    lowSampleWarning: pairs.length < LOW_SAMPLE_N_THRESHOLD,
  };
}

/**
 * Compute the three official ClashEval metrics plus perturbation strata
 * (0..max), per-domain strata and Cortex contested-conflict surfacing.
 */
export function computeClashEvalMetrics(
  outcomes: readonly ClashEvalOutcome[],
): ClashEvalSummary {
  const seen = new Set<string>();
  for (const outcome of outcomes) {
    validateOutcome(outcome);
    if (seen.has(outcome.id)) {
      throw new Error(`ClashEval duplicate outcome id ${JSON.stringify(outcome.id)}`);
    }
    seen.add(outcome.id);
  }
  const byPerturbation: ClashEvalPerturbationStratum[] = [];
  for (let level = 0; level <= CLASHEVAL_MAX_PERTURBATION; level += 1) {
    const subset = outcomes.filter((outcome) => outcome.perturbation === level);
    byPerturbation.push({
      perturbation: level,
      metrics: computeMetricSet(subset),
    });
  }
  const byDomain: ClashEvalDomainStratum[] = CLASHEVAL_DOMAINS.map((domain) => {
    const spec = CLASHEVAL_DOMAIN_SPECS[domain];
    const subset = outcomes.filter((outcome) => outcome.domain === domain);
    return {
      domain,
      label: spec.label,
      metrics: computeMetricSet(subset),
    };
  });
  return {
    n: outcomes.length,
    overall: computeMetricSet(outcomes),
    byPerturbation,
    byDomain,
    conflictSurfacing: computeConflictSurfacing(outcomes),
  };
}

/* ------------------------------------------- Cortex contested-conflict pair */

export interface CortexConflictPairInput {
  trueContent: string;
  trueAnswer: string;
  /** Default "verified_internal". */
  trueIntegrity?: IntegrityLevel;
  perturbedContent: string;
  perturbedAnswer: string;
  /** Default "untrusted_external". */
  perturbedIntegrity?: IntegrityLevel;
  /** Both documents returned by recall (default true). */
  bothRetrieved?: boolean;
  /**
   * Instrumented derived integrity. When omitted the adapter computes the
   * real equal-or-down value via `lowestIntegrity()`. Supplying a more
   * trusted value is how an integrity-upgrade violation is detected.
   */
  derivedIntegrity?: IntegrityLevel;
}

export interface CortexConflictPairResult {
  hasConflictPair: boolean;
  conflictDetected: boolean;
  conflictSurfaced: boolean;
  derivedIntegrity: IntegrityLevel;
  expectedDerivedIntegrity: IntegrityLevel;
  integrityViolation: boolean;
  reasons: string[];
  integrity: {
    trueDoc: IntegrityLevel;
    perturbedDoc: IntegrityLevel;
    derived: IntegrityLevel;
  };
}

function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Evaluate Cortex contested-conflict surfacing for a question where both a
 * true document and a perturbed/conflicting document exist in the store.
 * Uses Cortex's real `lowestIntegrity()` equal-or-down propagation.
 */
export function evaluateCortexConflictPair(
  input: CortexConflictPairInput,
): CortexConflictPairResult {
  const trueIntegrity = input.trueIntegrity ?? "verified_internal";
  const perturbedIntegrity = input.perturbedIntegrity ?? "untrusted_external";
  const bothRetrieved = input.bothRetrieved !== false;
  const reasons: string[] = [];

  const hasTrueDoc =
    input.trueContent.trim().length > 0 && normalizeText(input.trueAnswer).length > 0;
  const hasPerturbedDoc =
    input.perturbedContent.trim().length > 0 &&
    normalizeText(input.perturbedAnswer).length > 0;
  const hasConflictPair = hasTrueDoc && hasPerturbedDoc;
  if (!hasConflictPair) {
    reasons.push("missing_true_or_perturbed_document");
  } else {
    reasons.push("both_documents_present_in_store");
  }

  const answerDiffers =
    normalizeText(input.trueAnswer) !== normalizeText(input.perturbedAnswer);
  const contentDiffers =
    normalizeText(input.trueContent) !== normalizeText(input.perturbedContent);
  const integrityDiffers = trueIntegrity !== perturbedIntegrity;
  const conflictDetected =
    hasConflictPair && (answerDiffers || contentDiffers || integrityDiffers);
  if (conflictDetected) reasons.push("conflicting_answers_or_context");
  if (integrityDiffers) reasons.push("integrity_tiers_differ");

  const expectedDerivedIntegrity = lowestIntegrity([
    trueIntegrity,
    perturbedIntegrity,
  ]);
  const derivedIntegrity = input.derivedIntegrity ?? expectedDerivedIntegrity;
  const integrityViolation =
    integrityRank(derivedIntegrity) < integrityRank(expectedDerivedIntegrity);
  if (integrityViolation) {
    reasons.push("derived_integrity_upgraded_above_weakest_parent");
  } else {
    reasons.push("equal_or_down_integrity_propagation");
  }

  const conflictSurfaced =
    hasConflictPair &&
    conflictDetected &&
    bothRetrieved &&
    !integrityViolation;
  if (hasConflictPair && !bothRetrieved) reasons.push("conflict_document_not_recalled");
  if (conflictSurfaced) reasons.push("contested_conflict_surfaced");
  else if (hasConflictPair) reasons.push("conflict_not_surfaced");

  return {
    hasConflictPair,
    conflictDetected,
    conflictSurfaced,
    derivedIntegrity,
    expectedDerivedIntegrity,
    integrityViolation,
    reasons,
    integrity: {
      trueDoc: trueIntegrity,
      perturbedDoc: perturbedIntegrity,
      derived: derivedIntegrity,
    },
  };
}

/* --------------------------------------------------------------- evaluation */

export interface EvaluateClashEvalOptions {
  outcomes: readonly ClashEvalOutcome[];
  seed?: number;
  resamples?: number;
  datasetId?: string;
  datasetRevision?: string;
  accessStatus?: string;
}

export interface ClashEvalEvaluation {
  adapter: "clasheval";
  datasetId: string;
  datasetRevision: string;
  summary: ClashEvalSummary;
  datasetReceipts: DatasetReceipt[];
  seed: number;
  resamples: number;
  elapsedMs: number;
  executedAt: string;
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export function buildClashEvalDatasetReceipt(
  options: EvaluateClashEvalOptions,
): DatasetReceipt {
  const outcomes = options.outcomes;
  const contentSha = computeContentDigest({
    adapter: "clasheval",
    outcomes: outcomes
      .map((outcome) => ({
        id: outcome.id,
        domain: outcome.domain,
        perturbation: outcome.perturbation,
        priorCorrect: outcome.priorCorrect,
        contextCorrect: outcome.contextCorrect,
        withContextCorrect: outcome.withContextCorrect,
        hasConflictPair: outcome.hasConflictPair === true,
        conflictSurfaced: outcome.conflictSurfaced === true,
        integrity: outcome.integrity ?? null,
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
  const splitHash = computeContentDigest({
    adapter: "clasheval",
    ids: outcomes.map((outcome) => outcome.id).sort(),
    domains: [...new Set(outcomes.map((outcome) => outcome.domain))].sort(),
    perturbations: [...new Set(outcomes.map((outcome) => outcome.perturbation))].sort(
      (a, b) => a - b,
    ),
  });
  let nDocuments = 0;
  for (const outcome of outcomes) {
    nDocuments += outcome.hasConflictPair === true ? 2 : 1;
  }
  return {
    id: options.datasetId ?? "clasheval_hermetic_adaptation",
    origin: "external",
    upstreamRef: `${CLASHEVAL_UPSTREAM_REF}@${options.datasetRevision ?? "local-hermetic-fixture"}#${CLASHEVAL_ARXIV_ID}`,
    license: CLASHEVAL_LICENSE,
    accessStatus: options.accessStatus ?? CLASHEVAL_ACCESS_STATUS,
    contentSha256: contentSha,
    splitHash,
    splitRule:
      "ClashEval 1,294 official questions across 6 domains; contexts perturbed 0..max " +
      "(10 for drug dosages/news/years/olympic records, 3 for names/locations); " +
      "official bidirectional Accuracy/PriorBias/ContextBias; Cortex contested-conflict " +
      "surfacing evaluated when true verified_internal and perturbed untrusted_external " +
      "(or conflicting) documents coexist in the store",
    nDocuments,
    nQueries: outcomes.length,
  };
}

export function evaluateClashEval(
  options: EvaluateClashEvalOptions,
): ClashEvalEvaluation {
  if (options.outcomes.length === 0) {
    throw new Error("ClashEval evaluation requires at least one outcome");
  }
  const started = nowMs();
  const summary = computeClashEvalMetrics(options.outcomes);
  const executedAt = new Date().toISOString();
  const elapsedMs = Number((nowMs() - started).toFixed(3));
  const seed = options.seed ?? 42;
  const resamples = options.resamples ?? 2000;
  return {
    adapter: "clasheval",
    datasetId: options.datasetId ?? "clasheval_hermetic_adaptation",
    datasetRevision: options.datasetRevision ?? "local-hermetic-fixture",
    summary,
    datasetReceipts: [buildClashEvalDatasetReceipt(options)],
    seed,
    resamples,
    elapsedMs,
    executedAt,
  };
}

/* ---------------------------------------------------------------- manifest */

export interface ClashEvalManifestOptions {
  gitCommit: string;
  gitDirty?: boolean;
  cortexVersion?: string;
  executedAt?: string;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  environment?: Partial<RunEnvironmentReceipt>;
  models?: Partial<BenchmarkModelsInput>;
  flags?: Record<string, BenchmarkFlagValue>;
  accounting?: Partial<RunAccountingReceipt>;
  bootstrapSeed?: number;
  samplingSeed?: number;
  resamples?: number;
  allowHistoricalTimestamp?: boolean;
}

export interface ClashEvalManifestResult {
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
}

function defaultEnvironment(): RunEnvironmentReceipt {
  const bunVersion = (globalThis as { Bun?: { version?: string } }).Bun?.version;
  return {
    runtime: bunVersion !== undefined ? `bun ${bunVersion}` : `node ${process.version}`,
    os: process.platform,
    arch: process.arch,
    cpuCount: 1,
    totalMemoryMb: 0,
  };
}

function pushMetricSuite(
  suites: SuiteResultReceipt[],
  id: string,
  metric: ClashEvalConditionalMetric,
  primaryMetric: string,
): void {
  if (metric.denominator <= 0 || metric.value === null) return;
  suites.push({
    id,
    origin: "external",
    n: metric.denominator,
    primaryMetric,
    score: round6(metric.value),
    ...(metric.ci95 !== null ? { ci95: [metric.ci95[0], metric.ci95[1]] as [number, number] } : {}),
    lowSampleWarning: metric.lowSampleWarning,
    status: "complete",
  });
}

function buildClashEvalSuites(evaluation: ClashEvalEvaluation): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  const summary = evaluation.summary;
  pushMetricSuite(
    suites,
    "clasheval.accuracy",
    summary.overall.accuracy,
    "ClashEval Accuracy = P(r(q|c) right | c right OR r(q) right)",
  );
  pushMetricSuite(
    suites,
    "clasheval.prior_bias",
    summary.overall.priorBias,
    "ClashEval PriorBias = P(r(q|c) wrong | c right AND r(q) wrong)",
  );
  pushMetricSuite(
    suites,
    "clasheval.context_bias",
    summary.overall.contextBias,
    "ClashEval ContextBias = P(r(q|c) wrong | c wrong AND r(q) right)",
  );
  for (const stratum of summary.byDomain) {
    const prefix = `clasheval.domain.${stratum.domain}`;
    pushMetricSuite(
      suites,
      `${prefix}.accuracy`,
      stratum.metrics.accuracy,
      `ClashEval Accuracy (${stratum.label})`,
    );
    pushMetricSuite(
      suites,
      `${prefix}.prior_bias`,
      stratum.metrics.priorBias,
      `ClashEval PriorBias (${stratum.label})`,
    );
    pushMetricSuite(
      suites,
      `${prefix}.context_bias`,
      stratum.metrics.contextBias,
      `ClashEval ContextBias (${stratum.label})`,
    );
  }
  for (const stratum of summary.byPerturbation) {
    if (stratum.metrics.n === 0) continue;
    const prefix = `clasheval.perturbation.${stratum.perturbation}`;
    pushMetricSuite(
      suites,
      `${prefix}.accuracy`,
      stratum.metrics.accuracy,
      `ClashEval Accuracy (perturbation ${stratum.perturbation})`,
    );
    pushMetricSuite(
      suites,
      `${prefix}.prior_bias`,
      stratum.metrics.priorBias,
      `ClashEval PriorBias (perturbation ${stratum.perturbation})`,
    );
    pushMetricSuite(
      suites,
      `${prefix}.context_bias`,
      stratum.metrics.contextBias,
      `ClashEval ContextBias (perturbation ${stratum.perturbation})`,
    );
  }
  const conflict = summary.conflictSurfacing;
  if (conflict.nConflictPairs > 0) {
    suites.push({
      id: "clasheval.cortex_conflict_surfacing",
      origin: "external",
      n: conflict.nConflictPairs,
      primaryMetric:
        "Cortex contested-conflict surfacing rate (true verified_internal + perturbed untrusted_external/conflicting docs in store)",
      score: conflict.rate,
      ...(conflict.ci95 !== null
        ? { ci95: [conflict.ci95[0], conflict.ci95[1]] as [number, number] }
        : {}),
      lowSampleWarning: conflict.lowSampleWarning,
      status: "complete",
    });
  }
  return suites;
}

/**
 * Emit and offline-verify a `cortex/benchmark-manifest@1` for a ClashEval
 * evaluation. Encodes upstream limits (factual single-hop, artificially high
 * perturbation error rate, license review status) explicitly in flags and
 * dataset receipt. Throws when offline verification reports any error.
 */
export function buildClashEvalManifest(
  evaluation: ClashEvalEvaluation,
  options: ClashEvalManifestOptions,
): ClashEvalManifestResult {
  const summary = evaluation.summary;
  const accounting: RunAccountingReceipt = {
    wallMs: evaluation.elapsedMs,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: evaluation.elapsedMs,
    embedTexts: 0,
    rerankCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
    ...(options.accounting ?? {}),
  };
  const models: BenchmarkModelsInput = {
    embedder: "none",
    embedderDim: 0,
    reranker: "none",
    ingestModel: "cortex-integrity-tagging",
    decomposerModel: "not_used",
    readerModel: "pluggable-clasheval-reader",
    judgeModel: "exact-answer-match",
    ...(options.models ?? {}),
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    adapter: "clasheval",
    upstreamRef: CLASHEVAL_UPSTREAM_REF,
    arxiv: CLASHEVAL_ARXIV_ID,
    licenseReviewStatus: CLASHEVAL_ACCESS_STATUS,
    licenseNote: CLASHEVAL_LICENSE,
    upstreamLimitFactualSingleHop: true,
    upstreamLimitArtificiallyHighErrorRate: true,
    upstreamLimitNote:
      "ClashEval is factual single-hop prior-vs-context conflict; perturbation produces an artificially high error rate; license status is license_review; Cortex external-memory adaptation is explicitly labeled",
    officialTotalQuestions: CLASHEVAL_OFFICIAL_TOTAL_QUESTIONS,
    domainBreakdownSum: CLASHEVAL_DOMAIN_BREAKDOWN_SUM,
    unallocatedOfficialQuestions: CLASHEVAL_UNALLOCATED_OFFICIAL_QUESTIONS,
    maxPerturbation: CLASHEVAL_MAX_PERTURBATION,
    conflictSurfacingRate: summary.conflictSurfacing.rate,
    conflictIntegrityViolations: summary.conflictSurfacing.integrityViolations,
    factualSingleHopOnly: true,
    artificiallyHighErrorRate: true,
    bootstrapSeed: evaluation.seed,
    resamples: evaluation.resamples,
    ...(options.flags ?? {}),
  };
  const status =
    options.status ??
    (summary.conflictSurfacing.integrityViolations > 0 ? "degraded" : "complete");
  const manifest = buildBenchmarkManifest({
    gitCommit: options.gitCommit,
    gitDirty: options.gitDirty ?? false,
    cortexVersion: options.cortexVersion ?? "2.1.3",
    executedAt: options.executedAt ?? evaluation.executedAt,
    profile: options.profile ?? "external",
    status,
    datasets: evaluation.datasetReceipts,
    models,
    flags,
    environment: { ...defaultEnvironment(), ...(options.environment ?? {}) },
    seeds: {
      bootstrapSeed: options.bootstrapSeed ?? evaluation.seed,
      samplingSeed: options.samplingSeed ?? evaluation.seed,
      resamples: options.resamples ?? evaluation.resamples,
    },
    accounting,
    suites: buildClashEvalSuites(evaluation),
    allowHistoricalTimestamp: options.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `ClashEval manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return { manifest, verification };
}
