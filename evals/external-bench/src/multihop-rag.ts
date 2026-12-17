/**
 * MultiHop-RAG full-protocol external benchmark adapter (`evals/external-bench`).
 *
 * Upstream: https://github.com/yixuantt/MultiHop-RAG (HuggingFace dataset
 * `yixuantt/MultiHopRAG`), ODC-BY 1.0.
 *
 * Official full protocol: 2,556 queries over 609 news articles:
 *   - inference_query:  816
 *   - comparison_query: 856
 *   - temporal_query:   583
 *   - null_query:       301 (unanswerable `Insufficient information.`)
 *
 * Scoring rules mirrored from the upstream `retrieval_evaluate.py` and
 * `qa_evaluate.py`:
 *   - Retrieval MAP@K / MRR@K / Hit@K are scored ONLY over the 2,255 non-null
 *     queries. `null_query` rows are strictly EXCLUDED from every retrieval
 *     ranking denominator (and from per-category retrieval breakdowns).
 *   - `null_query` abstention is reported separately as a strict abstention
 *     rate (explicit `nothing_known` retrieval status or explicit reader
 *     abstention) with an exact Wilson 95% CI.
 *   - Optional fixed-reader QA accuracy over non-null queries follows the
 *     upstream `has_intersection` token-overlap check; null-query reader
 *     abstentions are reported separately and never blended into QA accuracy.
 *
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4
 * (Priority 1, MultiHop-RAG full) and §1.1/§1.2 (manifest + statistics).
 * Zero new `CORTEX_*` environment variables, zero network calls at import or
 * unit-test time.
 */

import * as os from "node:os";

import {
  buildBenchmarkManifest,
  computeContentDigest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type BuildBenchmarkManifestInput,
  type DatasetReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
} from "../../credibility/src/manifest.ts";
import {
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  meanBootstrapCi95,
  wilsonCi95,
  type BootstrapOptions,
} from "../../credibility/src/stats.ts";

/* ------------------------------------------------------------------ constants */

export const MULTIHOP_RAG_UPSTREAM = "https://github.com/yixuantt/MultiHop-RAG";
export const MULTIHOP_RAG_LICENSE = "ODC-BY 1.0";
export const MULTIHOP_RAG_DATASET_ID = "multihop_rag_full";

export const MULTIHOP_RAG_QUESTION_TYPES = [
  "inference_query",
  "comparison_query",
  "temporal_query",
  "null_query",
] as const;

export type MultiHopRagQuestionType =
  (typeof MULTIHOP_RAG_QUESTION_TYPES)[number];

export const MULTIHOP_RAG_RETRIEVAL_CATEGORIES = [
  "inference_query",
  "comparison_query",
  "temporal_query",
] as const;

export type MultiHopRagRetrievalCategory =
  (typeof MULTIHOP_RAG_RETRIEVAL_CATEGORIES)[number];

export const MULTIHOP_RAG_DEFAULT_K_VALUES = [4, 10] as const;

export const MULTIHOP_RAG_OFFICIAL_COUNTS = {
  totalQueries: 2556,
  documents: 609,
  inference_query: 816,
  comparison_query: 856,
  temporal_query: 583,
  null_query: 301,
} as const;

/* ------------------------------------------------------------------ raw input */

export interface MultiHopRagEvidenceFact {
  title?: string;
  author?: string | null;
  url?: string;
  source?: string;
  category?: string;
  published_at?: string;
  fact: string;
}

export interface MultiHopRagRawQueryRow {
  query: string;
  answer?: string;
  question_type: string;
  evidence_list?: readonly MultiHopRagEvidenceFact[];
  gold_list?: ReadonlyArray<{ fact: string }>;
  id?: string | number;
}

export interface MultiHopRagDocument {
  id?: string;
  title: string;
  body: string;
  author?: string | null;
  source?: string;
  published_at?: string;
  category?: string;
  url?: string;
}

export interface MultiHopRagQuery {
  id: string;
  query: string;
  questionType: MultiHopRagQuestionType;
  answer: string;
  goldFacts: string[];
  evidence: MultiHopRagEvidenceFact[];
}

/* ---------------------------------------------------------------- retrieval IO */

export interface MultiHopRagRetrievedDocument {
  id?: string;
  title?: string;
  text: string;
  source?: string;
  score?: number;
}

export interface MultiHopRagRetrievalOutcome {
  /** `nothing_known` is the Cortex honest-abstention status. */
  status?: "ok" | "nothing_known";
  abstained?: boolean;
  documents: readonly MultiHopRagRetrievedDocument[];
}

