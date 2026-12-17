#!/usr/bin/env bun
/**
 * TREC 2024 RAG Support + KILT adapter (Wave 48, Priority 2).
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 * Registry entries: `trec_2024_rag_support`, `kilt_full`.
 *
 * TREC 2024 RAG Support:
 *   - Parses official NIST support judgment levels: Full = 1.0, Partial = 0.5,
 *     NoSupport = 0.0.
 *   - Weighted citation precision = mean support weight over all citation
 *     judgments.
 *   - Weighted citation recall = mean sentence support weight over ALL answer
 *     sentences, where a sentence takes the best support among its citations.
 *     Zero-citation sentences count as NoSupport (0.0) and therefore hurt
 *     recall explicitly.
 *   - Hard honesty rule: every evaluation/result/manifest records whether the
 *     judgments came from NIST archival qrels (`nist_archived_qrels`) or were
 *     newly scored Cortex outputs (`external_judge_not_nist`). Newly scored
 *     Cortex answers are NEVER represented as NIST-adjudicated.
 *   - Emits a verified `cortex/benchmark-manifest@1`.
 *
 * KILT (`facebookresearch/KILT`, MIT):
 *   - Task-specific score (EM / F1 / ROUGE-L), page-level R-Precision and
 *     Recall@k, and the official KILT-score awarded STRICTLY only when
 *     R-Precision === 1.0 AND the answer matches.
 *   - Knowledge source is the 2019-08-01 Wikipedia snapshot (34.76 GiB); the
 *     official test split is hidden behind EvalAI submission.
 *   - Emits a verified `cortex/benchmark-manifest@1`.
 *
 * Zero new CORTEX_* environment variables are read or written.
 */

import { cpus, totalmem } from "node:os";

import {
  buildBenchmarkManifest,
  computeContentDigest,
  LOW_SAMPLE_N_THRESHOLD,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type DatasetReceipt,
  type ModelRoleReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
} from "../../credibility/src/manifest.ts";
import {
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  meanBootstrapCi95,
} from "../../credibility/src/stats.ts";

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/* ===========================================================================
 * TREC 2024 RAG Support
 * ========================================================================= */

export type TrecSupportLevel = "Full" | "Partial" | "NoSupport";
export type TrecSupportLevelInput = TrecSupportLevel | string | number;

export const TREC_SUPPORT_WEIGHTS: Readonly<Record<TrecSupportLevel, number>> = {
  Full: 1.0,
  Partial: 0.5,
  NoSupport: 0.0,
};

/**
 * Parse an official NIST TREC 2024 RAG support judgment level. Accepts the
 * canonical strings (`Full`, `Partial`, `NoSupport`), tolerant case/separator
 * variants, and the canonical weights (1 / 0.5 / 0). Anything else throws.
 */
export function parseTrecSupportLevel(raw: unknown): TrecSupportLevel {
  if (typeof raw === "number") {
    if (raw === 1) return "Full";
    if (raw === 0.5) return "Partial";
    if (raw === 0) return "NoSupport";
    throw new Error(
      `unknown TREC support weight ${raw}; expected 1 (Full), 0.5 (Partial) or 0 (NoSupport)`,
    );
  }
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase().replace(/[\s_-]+/gu, "");
    if (normalized === "full" || normalized === "fullsupport") return "Full";
    if (normalized === "partial" || normalized === "partialsupport") {
      return "Partial";
    }
    if (normalized === "nosupport" || normalized === "notsupported") {
      return "NoSupport";
    }
  }
  throw new Error(
    `unknown TREC support judgment level ${JSON.stringify(raw)}; expected Full, Partial or NoSupport`,
  );
}

export function trecSupportWeight(raw: unknown): number {
  return TREC_SUPPORT_WEIGHTS[parseTrecSupportLevel(raw)];
}

export interface TrecCitationJudgment {
  passageId?: string;
  level: TrecSupportLevelInput;
}

export interface TrecAnswerSentence {
  text?: string;
  citations?: readonly TrecCitationJudgment[];
}

export type TrecJudgmentProvenance =
  | "nist_archived_qrels"
  | "external_judge_not_nist";

export const TREC_JUDGMENT_PROVENANCES: readonly TrecJudgmentProvenance[] = [
  "nist_archived_qrels",
  "external_judge_not_nist",
];

/**
 * Hard honesty rule: provenance is required and must be exactly one of
 * `nist_archived_qrels` or `external_judge_not_nist`.
 */
export function validateTrecProvenance(raw: unknown): TrecJudgmentProvenance {
  if (
    raw === "nist_archived_qrels" ||
    raw === "external_judge_not_nist"
  ) {
    return raw;
  }
  throw new Error(
    `TREC 2024 RAG support requires judgmentProvenance to be "nist_archived_qrels" or "external_judge_not_nist" (got ${JSON.stringify(raw)}); newly scored Cortex answers must be labeled external_judge_not_nist`,
  );
}

export interface TrecSupportExampleScore {
  exampleId: string;
  provenance: TrecJudgmentProvenance;
  nistAdjudicated: boolean;
  sentenceCount: number;
  zeroCitationSentenceCount: number;
  citationCount: number;
  fullSentenceCount: number;
  partialSentenceCount: number;
  noSupportSentenceCount: number;
  fullCitationCount: number;
  partialCitationCount: number;
  noSupportCitationCount: number;
  sentenceSupportWeights: number[];
  citationSupportWeights: number[];
  weightedCitationPrecision: number;
  weightedCitationRecall: number;
}

export interface ScoreTrecSupportAnswerParams {
  exampleId?: string;
  sentences: readonly TrecAnswerSentence[];
  provenance: TrecJudgmentProvenance;
}