export type MultiHopRagRetriever = (
  query: MultiHopRagQuery,
  k: number,
) => MultiHopRagRetrievalOutcome | Promise<MultiHopRagRetrievalOutcome>;

export interface MultiHopRagAnswerReaderInput {
  query: MultiHopRagQuery;
  retrieved: readonly MultiHopRagRetrievedDocument[];
}

export type MultiHopRagAnswerReader = (
  input: MultiHopRagAnswerReaderInput,
) => string | null | Promise<string | null>;

/* --------------------------------------------------------------------- metrics */

export interface MultiHopRagKScore {
  k: number;
  mapAtK: number;
  mrrAtK: number;
  hitAtK: number;
}

export interface MultiHopRagMetricSummary {
  metric: "MAP" | "MRR" | "Hit";
  k: number;
  displayName: string;
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export interface MultiHopRagBinaryRate {
  passed: number;
  n: number;
  rate: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
  /** Present on QA accuracy: exact Wilson interval is always the `ci95`. */
  bootstrapCi95?: [number, number];
}

export interface MultiHopRagCategoryReport {
  questionType: MultiHopRagRetrievalCategory;
  n: number;
  retrieval: MultiHopRagMetricSummary[];
  qa?: MultiHopRagBinaryRate;
}

export interface MultiHopRagReport {
  benchmark: "multihop-rag";
  protocol: {
    upstream: string;
    license: string;
    datasetId: string;
    kValues: number[];
    retrievalDenominator: "non_null_queries";
    nullQueryExcludedFromRetrieval: true;
  };
  counts: {
    total: number;
    inference_query: number;
    comparison_query: number;
    temporal_query: number;
    null_query: number;
    nonNull: number;
    documents: number;
    isOfficialFullProtocol: boolean;
    expectedOfficial: typeof MULTIHOP_RAG_OFFICIAL_COUNTS;
  };
  retrievalDenominator: number;
  excludedFromRetrieval: number;
  retrieval: {
    overall: MultiHopRagMetricSummary[];
    perCategory: MultiHopRagCategoryReport[];
  };
  nullQueries: {
    n: number;
    abstained: number;
    rate: number;
    ci95: [number, number];
    falseAnswerRate: number;
    lowSampleWarning: boolean;
  };
  qa?: {
    readerProvided: true;
    n: number;
    passed: number;
    accuracy: number;
    ci95: [number, number];
    ci95Bootstrap: [number, number];
    lowSampleWarning: boolean;
    byCategory: Array<{
      questionType: MultiHopRagRetrievalCategory;
      n: number;
      passed: number;
      accuracy: number;
      ci95: [number, number];
      lowSampleWarning: boolean;
    }>;
  };
  perQuery: Array<{
    id: string;
    questionType: MultiHopRagQuestionType;
    includedInRetrieval: boolean;
    retrievalScores: MultiHopRagKScore[];
    abstained: boolean;
    qaPassed?: boolean;
    qaPrediction?: string | null;
  }>;
  datasets: DatasetReceipt[];
  seeds: { bootstrapSeed: number; samplingSeed: number; resamples: number };
  timing: { wallMs: number; queryMs: number };
  lowSampleWarnings: string[];
  notes: string[];
}

export interface MultiHopRagRunOptions {
  queries: readonly (MultiHopRagRawQueryRow | MultiHopRagQuery)[];
  documents: readonly MultiHopRagDocument[];
  retrieve: MultiHopRagRetriever;
  reader?: MultiHopRagAnswerReader;
  kValues?: readonly number[];
  bootstrap?: BootstrapOptions;
  /** Throw when the input deviates from the official 2,556q / 609d counts. */
  strictOfficialCounts?: boolean;
  /** Optional explicit dataset id override for subset diagnostic runs. */
  datasetId?: string;
  /** Optional split rule text recorded in the dataset receipt. */
  splitRule?: string;
}

/* ------------------------------------------------------------ normalization */

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function isMultiHopRagQuestionType(
  value: string,
): value is MultiHopRagQuestionType {
  return (MULTIHOP_RAG_QUESTION_TYPES as readonly string[]).includes(value);
}

function isNormalizedQuery(value: unknown): value is MultiHopRagQuery {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.query === "string" &&
    typeof record.questionType === "string" &&
    typeof record.answer === "string" &&
    Array.isArray(record.goldFacts) &&
    Array.isArray(record.evidence)
  );
}

export function normalizeMultiHopRagQuery(
  row: MultiHopRagRawQueryRow | MultiHopRagQuery,
  index: number,
): MultiHopRagQuery {
  if (isNormalizedQuery(row)) {
    if (!isMultiHopRagQuestionType(row.questionType)) {
      throw new Error(
        `MultiHop-RAG query ${row.id} has unknown question_type ${JSON.stringify(row.questionType)}`,
      );
    }
    return {
      ...row,
      evidence: [...row.evidence],
      goldFacts: [...row.goldFacts],
    };
  }
  const raw = row as MultiHopRagRawQueryRow;
  const questionType = String(raw.question_type ?? "");
  if (!isMultiHopRagQuestionType(questionType)) {
    throw new Error(
      `MultiHop-RAG query #${index} has unknown question_type ${JSON.stringify(raw.question_type)}; expected one of ${MULTIHOP_RAG_QUESTION_TYPES.join(", ")}`,
    );
  }
  const evidence = Array.isArray(raw.evidence_list)
    ? raw.evidence_list.map((item) => ({ ...item, fact: String(item.fact ?? "") }))
    : [];
  const goldFactsFromEvidence = evidence
    .map((item) => item.fact)
    .filter((fact) => fact.trim().length > 0);
  const goldFactsFromList = Array.isArray(raw.gold_list)
    ? raw.gold_list
        .map((item) => String(item.fact ?? ""))
        .filter((fact) => fact.trim().length > 0)
    : [];
  const goldFacts =
    goldFactsFromEvidence.length > 0 ? goldFactsFromEvidence : goldFactsFromList;
  const answer =
    typeof raw.answer === "string"
      ? raw.answer
      : questionType === "null_query"
        ? "Insufficient information."
        : "";
  if (questionType !== "null_query" && goldFacts.length === 0) {
    throw new Error(
      `MultiHop-RAG non-null query #${index} (${questionType}) has no gold evidence facts`,
    );
  }
  const id =
    raw.id !== undefined && String(raw.id).trim().length > 0
      ? String(raw.id)
      : `multihop-rag:q${index}`;
  return {
    id,
    query: String(raw.query ?? ""),
    questionType,
    answer,
    goldFacts,
    evidence,
  };
}

/* ------------------------------------------------------- official metric math */

/** Upstream retrieval_evaluate.py whitespace-strips facts and retrieved text. */
function normalizeContainmentText(value: string): string {
  return value.replace(/\s+/g, "").toLowerCase();
}

/**
 * Official upstream retrieval score for one non-null query. Gold facts are
 * matched as normalized substrings of each retrieved document text, in rank
 * order. `mapAtK` divides the accumulated average-precision numerator by
 * `min(goldFacts.length, k)` exactly like `retrieval_evaluate.py`.
 */
export function scoreMultiHopRagRetrieval(
  goldFacts: readonly string[],
  retrievedTexts: readonly string[],
  kValues: readonly number[] = MULTIHOP_RAG_DEFAULT_K_VALUES,
): MultiHopRagKScore[] {
  const normalizedGold = goldFacts.map((fact) => ({
    raw: fact,
    norm: normalizeContainmentText(fact),
  }));
  const normalizedRetrieved = retrievedTexts.map((text) =>
    normalizeContainmentText(text),
  );
  const maxK = Math.max(0, ...kValues);
  // Rank-indexed matches for the first maxK retrieved documents.
  const ranks: Array<{ rank: number; newMatches: number }> = [];
  const found = new Set<number>();
  for (let rank = 1; rank <= Math.min(maxK, normalizedRetrieved.length); rank += 1) {
    const text = normalizedRetrieved[rank - 1] ?? "";
    let newMatches = 0;
    normalizedGold.forEach((gold, goldIndex) => {
      if (gold.norm.length === 0) return;
      if (found.has(goldIndex)) return;
      if (text.includes(gold.norm)) {
        found.add(goldIndex);
        newMatches += 1;
      }
    });
    ranks.push({ rank, newMatches });
  }
  return kValues.map((k) => {
    const cap = Math.max(0, Math.floor(k));
    const denominator = Math.min(goldFacts.length, cap);
    let apSum = 0;
    let firstRelevantRank: number | null = null;
    for (const entry of ranks) {
      if (entry.rank > cap) continue;
      if (entry.newMatches > 0) {
        if (firstRelevantRank === null) firstRelevantRank = entry.rank;
        apSum += entry.newMatches / entry.rank;
      }
    }
    const mapAtK = denominator > 0 ? apSum / denominator : 0;
    const mrrAtK = firstRelevantRank !== null ? 1 / firstRelevantRank : 0;
    const hitAtK = firstRelevantRank !== null ? 1 : 0;
    return {
      k: cap,
      mapAtK: round6(mapAtK),
      mrrAtK: round6(mrrAtK),
      hitAtK,
    };
  });
}