/**
 * Score one TREC 2024 RAG answer at sentence and citation granularity.
 * Zero-citation sentences are counted as NoSupport (0.0), explicitly lowering
 * weighted citation recall.
 */
export function scoreTrecSupportAnswer(
  params: ScoreTrecSupportAnswerParams,
): TrecSupportExampleScore {
  const provenance = validateTrecProvenance(params.provenance);
  if (!Array.isArray(params.sentences)) {
    throw new Error("TREC support answer requires a sentences array");
  }
  const sentenceSupportWeights: number[] = [];
  const citationSupportWeights: number[] = [];
  let zeroCitationSentenceCount = 0;
  let fullSentenceCount = 0;
  let partialSentenceCount = 0;
  let noSupportSentenceCount = 0;
  let fullCitationCount = 0;
  let partialCitationCount = 0;
  let noSupportCitationCount = 0;

  for (const sentence of params.sentences) {
    const citations = Array.isArray(sentence.citations) ? sentence.citations : [];
    if (citations.length === 0) zeroCitationSentenceCount += 1;
    let sentenceBest = 0;
    for (const citation of citations) {
      const level = parseTrecSupportLevel(citation.level);
      const weight = TREC_SUPPORT_WEIGHTS[level];
      citationSupportWeights.push(weight);
      if (weight > sentenceBest) sentenceBest = weight;
      if (level === "Full") fullCitationCount += 1;
      else if (level === "Partial") partialCitationCount += 1;
      else noSupportCitationCount += 1;
    }
    sentenceSupportWeights.push(sentenceBest);
    if (sentenceBest === 1) fullSentenceCount += 1;
    else if (sentenceBest === 0.5) partialSentenceCount += 1;
    else noSupportSentenceCount += 1;
  }

  const sentenceCount = params.sentences.length;
  const citationCount = citationSupportWeights.length;
  const sentenceWeightSum = sentenceSupportWeights.reduce(
    (total, weight) => total + weight,
    0,
  );
  const citationWeightSum = citationSupportWeights.reduce(
    (total, weight) => total + weight,
    0,
  );
  const weightedCitationPrecision =
    citationCount > 0 ? citationWeightSum / citationCount : 0;
  const weightedCitationRecall =
    sentenceCount > 0 ? sentenceWeightSum / sentenceCount : 0;
  const nistAdjudicated = provenance === "nist_archived_qrels";

  return {
    exampleId: params.exampleId ?? "example",
    provenance,
    nistAdjudicated,
    sentenceCount,
    zeroCitationSentenceCount,
    citationCount,
    fullSentenceCount,
    partialSentenceCount,
    noSupportSentenceCount,
    fullCitationCount,
    partialCitationCount,
    noSupportCitationCount,
    sentenceSupportWeights,
    citationSupportWeights,
    weightedCitationPrecision: round6(weightedCitationPrecision),
    weightedCitationRecall: round6(weightedCitationRecall),
  };
}

export interface TrecSupportExample {
  id: string;
  sentences: readonly TrecAnswerSentence[];
}