/** Upstream qa_evaluate.py `has_intersection`: whitespace token overlap. */
export function multiHopRagAnswerMatches(
  prediction: string | null | undefined,
  gold: string,
): boolean {
  if (prediction === null || prediction === undefined) return false;
  const predTokens = new Set(
    prediction
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length > 0),
  );
  const goldTokens = gold
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (goldTokens.length === 0) return false;
  return goldTokens.some((token) => predTokens.has(token));
}

const ABSTENTION_MARKERS = new Set([
  "",
  "nothing_known",
  "null",
  "none",
  "abstain",
  "insufficient information",
  "insufficient information.",
]);

/**
 * Strict abstention detection: only explicit `nothing_known` / null / upstream
 * `Insufficient information.` markers count. A wrong free-text answer to a
 * null query is a false answer, not an abstention.
 */
export function isMultiHopRagAbstentionText(
  text: string | null | undefined,
): boolean {
  if (text === null || text === undefined) return true;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/u, "")
    .trim();
  if (ABSTENTION_MARKERS.has(normalized)) return true;
  return normalized.startsWith("nothing_known");
}

function isRetrievalAbstained(outcome: MultiHopRagRetrievalOutcome): boolean {
  return outcome.abstained === true || outcome.status === "nothing_known";
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function summarizeMetric(
  kind: "MAP" | "MRR" | "Hit",
  k: number,
  values: readonly number[],
  seed: number,
  resamples: number,
): MultiHopRagMetricSummary {
  if (values.length === 0) {
    return {
      metric: kind,
      k,
      displayName: `${kind}@${k}`,
      n: 0,
      mean: 0,
      ci95: [0, 0],
      lowSampleWarning: true,
    };
  }
  const result = meanBootstrapCi95(values, { seed, resamples });
  return {
    metric: kind,
    k,
    displayName: `${kind}@${k}`,
    n: result.n,
    mean: result.mean,
    ci95: result.ci95,
    lowSampleWarning: result.lowSampleWarning,
  };
}

function binaryRate(
  passed: number,
  n: number,
  bootstrapValues?: readonly number[],
  bootstrapOptions?: BootstrapOptions,
): MultiHopRagBinaryRate {
  if (n <= 0) {
    return {
      passed: 0,
      n: 0,
      rate: 0,
      ci95: [0, 1],
      lowSampleWarning: true,
    };
  }
  const rate = round6(passed / n);
  const ci95 = wilsonCi95(passed, n);
  const result: MultiHopRagBinaryRate = {
    passed,
    n,
    rate,
    ci95,
    lowSampleWarning: n < 30,
  };
  if (
    bootstrapValues !== undefined &&
    bootstrapValues.length > 0 &&
    bootstrapOptions !== undefined &&
    (bootstrapOptions.seed !== undefined || bootstrapOptions.resamples !== undefined)
  ) {
    const boot = meanBootstrapCi95(bootstrapValues, bootstrapOptions);
    result.bootstrapCi95 = boot.ci95;
  }
  return result;
}

function collectionValues(
  results: readonly {
    retrievalScores: MultiHopRagKScore[];
  }[],
  kind: "mapAtK" | "mrrAtK" | "hitAtK",
  k: number,
): number[] {
  const values: number[] = [];
  for (const result of results) {
    const score = result.retrievalScores.find((entry) => entry.k === k);
    if (score !== undefined) values.push(score[kind]);
  }
  return values;
}

function summarizeRetrievalMetrics(
  results: readonly { retrievalScores: MultiHopRagKScore[] }[],
  kValues: readonly number[],
  seed: number,
  resamples: number,
): MultiHopRagMetricSummary[] {
  const summaries: MultiHopRagMetricSummary[] = [];
  for (const k of kValues) {
    summaries.push(
      summarizeMetric("MAP", k, collectionValues(results, "mapAtK", k), seed, resamples),
    );
    summaries.push(
      summarizeMetric("MRR", k, collectionValues(results, "mrrAtK", k), seed, resamples),
    );
    summaries.push(
      summarizeMetric("Hit", k, collectionValues(results, "hitAtK", k), seed, resamples),
    );
  }
  return summaries;
}

/* ------------------------------------------------------------ dataset parsing */

export function parseMultiHopRagQueries(
  rows: readonly (MultiHopRagRawQueryRow | MultiHopRagQuery)[],
): MultiHopRagQuery[] {
  return rows.map((row, index) => normalizeMultiHopRagQuery(row, index));
}

export function countMultiHopRagQueries(
  queries: readonly MultiHopRagQuery[],
): Record<MultiHopRagQuestionType, number> {
  const counts: Record<MultiHopRagQuestionType, number> = {
    inference_query: 0,
    comparison_query: 0,
    temporal_query: 0,
    null_query: 0,
  };
  for (const query of queries) counts[query.questionType] += 1;
  return counts;
}

export function validateMultiHopRagOfficialCounts(
  queries: readonly MultiHopRagQuery[],
  documentsCount: number,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const counts = countMultiHopRagQueries(queries);
  if (queries.length !== MULTIHOP_RAG_OFFICIAL_COUNTS.totalQueries) {
    errors.push(
      `expected ${MULTIHOP_RAG_OFFICIAL_COUNTS.totalQueries} queries, got ${queries.length}`,
    );
  }
  if (documentsCount !== MULTIHOP_RAG_OFFICIAL_COUNTS.documents) {
    errors.push(
      `expected ${MULTIHOP_RAG_OFFICIAL_COUNTS.documents} documents, got ${documentsCount}`,
    );
  }
  for (const category of MULTIHOP_RAG_QUESTION_TYPES) {
    if (counts[category] !== MULTIHOP_RAG_OFFICIAL_COUNTS[category]) {
      errors.push(
        `expected ${MULTIHOP_RAG_OFFICIAL_COUNTS[category]} ${category}, got ${counts[category]}`,
      );
    }
  }
  return { ok: errors.length === 0, errors };
}

/* ------------------------------------------------------------------ execution */

interface PerQueryEvaluation {
  id: string;
  questionType: MultiHopRagQuestionType;
  includedInRetrieval: boolean;
  retrievalScores: MultiHopRagKScore[];
  abstained: boolean;
  qaPassed?: boolean;
  qaPrediction?: string | null;
}

export async function runMultiHopRagBenchmark(
  options: MultiHopRagRunOptions,
): Promise<MultiHopRagReport> {
  const queries = parseMultiHopRagQueries(options.queries);
  const documents = options.documents.map((doc) => ({ ...doc }));
  const kValues = [
    ...new Set(
      (options.kValues ?? MULTIHOP_RAG_DEFAULT_K_VALUES).map((k) => {
        if (!isFiniteInteger(k) || k < 1) {
          throw new Error(`kValues must be positive integers, got ${String(k)}`);
        }
        return k;
      }),
    ),
  ].sort((a, b) => a - b);
  if (kValues.length === 0) {
    throw new Error("MultiHop-RAG requires at least one k value");
  }
  const maxK = Math.max(...kValues);
  const seed = options.bootstrap?.seed ?? DEFAULT_SEED;
  const resamples = options.bootstrap?.resamples ?? DEFAULT_RESAMPLES;

  const countsByType = countMultiHopRagQueries(queries);
  if (options.strictOfficialCounts === true) {
    const validation = validateMultiHopRagOfficialCounts(queries, documents.length);
    if (!validation.ok) {
      throw new Error(
        `MultiHop-RAG official count validation failed: ${validation.errors.join("; ")}`,
      );
    }
  }

  const perQuery: PerQueryEvaluation[] = [];
  const startedAt = performance.now();
  let queryMs = 0;
  let llmCalls = 0;

  for (const query of queries) {
    const queryStarted = performance.now();
    const isNull = query.questionType === "null_query";
    const outcome = await options.retrieve(query, maxK);
    const retrieved = [...outcome.documents].slice(0, maxK);
    const retrievalAbstained = isRetrievalAbstained(outcome);

    let retrievalScores: MultiHopRagKScore[] = [];
    if (!isNull) {
      retrievalScores = scoreMultiHopRagRetrieval(
        query.goldFacts,
        retrieved.map((doc) => doc.text),
        kValues,
      );
    }

    let abstained = retrievalAbstained;
    let qaPassed: boolean | undefined;
    let qaPrediction: string | null | undefined;
    if (options.reader !== undefined) {
      llmCalls += 1;
      const rawPrediction = await options.reader({ query, retrieved });
      qaPrediction = rawPrediction;
      const readerAbstained = isMultiHopRagAbstentionText(rawPrediction);
      abstained = retrievalAbstained || readerAbstained;
      if (!isNull) {
        qaPassed =
          !readerAbstained &&
          multiHopRagAnswerMatches(rawPrediction, query.answer);
      }
    }
    queryMs += performance.now() - queryStarted;

    const entry: PerQueryEvaluation = {
      id: query.id,
      questionType: query.questionType,
      includedInRetrieval: !isNull,
      retrievalScores,
      abstained,
    };
    if (qaPrediction !== undefined) entry.qaPrediction = qaPrediction;
    if (qaPassed !== undefined) entry.qaPassed = qaPassed;
    perQuery.push(entry);
  }

  const nonNull = perQuery.filter((entry) => entry.includedInRetrieval);
  const nullRows = perQuery.filter((entry) => entry.questionType === "null_query");
  const overallMetrics = summarizeRetrievalMetrics(nonNull, kValues, seed, resamples);

  const perCategory: MultiHopRagCategoryReport[] = [];
  for (const category of MULTIHOP_RAG_RETRIEVAL_CATEGORIES) {
    const categoryRows = nonNull.filter(
      (entry) => entry.questionType === category,
    );
    if (categoryRows.length === 0) continue;
    const categoryReport: MultiHopRagCategoryReport = {
      questionType: category,
      n: categoryRows.length,
      retrieval: summarizeRetrievalMetrics(categoryRows, kValues, seed, resamples),
    };
    if (options.reader !== undefined) {
      const passed = categoryRows.filter((entry) => entry.qaPassed === true).length;
      const values = categoryRows.map((entry) => (entry.qaPassed === true ? 1 : 0));
      categoryReport.qa = binaryRate(passed, categoryRows.length, values, {
        seed,
        resamples,
      });
    }
    perCategory.push(categoryReport);
  }

  const nullAbstained = nullRows.filter((entry) => entry.abstained).length;
  const nullRate = binaryRate(nullAbstained, nullRows.length);

  let qaReport: MultiHopRagReport["qa"];
  if (options.reader !== undefined) {
    const passed = nonNull.filter((entry) => entry.qaPassed === true).length;
    const values = nonNull.map((entry) => (entry.qaPassed === true ? 1 : 0));
    const overallQa = binaryRate(passed, nonNull.length, values, {
      seed,
      resamples,
    });
    qaReport = {
      readerProvided: true,
      n: overallQa.n,
      passed: overallQa.passed,
      accuracy: overallQa.rate,
      ci95: overallQa.ci95,
      ci95Bootstrap: overallQa.bootstrapCi95 ?? overallQa.ci95,
      lowSampleWarning: overallQa.lowSampleWarning,
      byCategory: MULTIHOP_RAG_RETRIEVAL_CATEGORIES.flatMap((category) => {
        const categoryRows = nonNull.filter(
          (entry) => entry.questionType === category,
        );
        if (categoryRows.length === 0) return [];
        const categoryPassed = categoryRows.filter(
          (entry) => entry.qaPassed === true,
        ).length;
        const rate = binaryRate(categoryPassed, categoryRows.length);
        return [
          {
            questionType: category,
            n: rate.n,
            passed: rate.passed,
            accuracy: rate.rate,
            ci95: rate.ci95,
            lowSampleWarning: rate.lowSampleWarning,
          },
        ];
      }),
    };
  }

  const wallMs = round6(performance.now() - startedAt);
  const splitRule =
    options.splitRule ??
    "official MultiHop-RAG question_type split (inference_query|comparison_query|temporal_query|null_query); retrieval metrics exclude null_query; null abstention reported separately";
  const datasetId = options.datasetId ?? MULTIHOP_RAG_DATASET_ID;
  const contentSha256 = computeContentDigest({
    documents: documents.map((doc) => ({
      title: doc.title,
      body: doc.body,
      source: doc.source ?? null,
      published_at: doc.published_at ?? null,
      url: doc.url ?? null,
    })),
    queries: queries.map((query) => ({
      id: query.id,
      query: query.query,
      question_type: query.questionType,
      answer: query.answer,
      goldFacts: query.goldFacts,
    })),
  });
  const splitHash = computeContentDigest({
    splitRule,
    kValues,
    ids: queries.map((query) => `${query.id}:${query.questionType}`),
  });
  const datasetReceipt: DatasetReceipt = {
    id: datasetId,
    origin: "external",
    upstreamRef: MULTIHOP_RAG_UPSTREAM,
    license: MULTIHOP_RAG_LICENSE,
    accessStatus: "public",
    contentSha256,
    splitHash,
    splitRule,
    nDocuments: documents.length,
    nQueries: queries.length,
  };

  const isOfficialFullProtocol =
    queries.length === MULTIHOP_RAG_OFFICIAL_COUNTS.totalQueries &&
    documents.length === MULTIHOP_RAG_OFFICIAL_COUNTS.documents &&
    countsByType.inference_query === MULTIHOP_RAG_OFFICIAL_COUNTS.inference_query &&
    countsByType.comparison_query === MULTIHOP_RAG_OFFICIAL_COUNTS.comparison_query &&
    countsByType.temporal_query === MULTIHOP_RAG_OFFICIAL_COUNTS.temporal_query &&
    countsByType.null_query === MULTIHOP_RAG_OFFICIAL_COUNTS.null_query;

  const lowSampleWarnings: string[] = [];
  for (const metric of overallMetrics) {
    if (metric.lowSampleWarning) {
      lowSampleWarnings.push(
        `retrieval ${metric.displayName} n=${metric.n} < 30`,
      );
    }
  }
  if (nullRate.lowSampleWarning) {
    lowSampleWarnings.push(`null abstention n=${nullRate.n} < 30`);
  }
  if (qaReport?.lowSampleWarning === true) {
    lowSampleWarnings.push(`qa accuracy n=${qaReport.n} < 30`);
  }

  const notes = [
    "Retrieval MAP@K / MRR@K / Hit@K are scored strictly over non-null queries (2,255 in the official full split); null_query rows are excluded from every retrieval denominator.",
    "Null-query abstention is a strict abstention rate over the 301 official null_query rows: only explicit nothing_known retrieval status or explicit reader abstention counts; any free-text answer counts as a false answer. Exact Wilson 95% CI.",
    "Retrieval metrics follow the upstream retrieval_evaluate.py whitespace-stripped substring matching against evidence_list[].fact and divide AP by min(|gold|, K).",
    "Optional reader QA accuracy follows the upstream qa_evaluate.py whitespace-token intersection check, reported separately over non-null queries with the reader model pinned in the manifest.",
  ];
  if (!isOfficialFullProtocol) {
    notes.push(
      "This run is NOT the official full 2,556-query / 609-document protocol; report the observed counts alongside every score.",
    );
  }

  const report: MultiHopRagReport = {
    benchmark: "multihop-rag",
    protocol: {
      upstream: MULTIHOP_RAG_UPSTREAM,
      license: MULTIHOP_RAG_LICENSE,
      datasetId,
      kValues,
      retrievalDenominator: "non_null_queries",
      nullQueryExcludedFromRetrieval: true,
    },
    counts: {
      total: queries.length,
      inference_query: countsByType.inference_query,
      comparison_query: countsByType.comparison_query,
      temporal_query: countsByType.temporal_query,
      null_query: countsByType.null_query,
      nonNull: nonNull.length,
      documents: documents.length,
      isOfficialFullProtocol,
      expectedOfficial: MULTIHOP_RAG_OFFICIAL_COUNTS,
    },
    retrievalDenominator: nonNull.length,
    excludedFromRetrieval: nullRows.length,
    retrieval: {
      overall: overallMetrics,
      perCategory,
    },
    nullQueries: {
      n: nullRate.n,
      abstained: nullAbstained,
      rate: nullRate.rate,
      ci95: nullRate.ci95,
      falseAnswerRate: round6(nullRate.n === 0 ? 0 : 1 - nullRate.rate),
      lowSampleWarning: nullRate.lowSampleWarning,
    },
    perQuery: perQuery.map((entry) => ({
      id: entry.id,
      questionType: entry.questionType,
      includedInRetrieval: entry.includedInRetrieval,
      retrievalScores: entry.retrievalScores,
      abstained: entry.abstained,
      ...(entry.qaPassed !== undefined ? { qaPassed: entry.qaPassed } : {}),
      ...(entry.qaPrediction !== undefined
        ? { qaPrediction: entry.qaPrediction }
        : {}),
    })),
    datasets: [datasetReceipt],
    seeds: { bootstrapSeed: seed, samplingSeed: seed, resamples },
    timing: { wallMs, queryMs: round6(queryMs) },
    lowSampleWarnings,
    notes,
  };
  if (qaReport !== undefined) report.qa = qaReport;
  report.notes.push(`Reader calls recorded: ${llmCalls}.`);
  return report;
}

/* ---------------------------------------------------------------- manifest */

export interface MultiHopRagManifestMeta {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt?: string;
  models: BenchmarkModelsInput;
  flags?: Record<string, BenchmarkFlagValue>;
  environment?: RunEnvironmentReceipt;
  seeds?: { bootstrapSeed?: number; samplingSeed?: number; resamples?: number };
  accounting?: Partial<RunAccountingReceipt>;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  /** Override the dataset receipt id (defaults to report protocol datasetId). */
  datasetId?: string;
}

function defaultEnvironment(): RunEnvironmentReceipt {
  const versions = process.versions as Record<string, string | undefined>;
  const bunVersion = versions.bun ?? process.version;
  return {
    runtime: `bun ${bunVersion}`,
    os: os.platform(),
    arch: os.arch(),
    cpuCount: Math.max(1, os.cpus().length),
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

function metricSuite(
  id: string,
  primaryMetric: string,
  summary: MultiHopRagMetricSummary,
): SuiteResultReceipt {
  return {
    id,
    origin: "external",
    n: summary.n,
    primaryMetric,
    score: summary.mean,
    ci95: summary.ci95,
    lowSampleWarning: summary.lowSampleWarning,
    status: "complete",
  };
}

export function buildMultiHopRagManifest(
  report: MultiHopRagReport,
  meta: MultiHopRagManifestMeta,
): BenchmarkManifest {
  const suites: SuiteResultReceipt[] = [];
  const findMetric = (
    kind: "MAP" | "MRR" | "Hit",
    k: number,
  ): MultiHopRagMetricSummary | undefined =>
    report.retrieval.overall.find(
      (metric) => metric.metric === kind && metric.k === k,
    );
  for (const k of report.protocol.kValues) {
    const map = findMetric("MAP", k);
    if (map !== undefined) {
      suites.push(
        metricSuite(
          `multihop_rag_full_map@${k}`,
          `MAP@${k} (non-null queries; null_query excluded)`,
          map,
        ),
      );
    }
    const mrr = findMetric("MRR", k);
    if (mrr !== undefined) {
      suites.push(
        metricSuite(
          `multihop_rag_full_mrr@${k}`,
          `MRR@${k} (non-null queries; null_query excluded)`,
          mrr,
        ),
      );
    }
    const hit = findMetric("Hit", k);
    if (hit !== undefined) {
      suites.push(
        metricSuite(
          `multihop_rag_full_hit@${k}`,
          `Hit@${k} (non-null queries; null_query excluded)`,
          hit,
        ),
      );
    }
  }
  suites.push({
    id: "multihop_rag_full_null_abstention",
    origin: "external",
    n: report.nullQueries.n,
    primaryMetric: "strict null-query abstention rate (Wilson 95% CI)",
    score: report.nullQueries.rate,
    ci95: report.nullQueries.ci95,
    lowSampleWarning: report.nullQueries.lowSampleWarning,
    status: "complete",
  });
  if (report.qa !== undefined) {
    const qaSuite: SuiteResultReceipt = {
      id: "multihop_rag_full_qa_accuracy",
      origin: "external",
      n: report.qa.n,
      primaryMetric: "fixed-reader QA accuracy on non-null queries (Wilson 95% CI)",
      score: report.qa.accuracy,
      ci95: report.qa.ci95,
      lowSampleWarning: report.qa.lowSampleWarning,
      status: "complete",
    };
    suites.push(qaSuite);
  }

  const seeds = {
    bootstrapSeed: meta.seeds?.bootstrapSeed ?? report.seeds.bootstrapSeed,
    samplingSeed: meta.seeds?.samplingSeed ?? report.seeds.samplingSeed,
    resamples: meta.seeds?.resamples ?? report.seeds.resamples,
  };
  const accounting: RunAccountingReceipt = {
    wallMs: meta.accounting?.wallMs ?? report.timing.wallMs,
    ingestMs: meta.accounting?.ingestMs ?? 0,
    enrichMs: meta.accounting?.enrichMs ?? 0,
    queryMs: meta.accounting?.queryMs ?? report.timing.queryMs,
    embedTexts: meta.accounting?.embedTexts ?? 0,
    rerankCalls: meta.accounting?.rerankCalls ?? 0,
    llmCalls: meta.accounting?.llmCalls ?? 0,
    inputTokens: meta.accounting?.inputTokens ?? 0,
    outputTokens: meta.accounting?.outputTokens ?? 0,
    providerErrors: meta.accounting?.providerErrors ?? 0,
    skippedCases: meta.accounting?.skippedCases ?? 0,
    failedCases: meta.accounting?.failedCases ?? 0,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    retrievalKs: report.protocol.kValues.join(","),
    nullQueryExcludedFromRetrieval: true,
    retrievalDenominator: "non_null_queries",
    officialTotalQueries: MULTIHOP_RAG_OFFICIAL_COUNTS.totalQueries,
    observedTotalQueries: report.counts.total,
    nullQueryCount: report.counts.null_query,
    readerProvided: report.qa !== undefined,
    ...(meta.flags ?? {}),
  };
  const datasets = report.datasets.map((dataset) =>
    meta.datasetId !== undefined ? { ...dataset, id: meta.datasetId } : { ...dataset },
  );
  const input: BuildBenchmarkManifestInput = {
    gitCommit: meta.gitCommit,
    gitDirty: meta.gitDirty,
    cortexVersion: meta.cortexVersion,
    executedAt: meta.executedAt ?? new Date().toISOString(),
    profile: meta.profile ?? "external",
    status: meta.status ?? "complete",
    datasets,
    models: meta.models,
    flags,
    environment: meta.environment ?? defaultEnvironment(),
    seeds,
    accounting,
    suites,
  };
  return buildBenchmarkManifest(input);
}