export interface TrecBootstrapSummary {
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

function summarize(
  values: readonly number[],
  seed: number,
  resamples: number,
): TrecBootstrapSummary {
  const result = meanBootstrapCi95(values, { seed, resamples });
  return {
    n: result.n,
    mean: result.mean,
    ci95: result.ci95,
    lowSampleWarning: result.lowSampleWarning,
  };
}

export const TREC_SUPPORT_CAVEATS = [
  "TREC 2024 RAG support judgments are sparse: NIST released citation judgment files for only up to two submitted runs per team and one citation per sentence; there is no complete per-claim support gold for arbitrary systems.",
  "Support levels map Full=1.0, Partial=0.5, NoSupport=0.0; weighted citation precision averages citation weights and weighted citation recall averages sentence-level best support over ALL answer sentences.",
  "Sentences with zero citations count as NoSupport (0.0) and explicitly reduce weighted citation recall.",
  "Hard honesty rule: only archived NIST qrels may be labeled nist_archived_qrels; newly scored Cortex outputs must be labeled external_judge_not_nist and are NEVER NIST-adjudicated.",
  "Official NIST support judgment files are per-run, not per-document; pin the exact file and evaluation script.",
  "TREC/NIST pages state no explicit data license; treat as license_review and do not redistribute raw judgments without checking terms.",
] as const;

export function trecProvenanceCaveat(
  provenance: TrecJudgmentProvenance,
  nistQrelsFile?: string,
): string {
  if (provenance === "nist_archived_qrels") {
    return `Judgments come from archived NIST qrels${nistQrelsFile ? ` (${nistQrelsFile})` : ""}.`;
  }
  return "Judgments were produced by an external judge (not NIST archival qrels); these scores are NOT NIST-adjudicated official TREC 2024 RAG support assessments.";
}

export interface EvaluateTrecSupportParams {
  examples: readonly TrecSupportExample[];
  judgmentProvenance: TrecJudgmentProvenance;
  /** Required when provenance is `nist_archived_qrels`. */
  nistQrelsFile?: string;
  judgeId?: string;
  seed?: number;
  resamples?: number;
}

export interface TrecSupportEvaluationTotals {
  sentences: number;
  zeroCitationSentences: number;
  citations: number;
  fullSentences: number;
  partialSentences: number;
  noSupportSentences: number;
  fullCitations: number;
  partialCitations: number;
  noSupportCitations: number;
}

export interface TrecSupportEvaluation {
  n: number;
  judgmentProvenance: TrecJudgmentProvenance;
  nistAdjudicated: boolean;
  nistQrelsFile?: string;
  judgeId: string;
  weightedCitationPrecision: TrecBootstrapSummary;
  weightedCitationRecall: TrecBootstrapSummary;
  perExample: TrecSupportExampleScore[];
  totals: TrecSupportEvaluationTotals;
  caveats: readonly string[];
  seed: number;
  resamples: number;
  elapsedMs: number;
}

/**
 * Evaluate TREC 2024 RAG support assessments with explicit provenance.
 */
export function evaluateTrecSupport(
  params: EvaluateTrecSupportParams,
): TrecSupportEvaluation {
  const provenance = validateTrecProvenance(params.judgmentProvenance);
  let nistQrelsFile: string | undefined;
  if (params.nistQrelsFile !== undefined && params.nistQrelsFile.trim().length > 0) {
    nistQrelsFile = params.nistQrelsFile.trim();
  }
  if (provenance === "nist_archived_qrels" && nistQrelsFile === undefined) {
    throw new Error(
      "nist_archived_qrels provenance requires a non-empty nistQrelsFile naming the archived NIST qrels",
    );
  }
  if (provenance === "external_judge_not_nist" && nistQrelsFile !== undefined) {
    throw new Error(
      "external_judge_not_nist provenance must not name nistQrelsFile; newly scored Cortex answers are not NIST archival qrels",
    );
  }
  if (!Array.isArray(params.examples) || params.examples.length === 0) {
    throw new Error("TREC support evaluation requires at least one example");
  }
  const seenIds = new Set<string>();
  for (const example of params.examples) {
    if (seenIds.has(example.id)) {
      throw new Error(`TREC support evaluation: duplicate example id ${JSON.stringify(example.id)}`);
    }
    seenIds.add(example.id);
  }
  const seed = params.seed ?? DEFAULT_SEED;
  const resamples = params.resamples ?? DEFAULT_RESAMPLES;
  const started = nowMs();
  const perExample: TrecSupportExampleScore[] = [];
  const totals: TrecSupportEvaluationTotals = {
    sentences: 0,
    zeroCitationSentences: 0,
    citations: 0,
    fullSentences: 0,
    partialSentences: 0,
    noSupportSentences: 0,
    fullCitations: 0,
    partialCitations: 0,
    noSupportCitations: 0,
  };
  for (const example of params.examples) {
    const score = scoreTrecSupportAnswer({
      exampleId: example.id,
      sentences: example.sentences,
      provenance,
    });
    perExample.push(score);
    totals.sentences += score.sentenceCount;
    totals.zeroCitationSentences += score.zeroCitationSentenceCount;
    totals.citations += score.citationCount;
    totals.fullSentences += score.fullSentenceCount;
    totals.partialSentences += score.partialSentenceCount;
    totals.noSupportSentences += score.noSupportSentenceCount;
    totals.fullCitations += score.fullCitationCount;
    totals.partialCitations += score.partialCitationCount;
    totals.noSupportCitations += score.noSupportCitationCount;
  }
  const weightedCitationPrecision = summarize(
    perExample.map((score) => score.weightedCitationPrecision),
    seed,
    resamples,
  );
  const weightedCitationRecall = summarize(
    perExample.map((score) => score.weightedCitationRecall),
    seed,
    resamples,
  );
  const judgeId =
    params.judgeId !== undefined && params.judgeId.trim().length > 0
      ? params.judgeId.trim()
      : provenance === "nist_archived_qrels"
        ? "nist_archived_qrels"
        : "external_judge_not_nist";
  const caveats: string[] = [...TREC_SUPPORT_CAVEATS];
  caveats.push(trecProvenanceCaveat(provenance, nistQrelsFile));
  const elapsedMs = Number((nowMs() - started).toFixed(3));

  const evaluation: TrecSupportEvaluation = {
    n: perExample.length,
    judgmentProvenance: provenance,
    nistAdjudicated: provenance === "nist_archived_qrels",
    judgeId,
    weightedCitationPrecision,
    weightedCitationRecall,
    perExample,
    totals,
    caveats,
    seed,
    resamples,
    elapsedMs,
  };
  if (nistQrelsFile !== undefined) evaluation.nistQrelsFile = nistQrelsFile;
  return evaluation;
}

/* ===========================================================================
 * KILT
 * ========================================================================= */

export const KILT_UPSTREAM = "facebookresearch/KILT";
export const KILT_REPOSITORY_URL = "https://github.com/facebookresearch/KILT";
export const KILT_LICENSE =
  "MIT (KILT code); 2019-08-01 Wikipedia snapshot CC BY-SA 3.0; per-task upstream terms vary";
export const KILT_WIKIPEDIA_SNAPSHOT = "2019-08-01";
export const KILT_KNOWLEDGE_SOURCE_SIZE_GIB = 34.76;
export const KILT_OFFICIAL_TEST_SPLIT = "EvalAI hidden test";

export type KiltTaskId = "fever" | "aida" | "nq" | "hotpotqa" | "trex" | "eli5";
export type KiltTaskMetric = "accuracy" | "em_f1" | "rouge_l";
export type KiltTaskCategory =
  | "fact_checking"
  | "entity_linking"
  | "question_answering"
  | "slot_filling"
  | "dialogue";

export interface KiltTaskSpec {
  id: KiltTaskId;
  name: string;
  category: KiltTaskCategory;
  primaryMetric: KiltTaskMetric;
}

export const KILT_TASKS: readonly KiltTaskSpec[] = [
  { id: "fever", name: "FEVER fact checking", category: "fact_checking", primaryMetric: "accuracy" },
  { id: "aida", name: "AIDA CoNLL-YAGO entity linking", category: "entity_linking", primaryMetric: "accuracy" },
  { id: "nq", name: "Natural Questions", category: "question_answering", primaryMetric: "em_f1" },
  { id: "hotpotqa", name: "HotpotQA", category: "question_answering", primaryMetric: "em_f1" },
  { id: "trex", name: "T-REx slot filling", category: "slot_filling", primaryMetric: "em_f1" },
  { id: "eli5", name: "ELI5 long-form QA", category: "dialogue", primaryMetric: "rouge_l" },
] as const;

export const KILT_TASK_IDS: readonly KiltTaskId[] = KILT_TASKS.map((task) => task.id);

const KILT_TASK_BY_ID = new Map<KiltTaskId, KiltTaskSpec>(
  KILT_TASKS.map((task) => [task.id, task]),
);

export function getKiltTaskSpec(id: KiltTaskId): KiltTaskSpec {
  const spec = KILT_TASK_BY_ID.get(id);
  if (!spec) throw new Error(`unknown KILT task id: ${String(id)}`);
  return spec;
}

export type KiltSplit = "train" | "dev" | "validation" | "test_inputs_only";

export const KILT_SPLITS: readonly KiltSplit[] = [
  "train",
  "dev",
  "validation",
  "test_inputs_only",
];

export const KILT_CAVEATS = [
  "Full KILT knowledge source is the 2019-08-01 Wikipedia dump (34.76 GiB); large ingest/storage budget — pin the exact snapshot URL and revision.",
  "Hidden test answers: KILT releases only test inputs without answers; official test scores require EvalAI submission with strict submission limits, so local runs can only report dev/validation scores — never call a dev score an official test score.",
  "KILT-score is awarded strictly only when R-Precision === 1.0 AND the answer matches; a perfect answer with imperfect provenance and perfect provenance with a wrong answer both score 0.",
  "Five task categories (fact checking, question answering, entity linking, slot filling, dialogue) have different official metrics; pin the task subset and report task-level metrics, not one blended score.",
  "Wikipedia source text is CC BY-SA 3.0 (attribution/share-alike); downstream derived corpora inherit those terms.",
] as const;

/* --------------------------------------------------------- KILT text metrics */

/**
 * SQuAD-style KILT answer normalization: lowercase, strip punctuation and
 * articles a/an/the, collapse whitespace.
 */
export function normalizeKiltAnswer(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\b(a|an|the)\b/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function tokenizeKiltAnswer(text: string): string[] {
  const normalized = normalizeKiltAnswer(text);
  return normalized.length === 0 ? [] : normalized.split(" ");
}

export function kiltExactMatch(
  prediction: string,
  references: readonly string[],
): number {
  const normalizedPrediction = normalizeKiltAnswer(prediction);
  if (normalizedPrediction.length === 0) return 0;
  for (const reference of references) {
    if (normalizeKiltAnswer(reference) === normalizedPrediction) return 1;
  }
  return 0;
}

function tokenF1AgainstReference(
  predictionTokens: readonly string[],
  referenceTokens: readonly string[],
): number {
  if (predictionTokens.length === 0 && referenceTokens.length === 0) return 1;
  if (predictionTokens.length === 0 || referenceTokens.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of referenceTokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  let overlap = 0;
  for (const token of predictionTokens) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      counts.set(token, remaining - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / predictionTokens.length;
  const recall = overlap / referenceTokens.length;
  return precision + recall > 0
    ? (2 * precision * recall) / (precision + recall)
    : 0;
}

export function kiltTokenF1(
  prediction: string,
  references: readonly string[],
): number {
  const predictionTokens = tokenizeKiltAnswer(prediction);
  let best = 0;
  for (const reference of references) {
    const score = tokenF1AgainstReference(
      predictionTokens,
      tokenizeKiltAnswer(reference),
    );
    if (score > best) best = score;
  }
  return round6(best);
}

function lcsLength(left: readonly string[], right: readonly string[]): number {
  const n = left.length;
  const m = right.length;
  if (n === 0 || m === 0) return 0;
  let previous = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i += 1) {
    const current = new Array<number>(m + 1).fill(0);
    const leftToken = left[i - 1] ?? "";
    for (let j = 1; j <= m; j += 1) {
      if (leftToken === (right[j - 1] ?? "")) {
        current[j] = (previous[j - 1] ?? 0) + 1;
      } else {
        current[j] = Math.max(previous[j] ?? 0, current[j - 1] ?? 0);
      }
    }
    previous = current;
  }
  return previous[m] ?? 0;
}

function rougeLAgainstReference(
  predictionTokens: readonly string[],
  referenceTokens: readonly string[],
): number {
  if (predictionTokens.length === 0 && referenceTokens.length === 0) return 1;
  if (predictionTokens.length === 0 || referenceTokens.length === 0) return 0;
  const lcs = lcsLength(predictionTokens, referenceTokens);
  if (lcs === 0) return 0;
  const precision = lcs / predictionTokens.length;
  const recall = lcs / referenceTokens.length;
  return precision + recall > 0
    ? (2 * precision * recall) / (precision + recall)
    : 0;
}

export function kiltRougeL(
  prediction: string,
  references: readonly string[],
): number {
  const predictionTokens = tokenizeKiltAnswer(prediction);
  let best = 0;
  for (const reference of references) {
    const score = rougeLAgainstReference(
      predictionTokens,
      tokenizeKiltAnswer(reference),
    );
    if (score > best) best = score;
  }
  return round6(best);
}

/** Task-specific primary score selected by the KILT task's official metric. */
export function computeKiltTaskScore(
  metric: KiltTaskMetric,
  prediction: string,
  references: readonly string[],
): number {
  if (metric === "rouge_l") return kiltRougeL(prediction, references);
  // Both `accuracy` and `em_f1` tasks report normalized exact match as the
  // official primary task score; F1 is reported alongside it.
  return kiltExactMatch(prediction, references);
}

/* ------------------------------------------------- KILT provenance retrieval */

export interface KiltRetrievalMetrics {
  rPrecision: number;
  recallAtK: number;
  recallAt5: number;
  k: number;
  goldPageCount: number;
  retrievedPageCount: number;
  rPrecisionHits: number;
}

function normalizePageIds(pages: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    const normalized = String(page ?? "").trim();
    if (normalized.length === 0 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Page-level KILT retrieval metrics: R-Precision over the top-R predicted
 * pages (R = number of gold provenance pages) and Recall@k.
 */
export function computeKiltPageRetrieval(
  predictedPages: readonly string[],
  goldPages: readonly string[],
  k = 5,
): KiltRetrievalMetrics {
  const predicted = normalizePageIds(predictedPages);
  const gold = normalizePageIds(goldPages);
  const goldSet = new Set(gold);
  const goldCount = gold.length;
  const effectiveK = Math.max(1, Math.floor(k));
  if (goldCount === 0) {
    return {
      rPrecision: 0,
      recallAtK: 0,
      recallAt5: 0,
      k: effectiveK,
      goldPageCount: 0,
      retrievedPageCount: predicted.length,
      rPrecisionHits: 0,
    };
  }
  const topR = predicted.slice(0, goldCount);
  let rPrecisionHits = 0;
  for (const page of topR) {
    if (goldSet.has(page)) rPrecisionHits += 1;
  }
  const topK = predicted.slice(0, effectiveK);
  let hitsTopK = 0;
  for (const page of topK) {
    if (goldSet.has(page)) hitsTopK += 1;
  }
  const top5 = predicted.slice(0, 5);
  let hitsTop5 = 0;
  for (const page of top5) {
    if (goldSet.has(page)) hitsTop5 += 1;
  }
  return {
    rPrecision: round6(rPrecisionHits / goldCount),
    recallAtK: round6(hitsTopK / goldCount),
    recallAt5: round6(hitsTop5 / goldCount),
    k: effectiveK,
    goldPageCount: goldCount,
    retrievedPageCount: predicted.length,
    rPrecisionHits,
  };
}

/**
 * Official KILT-score: strictly 1 only when R-Precision === 1.0 AND the answer
 * matches; otherwise 0. No partial credit.
 */
export function computeKiltScore(input: {
  rPrecision: number;
  answerMatches: boolean;
}): number {
  return input.rPrecision === 1 && input.answerMatches === true ? 1 : 0;
}

export interface KiltExample {
  id: string;
  query?: string;
  goldAnswers: readonly string[];
  /** Gold Wikipedia page IDs (KILT provenance). */
  goldPages: readonly string[];
  predictedAnswer: string;
  /** Ranked predicted Wikipedia page IDs. */
  predictedPages: readonly string[];
  /**
   * Optional explicit answer-match flag for task-specific scoring; defaults to
   * normalized exact match against goldAnswers.
   */
  answerMatches?: boolean;
}

export interface KiltExampleScore {
  exampleId: string;
  task: KiltTaskId;
  taskMetric: KiltTaskMetric;
  em: number;
  f1: number;
  rougeL: number;
  taskScore: number;
  rPrecision: number;
  recallAtK: number;
  recallAt5: number;
  k: number;
  goldPageCount: number;
  answerMatches: boolean;
  kiltScore: number;
}

export interface ScoreKiltExampleParams {
  task: KiltTaskId;
  example: KiltExample;
  recallK?: number;
}

export function scoreKiltExample(
  params: ScoreKiltExampleParams,
): KiltExampleScore {
  const spec = getKiltTaskSpec(params.task);
  const example = params.example;
  if (!example || typeof example.predictedAnswer !== "string") {
    throw new Error(`KILT ${spec.id}: example requires a predictedAnswer string`);
  }
  const references = Array.isArray(example.goldAnswers) ? example.goldAnswers : [];
  const em = kiltExactMatch(example.predictedAnswer, references);
  const f1 = kiltTokenF1(example.predictedAnswer, references);
  const rougeL = kiltRougeL(example.predictedAnswer, references);
  const taskScore = computeKiltTaskScore(
    spec.primaryMetric,
    example.predictedAnswer,
    references,
  );
  const retrieval = computeKiltPageRetrieval(
    example.predictedPages ?? [],
    example.goldPages ?? [],
    params.recallK ?? 5,
  );
  const answerMatches = example.answerMatches ?? em === 1;
  const kiltScore = computeKiltScore({
    rPrecision: retrieval.rPrecision,
    answerMatches,
  });
  return {
    exampleId: example.id,
    task: spec.id,
    taskMetric: spec.primaryMetric,
    em,
    f1,
    rougeL,
    taskScore: round6(taskScore),
    rPrecision: retrieval.rPrecision,
    recallAtK: retrieval.recallAtK,
    recallAt5: retrieval.recallAt5,
    k: retrieval.k,
    goldPageCount: retrieval.goldPageCount,
    answerMatches,
    kiltScore,
  };
}

export interface EvaluateKiltParams {
  task: KiltTaskId;
  examples: readonly KiltExample[];
  split?: KiltSplit;
  recallK?: number;
  seed?: number;
  resamples?: number;
}

export interface KiltEvaluation {
  task: KiltTaskId;
  spec: KiltTaskSpec;
  split: KiltSplit;
  n: number;
  taskScore: TrecBootstrapSummary;
  em: TrecBootstrapSummary;
  f1: TrecBootstrapSummary;
  rougeL: TrecBootstrapSummary;
  rPrecision: TrecBootstrapSummary;
  recallAtK: TrecBootstrapSummary;
  kiltScore: TrecBootstrapSummary;
  kiltScoreCount: number;
  recallK: number;
  examples: KiltExampleScore[];
  caveats: readonly string[];
  seed: number;
  resamples: number;
  elapsedMs: number;
}

function validateKiltSplit(raw: unknown): KiltSplit {
  if (typeof raw === "string" && (KILT_SPLITS as readonly string[]).includes(raw)) {
    return raw as KiltSplit;
  }
  throw new Error(
    `KILT split must be one of ${KILT_SPLITS.join(", ")} (got ${JSON.stringify(raw)})`,
  );
}

export function evaluateKilt(params: EvaluateKiltParams): KiltEvaluation {
  const spec = getKiltTaskSpec(params.task);
  const split = validateKiltSplit(params.split ?? "dev");
  const recallK = Math.max(1, Math.floor(params.recallK ?? 5));
  if (!Array.isArray(params.examples) || params.examples.length === 0) {
    throw new Error(`KILT ${spec.id}: evaluation requires at least one example`);
  }
  const seenIds = new Set<string>();
  for (const example of params.examples) {
    if (seenIds.has(example.id)) {
      throw new Error(`KILT ${spec.id}: duplicate example id ${JSON.stringify(example.id)}`);
    }
    seenIds.add(example.id);
  }
  const seed = params.seed ?? DEFAULT_SEED;
  const resamples = params.resamples ?? DEFAULT_RESAMPLES;
  const started = nowMs();
  const scores: KiltExampleScore[] = [];
  for (const example of params.examples) {
    scores.push(scoreKiltExample({ task: spec.id, example, recallK }));
  }
  const kiltScoreCount = scores.reduce(
    (total, score) => total + score.kiltScore,
    0,
  );
  const caveats: string[] = [...KILT_CAVEATS];
  caveats.push(
    `Evaluated split=${split}; ${split === "test_inputs_only" ? "test inputs carry no answers and can only be submitted to the EvalAI hidden test, never scored locally as official test results." : "local splits are dev/validation scores and must never be called official EvalAI hidden-test scores."}`,
  );
  const elapsedMs = Number((nowMs() - started).toFixed(3));
  return {
    task: spec.id,
    spec,
    split,
    n: scores.length,
    taskScore: summarize(scores.map((score) => score.taskScore), seed, resamples),
    em: summarize(scores.map((score) => score.em), seed, resamples),
    f1: summarize(scores.map((score) => score.f1), seed, resamples),
    rougeL: summarize(scores.map((score) => score.rougeL), seed, resamples),
    rPrecision: summarize(scores.map((score) => score.rPrecision), seed, resamples),
    recallAtK: summarize(scores.map((score) => score.recallAtK), seed, resamples),
    kiltScore: summarize(scores.map((score) => score.kiltScore), seed, resamples),
    kiltScoreCount,
    recallK,
    examples: scores,
    caveats,
    seed,
    resamples,
    elapsedMs,
  };
}

/* ===========================================================================
 * Manifests
 * ========================================================================= */

function defaultEnvironment(): RunEnvironmentReceipt {
  const runtime =
    typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
  const cpuCount = Math.max(1, cpus().length);
  const totalMemoryMb = Math.max(0, Math.round(totalmem() / (1024 * 1024)));
  return {
    runtime,
    os: process.platform,
    arch: process.arch,
    cpuCount,
    totalMemoryMb,
  };
}

export interface TrecKiltRunMetadata {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  environment?: RunEnvironmentReceipt;
  bootstrapSeed?: number;
  samplingSeed?: number;
  resamples?: number;
  flags?: Record<string, BenchmarkFlagValue>;
  accounting?: Partial<RunAccountingReceipt>;
  models?: Partial<BenchmarkModelsInput>;
  allowHistoricalTimestamp?: boolean;
}

function modelReceipt(model: string, revision?: string): ModelRoleReceipt {
  const receipt: ModelRoleReceipt = { model };
  if (revision !== undefined && revision.trim().length > 0) {
    receipt.revision = revision.trim();
  }
  return receipt;
}

function baseModels(judgeModel: string, override?: Partial<BenchmarkModelsInput>): BenchmarkModelsInput {
  const models: BenchmarkModelsInput = {
    embedder: modelReceipt("not_used"),
    embedderDim: 0,
    reranker: modelReceipt("not_used"),
    ingestModel: modelReceipt("not_used"),
    decomposerModel: modelReceipt("not_used"),
    readerModel: modelReceipt("not_used"),
    judgeModel: modelReceipt(judgeModel),
  };
  return { ...models, ...(override ?? {}) };
}

function baseAccounting(
  elapsedMs: number,
  override?: Partial<RunAccountingReceipt>,
): RunAccountingReceipt {
  return {
    wallMs: elapsedMs,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: elapsedMs,
    embedTexts: 0,
    rerankCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
    ...(override ?? {}),
  };
}

export interface BuildTrecSupportManifestOptions {
  evaluation: TrecSupportEvaluation;
  metadata: TrecKiltRunMetadata;
  examples?: readonly TrecSupportExample[];
}

/**
 * Emit a verified `cortex/benchmark-manifest@1` for TREC 2024 RAG support
 * judgments. The manifest records judgment provenance and never presents
 * newly scored Cortex outputs as NIST-adjudicated.
 */
export function buildTrecSupportManifest(
  options: BuildTrecSupportManifestOptions,
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  const examples = options.examples ?? [];
  const contentSha256 =
    examples.length > 0
      ? computeContentDigest({
          benchmark: "trec_2024_rag_support",
          examples: examples
            .map((example) => ({
              id: example.id,
              sentences: example.sentences.map((sentence) => ({
                textSha256: sentence.text !== undefined ? sha256Hex(sentence.text) : null,
                citations: (sentence.citations ?? []).map((citation) => ({
                  passageId: citation.passageId ?? null,
                  level: parseTrecSupportLevel(citation.level),
                })),
              })),
            }))
            .sort((left, right) =>
              left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
            ),
        })
      : computeContentDigest({
          benchmark: "trec_2024_rag_support",
          perExample: evaluation.perExample.map((score) => ({
            id: score.exampleId,
            sentenceCount: score.sentenceCount,
            citationCount: score.citationCount,
            sentenceSupportWeights: score.sentenceSupportWeights,
            citationSupportWeights: score.citationSupportWeights,
          })),
        });
  const splitHash = computeContentDigest({
    benchmark: "trec_2024_rag_support",
    exampleIds: evaluation.perExample.map((score) => score.exampleId).sort(),
    judgmentProvenance: evaluation.judgmentProvenance,
  });
  const datasetReceipt: DatasetReceipt = {
    id: "trec_2024_rag_support",
    origin: "external",
    upstreamRef: "trec.nist.gov/rag2024 (TREC 2024 RAG Track)",
    license: "No explicit license stated (NIST TREC 2024 RAG data and UMBRELA qrels)",
    accessStatus: "license_review",
    contentSha256,
    splitHash,
    splitRule:
      `TREC 2024 RAG Track 301 test topics; support level mapping Full=1.0/Partial=0.5/NoSupport=0.0; ` +
      `zero-citation sentences counted NoSupport; judgmentProvenance=${evaluation.judgmentProvenance}; ` +
      `nistAdjudicated=${evaluation.nistAdjudicated}; judge=${evaluation.judgeId}`,
    nDocuments: evaluation.totals.citations,
    nQueries: evaluation.n,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    benchmark: "trec_2024_rag_support",
    judgmentProvenance: evaluation.judgmentProvenance,
    nistAdjudicated: evaluation.nistAdjudicated,
    judgedRunIsNistArchived: evaluation.nistAdjudicated,
    nistQrelsFile: evaluation.nistQrelsFile ?? null,
    zeroCitationSentencesPenalized: true,
    supportLevelMapping: "Full=1.0,Partial=0.5,NoSupport=0.0",
    totalsSentences: evaluation.totals.sentences,
    totalsCitations: evaluation.totals.citations,
    totalsZeroCitationSentences: evaluation.totals.zeroCitationSentences,
    caveats: evaluation.caveats.join(" | "),
    ...(metadata.flags ?? {}),
  };
  const suites: SuiteResultReceipt[] = [
    {
      id: "trec_2024_rag_weighted_citation_precision",
      origin: "external",
      n: evaluation.weightedCitationPrecision.n,
      primaryMetric: "weighted citation precision (Full=1, Partial=0.5, NoSupport=0)",
      score: evaluation.weightedCitationPrecision.mean,
      ci95: evaluation.weightedCitationPrecision.ci95,
      lowSampleWarning:
        evaluation.weightedCitationPrecision.n < LOW_SAMPLE_N_THRESHOLD ||
        evaluation.weightedCitationPrecision.lowSampleWarning,
      status: "complete",
    },
    {
      id: "trec_2024_rag_weighted_citation_recall",
      origin: "external",
      n: evaluation.weightedCitationRecall.n,
      primaryMetric: "weighted citation recall (zero-citation sentences = NoSupport)",
      score: evaluation.weightedCitationRecall.mean,
      ci95: evaluation.weightedCitationRecall.ci95,
      lowSampleWarning:
        evaluation.weightedCitationRecall.n < LOW_SAMPLE_N_THRESHOLD ||
        evaluation.weightedCitationRecall.lowSampleWarning,
      status: "complete",
    },
  ];
  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets: [datasetReceipt],
    models: baseModels(evaluation.judgeId, metadata.models),
    flags,
    environment: metadata.environment ?? defaultEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.seed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting: baseAccounting(evaluation.elapsedMs, metadata.accounting),
    suites,
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `TREC 2024 RAG support manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}

export interface BuildKiltManifestOptions {
  evaluation: KiltEvaluation;
  metadata: TrecKiltRunMetadata;
  examples?: readonly KiltExample[];
}

/**
 * Emit a verified `cortex/benchmark-manifest@1` for a KILT task evaluation.
 */
export function buildKiltManifest(
  options: BuildKiltManifestOptions,
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  const examples = options.examples ?? [];
  const goldPageSet = new Set<string>();
  for (const example of examples) {
    for (const page of example.goldPages) {
      const normalized = String(page ?? "").trim();
      if (normalized.length > 0) goldPageSet.add(normalized);
    }
  }
  let nDocuments = goldPageSet.size;
  if (nDocuments === 0) {
    for (const score of evaluation.examples) {
      nDocuments += score.goldPageCount;
    }
  }
  const contentSha256 =
    examples.length > 0
      ? computeContentDigest({
          benchmark: "kilt",
          task: evaluation.task,
          examples: examples
            .map((example) => ({
              id: example.id,
              goldAnswers: example.goldAnswers,
              goldPages: [...example.goldPages].map((page) => String(page).trim()).sort(),
            }))
            .sort((left, right) =>
              left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
            ),
        })
      : computeContentDigest({
          benchmark: "kilt",
          task: evaluation.task,
          rows: evaluation.examples.map((score) => ({
            id: score.exampleId,
            em: score.em,
            rPrecision: score.rPrecision,
            kiltScore: score.kiltScore,
          })),
        });
  const splitHash = computeContentDigest({
    benchmark: "kilt",
    task: evaluation.task,
    split: evaluation.split,
    exampleIds: evaluation.examples.map((score) => score.exampleId).sort(),
  });
  const datasetReceipt: DatasetReceipt = {
    id: `kilt_${evaluation.task}`,
    origin: "external",
    upstreamRef: `${KILT_UPSTREAM} (${evaluation.task})`,
    license: KILT_LICENSE,
    accessStatus: "public_kilt_dev",
    contentSha256,
    splitHash,
    splitRule:
      `KILT task=${evaluation.task} category=${evaluation.spec.category}; split=${evaluation.split}; ` +
      `knowledgeSource=${KILT_WIKIPEDIA_SNAPSHOT} Wikipedia snapshot (${KILT_KNOWLEDGE_SOURCE_SIZE_GIB} GiB); ` +
      `officialTestSplit=${KILT_OFFICIAL_TEST_SPLIT}; kiltScoreGate=R-Precision===1.0 AND answerMatches`,
    nDocuments,
    nQueries: evaluation.n,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    benchmark: "kilt_full",
    task: evaluation.task,
    taskName: evaluation.spec.name,
    taskCategory: evaluation.spec.category,
    taskMetric: evaluation.spec.primaryMetric,
    split: evaluation.split,
    knowledgeSnapshot: `${KILT_WIKIPEDIA_SNAPSHOT} Wikipedia`,
    knowledgeSizeGiB: KILT_KNOWLEDGE_SOURCE_SIZE_GIB,
    officialTestSplit: KILT_OFFICIAL_TEST_SPLIT,
    kiltScoreStrictGate: "R-Precision === 1.0 AND answerMatches",
    kiltScoreCount: evaluation.kiltScoreCount,
    recallK: evaluation.recallK,
    caveats: evaluation.caveats.join(" | "),
    ...(metadata.flags ?? {}),
  };
  const suites: SuiteResultReceipt[] = [
    {
      id: `kilt_${evaluation.task}_task_score`,
      origin: "external",
      n: evaluation.taskScore.n,
      primaryMetric: `KILT task score (${evaluation.spec.primaryMetric})`,
      score: evaluation.taskScore.mean,
      ci95: evaluation.taskScore.ci95,
      lowSampleWarning:
        evaluation.taskScore.n < LOW_SAMPLE_N_THRESHOLD ||
        evaluation.taskScore.lowSampleWarning,
      status: "complete",
    },
    {
      id: `kilt_${evaluation.task}_em`,
      origin: "external",
      n: evaluation.em.n,
      primaryMetric: "exact match (normalized)",
      score: evaluation.em.mean,
      ci95: evaluation.em.ci95,
      lowSampleWarning: evaluation.em.n < LOW_SAMPLE_N_THRESHOLD || evaluation.em.lowSampleWarning,
      status: "complete",
    },
    {
      id: `kilt_${evaluation.task}_f1`,
      origin: "external",
      n: evaluation.f1.n,
      primaryMetric: "token F1",
      score: evaluation.f1.mean,
      ci95: evaluation.f1.ci95,
      lowSampleWarning: evaluation.f1.n < LOW_SAMPLE_N_THRESHOLD || evaluation.f1.lowSampleWarning,
      status: "complete",
    },
    {
      id: `kilt_${evaluation.task}_rouge_l`,
      origin: "external",
      n: evaluation.rougeL.n,
      primaryMetric: "ROUGE-L (token LCS F1)",
      score: evaluation.rougeL.mean,
      ci95: evaluation.rougeL.ci95,
      lowSampleWarning:
        evaluation.rougeL.n < LOW_SAMPLE_N_THRESHOLD || evaluation.rougeL.lowSampleWarning,
      status: "complete",
    },
    {
      id: `kilt_${evaluation.task}_r_precision`,
      origin: "external",
      n: evaluation.rPrecision.n,
      primaryMetric: "page-level R-Precision",
      score: evaluation.rPrecision.mean,
      ci95: evaluation.rPrecision.ci95,
      lowSampleWarning:
        evaluation.rPrecision.n < LOW_SAMPLE_N_THRESHOLD ||
        evaluation.rPrecision.lowSampleWarning,
      status: "complete",
    },
    {
      id: `kilt_${evaluation.task}_recall_at_k`,
      origin: "external",
      n: evaluation.recallAtK.n,
      primaryMetric: `page-level Recall@${evaluation.recallK}`,
      score: evaluation.recallAtK.mean,
      ci95: evaluation.recallAtK.ci95,
      lowSampleWarning:
        evaluation.recallAtK.n < LOW_SAMPLE_N_THRESHOLD ||
        evaluation.recallAtK.lowSampleWarning,
      status: "complete",
    },
    {
      id: `kilt_${evaluation.task}_kilt_score`,
      origin: "external",
      n: evaluation.kiltScore.n,
      primaryMetric: "official KILT-score (R-Precision === 1.0 AND answerMatches)",
      score: evaluation.kiltScore.mean,
      ci95: evaluation.kiltScore.ci95,
      lowSampleWarning:
        evaluation.kiltScore.n < LOW_SAMPLE_N_THRESHOLD ||
        evaluation.kiltScore.lowSampleWarning,
      status: "complete",
    },
  ];
  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets: [datasetReceipt],
    models: baseModels("not_used", metadata.models),
    flags,
    environment: metadata.environment ?? defaultEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.seed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting: baseAccounting(evaluation.elapsedMs, metadata.accounting),
    suites,
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `KILT manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}
