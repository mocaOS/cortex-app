#!/usr/bin/env bun
/**
 * ALCE (ASQA / QAMPARI / ELI5 dev) citation + correctness adapter (Wave 48).
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 * Registry entry: `alce_full` (external citation benchmark, 3 datasets,
 * 1,000 dev examples each = 3,000, no training set).
 *
 * Official protocol pins (`princeton-nlp/ALCE`, MIT):
 *   - ASQA, QAMPARI and ELI5 dev splits, 1,000 examples each, no training set.
 *   - Inline citations `[1]`, `[2]`, `[1][2]` map 1-based to the pre-retrieved
 *     evidence passages shipped with the example (DPR/GTR top-100 for
 *     ASQA/QAMPARI, BM25 top-100 for ELI5; record the retrieval arm used).
 *   - Citation recall: fraction of sentences whose cited passages (the
 *     concatenation of all cited passages for the sentence) entail the
 *     sentence under the pluggable `EntailmentChecker` (TRUE-NLI / calibrated
 *     judge in live runs; deterministic fixtures in unit tests). Sentences
 *     without a resolvable citation are not entailed.
 *   - Citation precision: fraction of cited passages that individually
 *     contribute to entailing the sentence (ALCE's entailment-based relevance:
 *     a citation contributes when removing it breaks entailment of the
 *     sentence, and the full cited set entails the sentence).
 *   - Dataset correctness:
 *       ASQA  — answer exact-match recall over the gold short answers.
 *       QAMPARI — prediction precision and recall with the recall-5 cap.
 *       ELI5  — subclaim recall (response entails each gold subclaim).
 *   - Cortex additive diagnostic, reported SEPARATELY and never mixed into the
 *     official ALCE metrics: verbatim quote coverage (fraction of cited
 *     (sentence, passage) pairs sharing a verbatim token n-gram).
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

/* ------------------------------------------------------------- constants */

export const ALCE_UPSTREAM = "princeton-nlp/ALCE";
export const ALCE_REPOSITORY_URL = "https://github.com/princeton-nlp/ALCE";
export const ALCE_LICENSE =
  "MIT (ALCE repository); upstream ASQA/QAMPARI/ELI5 data retain their own terms";
export const ALCE_DEV_EXAMPLES_PER_DATASET = 1000;
export const ALCE_SPLIT = "dev";
export const ALCE_DEFAULT_MIN_QUOTE_TOKENS = 3;

export type AlceDatasetId = "asqa" | "qampari" | "eli5";

export type AlceCorrectnessMetric =
  | "asqa_exact_match_recall"
  | "qampari_precision_recall"
  | "eli5_subclaim_recall";

export interface AlceDatasetSpec {
  id: AlceDatasetId;
  name: string;
  split: "dev";
  devExamples: number;
  noTrainingSet: true;
  /** Which retrieval arm produced the pre-retrieved passages for this split. */
  retrievalArm: string;
  correctnessMetric: AlceCorrectnessMetric;
  license: string;
}

/**
 * All three official ALCE datasets, 1,000 dev examples each, no training set.
 * Passage retrieval is the context shipped with the ALCE release (pre-retrieved
 * top-100 + reranked oracle top-5); the exact arm used must be recorded.
 */
export const ALCE_DATASETS: readonly AlceDatasetSpec[] = [
  {
    id: "asqa",
    name: "ASQA (Ambiguous Question Answering)",
    split: "dev",
    devExamples: ALCE_DEV_EXAMPLES_PER_DATASET,
    noTrainingSet: true,
    retrievalArm: "GTR top-100 + reranked oracle top-5 (ALCE pre-retrieved contexts)",
    correctnessMetric: "asqa_exact_match_recall",
    license: ALCE_LICENSE,
  },
  {
    id: "qampari",
    name: "QAMPARI (Question Answering with Many Possible Answers, entity list)",
    split: "dev",
    devExamples: ALCE_DEV_EXAMPLES_PER_DATASET,
    noTrainingSet: true,
    retrievalArm: "GTR top-100 + reranked oracle top-5 (ALCE pre-retrieved contexts)",
    correctnessMetric: "qampari_precision_recall",
    license: ALCE_LICENSE,
  },
  {
    id: "eli5",
    name: "ELI5 (long-form explanatory answers)",
    split: "dev",
    devExamples: ALCE_DEV_EXAMPLES_PER_DATASET,
    noTrainingSet: true,
    retrievalArm: "BM25 top-100 + reranked oracle top-5 (ALCE pre-retrieved contexts)",
    correctnessMetric: "eli5_subclaim_recall",
    license: ALCE_LICENSE,
  },
] as const;

export const ALCE_DATASET_IDS: readonly AlceDatasetId[] = ALCE_DATASETS.map(
  (dataset) => dataset.id,
);

const ALCE_DATASET_BY_ID = new Map<AlceDatasetId, AlceDatasetSpec>(
  ALCE_DATASETS.map((dataset) => [dataset.id, dataset]),
);

export function getAlceDatasetSpec(id: AlceDatasetId): AlceDatasetSpec {
  const spec = ALCE_DATASET_BY_ID.get(id);
  if (!spec) throw new Error(`unknown ALCE dataset id: ${String(id)}`);
  return spec;
}

/**
 * Explicit ALCE caveats logged on every run and manifest.
 */
export const ALCE_CAVEATS = [
  "Citation recall and citation precision are entailment-based NLI proxies (TRUE-NLI / a calibrated judge in live runs), not human adjudication.",
  "Citation precision is entailment-based and does NOT require a minimal citation set: redundant citations that can be removed without breaking entailment are counted as non-contributing, while jointly necessary citations each contribute.",
  "Citation metrics ignore partial support: a sentence is treated as either entailed or not entailed by its cited passages.",
  "ASQA, QAMPARI and ELI5 each carry 1,000 dev examples (no training set); report per-dataset citation precision/recall and correctness and never blend them into one headline without the per-dataset breakdown.",
  "ALCE ships pre-retrieved contexts (DPR/GTR top-100 for ASQA/QAMPARI, BM25 top-100 for ELI5, plus reranked oracle top-5); record which retrieval arm produced the contexts.",
  "Dataset correctness metrics (ASQA exact-match recall, QAMPARI precision/recall with recall-5 cap, ELI5 subclaim recall) are reported separately from citation metrics.",
  "Verbatim quote coverage is a Cortex additive diagnostic reported separately; it is NOT an official ALCE metric.",
  "Upstream ASQA/QAMPARI/ELI5 source data retain their own terms beyond the ALCE repository MIT license.",
] as const;

/* --------------------------------------------------------- sentence/citation */

export interface ParsedAlceSentence {
  /** Sentence text with inline citation markers stripped. */
  text: string;
  /** Original sentence text including citation markers. */
  raw: string;
  /** Unique 1-based cited passage indices in order of first appearance. */
  citationIndices: number[];
}

const CITATION_GROUP_SOURCE = "\\[(\\d+(?:\\s*,\\s*\\d+)*)\\]";

function newCitationRegex(): RegExp {
  return new RegExp(CITATION_GROUP_SOURCE, "gu");
}

function splitRawSentences(response: string): string[] {
  const normalized = String(response ?? "").replace(/\r\n?/g, "\n");
  const chunks: string[] = [];
  for (const line of normalized.split(/\n+/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split(/(?<=[.!?])\s+/u);
    for (const part of parts) {
      const sentence = part.trim();
      if (sentence.length > 0) chunks.push(sentence);
    }
  }
  return chunks;
}

function stripCitations(raw: string): string {
  return raw
    .replace(newCitationRegex(), " ")
    .replace(/\s+/gu, " ")
    .replace(/\s+([.,!?;:])/gu, "$1")
    .trim();
}

function extractCitationIndices(raw: string): number[] {
  const indices: number[] = [];
  const seen = new Set<number>();
  const regex = newCitationRegex();
  for (const match of raw.matchAll(regex)) {
    const inner = match[1];
    if (inner === undefined) continue;
    for (const part of inner.split(",")) {
      const value = Number(part.trim());
      if (!Number.isInteger(value) || value < 1) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      indices.push(value);
    }
  }
  return indices;
}

/**
 * Split a response into sentences and parse inline citations `[1]`, `[2]`,
 * `[1][2]` (and comma variants `[1, 2]`), mapping each sentence's unique
 * 1-based passage indices in order of appearance.
 */
export function parseAlceCitations(response: string): ParsedAlceSentence[] {
  const sentences: ParsedAlceSentence[] = [];
  for (const raw of splitRawSentences(response)) {
    const text = stripCitations(raw);
    if (text.length === 0 && extractCitationIndices(raw).length === 0) continue;
    sentences.push({
      raw,
      text,
      citationIndices: extractCitationIndices(raw),
    });
  }
  return sentences;
}

/* ----------------------------------------------------------- entailment */

/**
 * Pluggable entailment checker. Live runs plug in TRUE-NLI or a calibrated
 * judge (sync or async); hermetic unit tests plug in deterministic fixtures.
 * `entails(premise, hypothesis)` returns true when the premise entails the
 * hypothesis.
 */
export interface EntailmentChecker {
  id?: string;
  entails(premise: string, hypothesis: string): boolean | Promise<boolean>;
}

async function checkEntailment(
  checker: EntailmentChecker,
  premise: string,
  hypothesis: string,
): Promise<boolean> {
  if (hypothesis.trim().length === 0) return false;
  return Boolean(await Promise.resolve(checker.entails(premise, hypothesis)));
}

/* ------------------------------------------- verbatim quote diagnostic */

const VERBATIM_TOKEN_RE = /[\p{L}\p{N}]+/gu;

function tokenizeVerbatim(text: string): string[] {
  const source = String(text ?? "").toLowerCase();
  return source.match(VERBATIM_TOKEN_RE) ?? [];
}

/**
 * Cortex additive diagnostic: true when `sentence` shares a verbatim contiguous
 * token n-gram of length >= `minTokens` with `passage` (case-insensitive,
 * punctuation-insensitive). Never used in the official ALCE metrics.
 */
export function hasVerbatimQuote(
  sentence: string,
  passage: string,
  minTokens: number = ALCE_DEFAULT_MIN_QUOTE_TOKENS,
): boolean {
  const window = Math.max(1, Math.floor(minTokens));
  const sentenceTokens = tokenizeVerbatim(sentence);
  const passageTokens = tokenizeVerbatim(passage);
  if (sentenceTokens.length < window || passageTokens.length < window) {
    return false;
  }
  const passageNgrams = new Set<string>();
  for (let i = 0; i + window <= passageTokens.length; i += 1) {
    passageNgrams.add(passageTokens.slice(i, i + window).join(" "));
  }
  for (let i = 0; i + window <= sentenceTokens.length; i += 1) {
    if (passageNgrams.has(sentenceTokens.slice(i, i + window).join(" "))) {
      return true;
    }
  }
  return false;
}

/* --------------------------------------------- dataset correctness metrics */

function normalizeForMatch(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function containsNormalizedPhrase(haystack: string, needle: string): boolean {
  if (haystack.length === 0 || needle.length === 0) return false;
  return ` ${haystack} `.includes(` ${needle} `);
}

export type AsqaGoldAnswers = readonly (string | readonly string[])[];

/**
 * ASQA `str-em` recall: fraction of gold short answers whose normalized string
 * appears in the normalized response. Each gold entry may be a string or a
 * list of alias answers.
 */
export function scoreAsqaExactMatchRecall(
  response: string,
  goldAnswers: AsqaGoldAnswers,
): number {
  if (goldAnswers.length === 0) return 0;
  const normalizedResponse = normalizeForMatch(response);
  let hits = 0;
  for (const gold of goldAnswers) {
    const aliases = typeof gold === "string" ? [gold] : gold;
    const matched = aliases.some((alias) =>
      containsNormalizedPhrase(normalizedResponse, normalizeForMatch(alias)),
    );
    if (matched) hits += 1;
  }
  return round6(hits / goldAnswers.length);
}

export interface QampariScore {
  precision: number;
  recall: number;
  f1: number;
  predictedCount: number;
  goldCount: number;
  cappedGoldCount: number;
  cap: number;
}

/**
 * QAMPARI prediction precision and recall with the official recall-5 cap.
 * Precision = matched unique predicted answers / unique predicted answers.
 * Recall = matched gold answers among the first `cap` (5) gold answers /
 * min(|gold|, cap).
 */
export function scoreQampariAnswers(
  predicted: readonly string[],
  gold: readonly string[],
  cap = 5,
): QampariScore {
  const uniqueNormalized = (values: readonly string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const value of values) {
      const norm = normalizeForMatch(value);
      if (norm.length === 0 || seen.has(norm)) continue;
      seen.add(norm);
      out.push(norm);
    }
    return out;
  };
  const predictedNorm = uniqueNormalized(predicted);
  const goldNorm = uniqueNormalized(gold);
  const effectiveCap = Math.max(1, Math.floor(cap));
  const goldCapped = goldNorm.slice(0, effectiveCap);
  const goldAllSet = new Set(goldNorm);
  const predictedSet = new Set(predictedNorm);
  const matchedPredicted = predictedNorm.filter((value) =>
    goldAllSet.has(value),
  ).length;
  const matchedGoldCapped = goldCapped.filter((value) =>
    predictedSet.has(value),
  ).length;
  const precision =
    predictedNorm.length > 0 ? matchedPredicted / predictedNorm.length : 0;
  const recall =
    goldCapped.length > 0 ? matchedGoldCapped / goldCapped.length : 0;
  const f1 =
    precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    precision: round6(precision),
    recall: round6(recall),
    f1: round6(f1),
    predictedCount: predictedNorm.length,
    goldCount: goldNorm.length,
    cappedGoldCount: goldCapped.length,
    cap: effectiveCap,
  };
}

/**
 * ELI5 subclaim recall: fraction of gold subclaims entailed by the response
 * under the supplied entailment checker.
 */
export async function scoreEli5SubclaimRecall(
  response: string,
  subclaims: readonly string[],
  entailmentChecker: EntailmentChecker,
): Promise<number> {
  if (subclaims.length === 0) return 0;
  let entailed = 0;
  for (const subclaim of subclaims) {
    if (subclaim.trim().length === 0) continue;
    if (await checkEntailment(entailmentChecker, response, subclaim)) {
      entailed += 1;
    }
  }
  return round6(entailed / subclaims.length);
}

/* -------------------------------------------------------------- scoring */

export interface AlcePassage {
  id?: string;
  text: string;
}

export interface AlceExample {
  id: string;
  query?: string;
  response: string;
  /** Pre-retrieved passages; citation `[i]` maps 1-based to passages[i - 1]. */
  passages: readonly AlcePassage[];
  /** ASQA gold short answers (each entry is a string or alias list). */
  goldAnswers?: AsqaGoldAnswers;
  /** QAMPARI gold answer entities. */
  goldEntities?: readonly string[];
  /** QAMPARI predicted answer entities (parsed from the model output by caller). */
  predictedAnswers?: readonly string[];
  /** ELI5 gold subclaims (pre-decomposed claims for claim recall). */
  goldSubclaims?: readonly string[];
}

export interface AlceCorrectnessScore {
  metric: AlceCorrectnessMetric;
  /** Primary scalar correctness metric for this dataset. */
  primary: number;
  precision?: number;
  recall?: number;
  f1?: number;
}

export interface AlceExampleScore {
  exampleId: string;
  dataset: AlceDatasetId;
  sentenceCount: number;
  citedSentenceCount: number;
  zeroCitationSentenceCount: number;
  citationCount: number;
  unresolvedCitationCount: number;
  entailedSentenceCount: number;
  contributingCitationCount: number;
  citationRecall: number;
  citationPrecision: number;
  /** Cortex additive diagnostic; 0..1 over resolved cited pairs. */
  verbatimQuoteCoverage: number;
  verbatimQuoteHits: number;
  verbatimQuotePairs: number;
  correctness?: AlceCorrectnessScore;
}

export interface ScoreAlceExampleParams {
  dataset: AlceDatasetId;
  example: AlceExample;
  entailmentChecker: EntailmentChecker;
  minQuoteTokens?: number;
}

/**
 * Score one ALCE example: official citation recall + citation precision under
 * the supplied entailment checker, dataset correctness, and the separate
 * Cortex verbatim quote coverage diagnostic.
 */
export async function scoreAlceExample(
  params: ScoreAlceExampleParams,
): Promise<AlceExampleScore> {
  const { dataset, example, entailmentChecker } = params;
  const minQuoteTokens = params.minQuoteTokens ?? ALCE_DEFAULT_MIN_QUOTE_TOKENS;
  const spec = getAlceDatasetSpec(dataset);
  if (!example || typeof example.response !== "string") {
    throw new Error(`ALCE ${dataset} example requires a response string`);
  }
  if (!Array.isArray(example.passages)) {
    throw new Error(`ALCE ${dataset} example ${example.id}: passages must be an array`);
  }
  const passages = example.passages;
  const resolvePassage = (index: number): string | null => {
    if (index < 1 || index > passages.length) return null;
    const passage = passages[index - 1];
    return passage ? passage.text : null;
  };

  const parsed = parseAlceCitations(example.response);
  let sentenceCount = 0;
  let citedSentenceCount = 0;
  let zeroCitationSentenceCount = 0;
  let citationCount = 0;
  let unresolvedCitationCount = 0;
  let entailedSentenceCount = 0;
  let contributingCitationCount = 0;
  let verbatimQuoteHits = 0;
  let verbatimQuotePairs = 0;

  for (const sentence of parsed) {
    sentenceCount += 1;
    const indices = sentence.citationIndices;
    citationCount += indices.length;
    if (indices.length === 0) {
      zeroCitationSentenceCount += 1;
      continue;
    }
    citedSentenceCount += 1;

    const resolved: Array<{ index: number; text: string }> = [];
    for (const index of indices) {
      const text = resolvePassage(index);
      if (text === null) {
        unresolvedCitationCount += 1;
        continue;
      }
      resolved.push({ index, text });
    }
    if (resolved.length === 0) continue;

    const fullPremise = resolved.map((entry) => entry.text).join("\n");
    const fullEntailed = await checkEntailment(
      entailmentChecker,
      fullPremise,
      sentence.text,
    );
    if (fullEntailed) entailedSentenceCount += 1;

    for (const entry of resolved) {
      verbatimQuotePairs += 1;
      if (hasVerbatimQuote(sentence.text, entry.text, minQuoteTokens)) {
        verbatimQuoteHits += 1;
      }
      if (!fullEntailed) continue;
      const others = resolved.filter((other) => other.index !== entry.index);
      let contributes: boolean;
      if (others.length === 0) {
        contributes = true;
      } else {
        const otherPremise = others.map((other) => other.text).join("\n");
        contributes = !(await checkEntailment(
          entailmentChecker,
          otherPremise,
          sentence.text,
        ));
      }
      if (contributes) contributingCitationCount += 1;
    }
  }

  const citationRecall =
    sentenceCount > 0 ? entailedSentenceCount / sentenceCount : 0;
  const citationPrecision =
    citationCount > 0 ? contributingCitationCount / citationCount : 0;
  const verbatimQuoteCoverage =
    verbatimQuotePairs > 0 ? verbatimQuoteHits / verbatimQuotePairs : 0;

  const cleanedResponse = parsed.map((sentence) => sentence.text).join(" ");
  let correctness: AlceCorrectnessScore | undefined;
  if (dataset === "asqa") {
    const recall = scoreAsqaExactMatchRecall(
      cleanedResponse,
      example.goldAnswers ?? [],
    );
    correctness = {
      metric: spec.correctnessMetric,
      primary: recall,
      recall,
    };
  } else if (dataset === "qampari") {
    const qampari = scoreQampariAnswers(
      example.predictedAnswers ?? [],
      example.goldEntities ?? [],
    );
    correctness = {
      metric: spec.correctnessMetric,
      primary: qampari.recall,
      precision: qampari.precision,
      recall: qampari.recall,
      f1: qampari.f1,
    };
  } else if (dataset === "eli5") {
    const recall = await scoreEli5SubclaimRecall(
      cleanedResponse,
      example.goldSubclaims ?? [],
      entailmentChecker,
    );
    correctness = {
      metric: spec.correctnessMetric,
      primary: recall,
      recall,
    };
  }

  const score: AlceExampleScore = {
    exampleId: example.id,
    dataset,
    sentenceCount,
    citedSentenceCount,
    zeroCitationSentenceCount,
    citationCount,
    unresolvedCitationCount,
    entailedSentenceCount,
    contributingCitationCount,
    citationRecall: round6(citationRecall),
    citationPrecision: round6(citationPrecision),
    verbatimQuoteCoverage: round6(verbatimQuoteCoverage),
    verbatimQuoteHits,
    verbatimQuotePairs,
  };
  if (correctness !== undefined) score.correctness = correctness;
  return score;
}

/* ------------------------------------------------------------ aggregation */

export interface AlceBootstrapSummary {
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function summarize(
  values: readonly number[],
  seed: number,
  resamples: number,
): AlceBootstrapSummary {
  const result = meanBootstrapCi95(values, { seed, resamples });
  return {
    n: result.n,
    mean: result.mean,
    ci95: result.ci95,
    lowSampleWarning: result.lowSampleWarning,
  };
}

export interface AlceEvaluationTotals {
  sentences: number;
  citedSentences: number;
  zeroCitationSentences: number;
  citations: number;
  unresolvedCitations: number;
  entailedSentences: number;
  contributingCitations: number;
  verbatimQuoteHits: number;
  verbatimQuotePairs: number;
}

export interface AlceDatasetEvaluation {
  dataset: AlceDatasetId;
  spec: AlceDatasetSpec;
  n: number;
  citationRecall: AlceBootstrapSummary;
  citationPrecision: AlceBootstrapSummary;
  verbatimQuoteCoverage: AlceBootstrapSummary;
  correctness?: AlceBootstrapSummary;
  correctnessPrecision?: AlceBootstrapSummary;
  correctnessRecall?: AlceBootstrapSummary;
  correctnessMetric: AlceCorrectnessMetric;
  totals: AlceEvaluationTotals;
  examples: AlceExampleScore[];
  entailmentCheckerId: string;
  seed: number;
  resamples: number;
  elapsedMs: number;
}

export interface EvaluateAlceDatasetParams {
  dataset: AlceDatasetId;
  examples: readonly AlceExample[];
  entailmentChecker: EntailmentChecker;
  seed?: number;
  resamples?: number;
  minQuoteTokens?: number;
}

function validateEntailmentChecker(checker: EntailmentChecker): string {
  if (!checker || typeof checker !== "object") {
    throw new Error("ALCE requires an EntailmentChecker object");
  }
  if (typeof checker.entails !== "function") {
    throw new Error("ALCE EntailmentChecker must implement entails(premise, hypothesis)");
  }
  return typeof checker.id === "string" && checker.id.trim().length > 0
    ? checker.id.trim()
    : "unnamed_entailment_checker";
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * Evaluate one ALCE dataset split (ASQA, QAMPARI or ELI5).
 */
export async function evaluateAlceDataset(
  params: EvaluateAlceDatasetParams,
): Promise<AlceDatasetEvaluation> {
  const spec = getAlceDatasetSpec(params.dataset);
  const checkerId = validateEntailmentChecker(params.entailmentChecker);
  if (!Array.isArray(params.examples) || params.examples.length === 0) {
    throw new Error(`ALCE ${spec.id}: evaluation requires at least one example`);
  }
  const seenIds = new Set<string>();
  for (const example of params.examples) {
    if (seenIds.has(example.id)) {
      throw new Error(`ALCE ${spec.id}: duplicate example id ${JSON.stringify(example.id)}`);
    }
    seenIds.add(example.id);
  }
  const seed = params.seed ?? DEFAULT_SEED;
  const resamples = params.resamples ?? DEFAULT_RESAMPLES;
  const started = nowMs();
  const exampleScores: AlceExampleScore[] = [];
  const totals: AlceEvaluationTotals = {
    sentences: 0,
    citedSentences: 0,
    zeroCitationSentences: 0,
    citations: 0,
    unresolvedCitations: 0,
    entailedSentences: 0,
    contributingCitations: 0,
    verbatimQuoteHits: 0,
    verbatimQuotePairs: 0,
  };

  for (const example of params.examples) {
    const score = await scoreAlceExample({
      dataset: spec.id,
      example,
      entailmentChecker: params.entailmentChecker,
      minQuoteTokens: params.minQuoteTokens,
    });
    exampleScores.push(score);
    totals.sentences += score.sentenceCount;
    totals.citedSentences += score.citedSentenceCount;
    totals.zeroCitationSentences += score.zeroCitationSentenceCount;
    totals.citations += score.citationCount;
    totals.unresolvedCitations += score.unresolvedCitationCount;
    totals.entailedSentences += score.entailedSentenceCount;
    totals.contributingCitations += score.contributingCitationCount;
    totals.verbatimQuoteHits += score.verbatimQuoteHits;
    totals.verbatimQuotePairs += score.verbatimQuotePairs;
  }

  const citationRecall = summarize(
    exampleScores.map((score) => score.citationRecall),
    seed,
    resamples,
  );
  const citationPrecision = summarize(
    exampleScores.map((score) => score.citationPrecision),
    seed,
    resamples,
  );
  const verbatimQuoteCoverage = summarize(
    exampleScores.map((score) => score.verbatimQuoteCoverage),
    seed,
    resamples,
  );
  const correctnessValues = exampleScores
    .map((score) => score.correctness?.primary)
    .filter((value): value is number => typeof value === "number");
  const correctness =
    correctnessValues.length > 0
      ? summarize(correctnessValues, seed, resamples)
      : undefined;
  const precisionValues = exampleScores
    .map((score) => score.correctness?.precision)
    .filter((value): value is number => typeof value === "number");
  const recallValues = exampleScores
    .map((score) => score.correctness?.recall)
    .filter((value): value is number => typeof value === "number");
  const elapsedMs = Number((nowMs() - started).toFixed(3));

  const evaluation: AlceDatasetEvaluation = {
    dataset: spec.id,
    spec,
    n: exampleScores.length,
    citationRecall,
    citationPrecision,
    verbatimQuoteCoverage,
    correctnessMetric: spec.correctnessMetric,
    totals,
    examples: exampleScores,
    entailmentCheckerId: checkerId,
    seed,
    resamples,
    elapsedMs,
  };
  if (correctness !== undefined) evaluation.correctness = correctness;
  if (precisionValues.length > 0) {
    evaluation.correctnessPrecision = summarize(precisionValues, seed, resamples);
  }
  if (recallValues.length > 0) {
    evaluation.correctnessRecall = summarize(recallValues, seed, resamples);
  }
  return evaluation;
}

export interface AlceDatasetInput {
  dataset: AlceDatasetId;
  examples: readonly AlceExample[];
}

export interface EvaluateAlceParams {
  datasets: readonly AlceDatasetInput[];
  entailmentChecker: EntailmentChecker;
  seed?: number;
  resamples?: number;
  minQuoteTokens?: number;
}

export interface AlceEvaluation {
  datasets: AlceDatasetEvaluation[];
  datasetOrder: AlceDatasetId[];
  entailmentCheckerId: string;
  caveats: readonly string[];
  totalExamples: number;
  totalCitations: number;
  totalSentences: number;
  macroCitationRecall: number;
  macroCitationPrecision: number;
  macroVerbatimQuoteCoverage: number;
  seed: number;
  resamples: number;
  elapsedMs: number;
}

/**
 * Evaluate one or more ALCE dev datasets. Report per-dataset metrics and an
 * equal-weight macro average across the evaluated datasets (never a query-
 * pooled blend).
 */
export async function evaluateAlce(
  params: EvaluateAlceParams,
): Promise<AlceEvaluation> {
  const checkerId = validateEntailmentChecker(params.entailmentChecker);
  if (!Array.isArray(params.datasets) || params.datasets.length === 0) {
    throw new Error("ALCE evaluation requires at least one dataset");
  }
  const seenDatasets = new Set<AlceDatasetId>();
  for (const entry of params.datasets) {
    if (seenDatasets.has(entry.dataset)) {
      throw new Error(`ALCE evaluation has duplicate dataset ${entry.dataset}`);
    }
    seenDatasets.add(entry.dataset);
  }
  const seed = params.seed ?? DEFAULT_SEED;
  const resamples = params.resamples ?? DEFAULT_RESAMPLES;
  const started = nowMs();
  const evaluations: AlceDatasetEvaluation[] = [];
  for (const entry of params.datasets) {
    evaluations.push(
      await evaluateAlceDataset({
        dataset: entry.dataset,
        examples: entry.examples,
        entailmentChecker: params.entailmentChecker,
        seed,
        resamples,
        minQuoteTokens: params.minQuoteTokens,
      }),
    );
  }
  const datasetOrder = evaluations.map((evaluation) => evaluation.dataset);
  let totalExamples = 0;
  let totalCitations = 0;
  let totalSentences = 0;
  let recallSum = 0;
  let precisionSum = 0;
  let quoteSum = 0;
  for (const evaluation of evaluations) {
    totalExamples += evaluation.n;
    totalCitations += evaluation.totals.citations;
    totalSentences += evaluation.totals.sentences;
    recallSum += evaluation.citationRecall.mean;
    precisionSum += evaluation.citationPrecision.mean;
    quoteSum += evaluation.verbatimQuoteCoverage.mean;
  }
  const count = evaluations.length;
  const elapsedMs = Number((nowMs() - started).toFixed(3));
  return {
    datasets: evaluations,
    datasetOrder,
    entailmentCheckerId: checkerId,
    caveats: ALCE_CAVEATS,
    totalExamples,
    totalCitations,
    totalSentences,
    macroCitationRecall: count > 0 ? round6(recallSum / count) : 0,
    macroCitationPrecision: count > 0 ? round6(precisionSum / count) : 0,
    macroVerbatimQuoteCoverage: count > 0 ? round6(quoteSum / count) : 0,
    seed,
    resamples,
    elapsedMs,
  };
}

/* --------------------------------------------------------------- manifest */

export function defaultAlceEnvironment(): RunEnvironmentReceipt {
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

export interface AlceRunMetadata {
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

export interface BuildAlceManifestOptions {
  evaluation: AlceEvaluation;
  metadata: AlceRunMetadata;
}

function modelReceipt(model: string, revision?: string): ModelRoleReceipt {
  const receipt: ModelRoleReceipt = { model };
  if (revision !== undefined && revision.trim().length > 0) {
    receipt.revision = revision.trim();
  }
  return receipt;
}

function alceContentDigest(evaluation: AlceDatasetEvaluation): string {
  return computeContentDigest({
    dataset: evaluation.dataset,
    split: ALCE_SPLIT,
    passages: evaluation.examples
      .map((example) => ({
        id: example.exampleId,
        sentenceCount: example.sentenceCount,
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
}

function alceSplitDigest(entry: {
  dataset: AlceDatasetId;
  examples: readonly AlceExample[];
}): string {
  return computeContentDigest({
    dataset: entry.dataset,
    split: ALCE_SPLIT,
    examples: entry.examples
      .map((example) => ({
        id: example.id,
        responseSha256: sha256Hex(example.response),
        passages: example.passages.map((passage) => ({
          id: passage.id ?? null,
          sha256: sha256Hex(passage.text),
        })),
        goldAnswers: example.goldAnswers ?? null,
        goldEntities: example.goldEntities ?? null,
        predictedAnswers: example.predictedAnswers ?? null,
        goldSubclaims: example.goldSubclaims ?? null,
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
}

function buildAlceDatasetReceipts(
  evaluation: AlceEvaluation,
  inputs: ReadonlyMap<AlceDatasetId, readonly AlceExample[]>,
): DatasetReceipt[] {
  const receipts: DatasetReceipt[] = [];
  for (const datasetEval of evaluation.datasets) {
    const examples = inputs.get(datasetEval.dataset) ?? [];
    const spec = datasetEval.spec;
    let nDocuments = 0;
    for (const example of examples) nDocuments += example.passages.length;
    const contentSha256 =
      examples.length > 0
        ? computeContentDigest({
            dataset: spec.id,
            split: ALCE_SPLIT,
            passages: examples
              .map((example) => ({
                id: example.id,
                passages: example.passages.map((passage) => ({
                  id: passage.id ?? null,
                  sha256: sha256Hex(passage.text),
                })),
              }))
              .sort((left, right) =>
                left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
              ),
          })
        : alceContentDigest(datasetEval);
    receipts.push({
      id: `alce_${spec.id}`,
      origin: "external",
      upstreamRef: `${ALCE_UPSTREAM} (${spec.id} dev)`,
      license: spec.license,
      accessStatus: "public_alce_dev",
      contentSha256,
      splitHash: alceSplitDigest({ dataset: spec.id, examples }),
      splitRule:
        `ALCE ${ALCE_SPLIT} split: ${spec.devExamples} dev examples per dataset, no training set; ` +
        `retrieval=${spec.retrievalArm}; inline [i] citations map 1-based to pre-retrieved passages; ` +
        `entailmentChecker=${evaluation.entailmentCheckerId}`,
      nDocuments,
      nQueries: datasetEval.n,
    });
  }
  return receipts;
}

function buildAlceSuites(evaluation: AlceEvaluation): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  for (const datasetEval of evaluation.datasets) {
    const id = datasetEval.dataset;
    suites.push({
      id: `alce_${id}_citation_recall`,
      origin: "external",
      n: datasetEval.citationRecall.n,
      primaryMetric: "citation recall (ALCE entailment-based)",
      score: datasetEval.citationRecall.mean,
      ci95: datasetEval.citationRecall.ci95,
      lowSampleWarning:
        datasetEval.citationRecall.n < LOW_SAMPLE_N_THRESHOLD ||
        datasetEval.citationRecall.lowSampleWarning,
      status: "complete",
    });
    suites.push({
      id: `alce_${id}_citation_precision`,
      origin: "external",
      n: datasetEval.citationPrecision.n,
      primaryMetric: "citation precision (ALCE entailment-based)",
      score: datasetEval.citationPrecision.mean,
      ci95: datasetEval.citationPrecision.ci95,
      lowSampleWarning:
        datasetEval.citationPrecision.n < LOW_SAMPLE_N_THRESHOLD ||
        datasetEval.citationPrecision.lowSampleWarning,
      status: "complete",
    });
    if (datasetEval.correctness !== undefined) {
      if (
        id === "qampari" &&
        datasetEval.correctnessPrecision !== undefined &&
        datasetEval.correctnessRecall !== undefined
      ) {
        suites.push({
          id: `alce_${id}_correctness_recall`,
          origin: "external",
          n: datasetEval.correctnessRecall.n,
          primaryMetric: "QAMPARI recall (recall-5 cap)",
          score: datasetEval.correctnessRecall.mean,
          ci95: datasetEval.correctnessRecall.ci95,
          lowSampleWarning:
            datasetEval.correctnessRecall.n < LOW_SAMPLE_N_THRESHOLD ||
            datasetEval.correctnessRecall.lowSampleWarning,
          status: "complete",
        });
        suites.push({
          id: `alce_${id}_correctness_precision`,
          origin: "external",
          n: datasetEval.correctnessPrecision.n,
          primaryMetric: "QAMPARI precision",
          score: datasetEval.correctnessPrecision.mean,
          ci95: datasetEval.correctnessPrecision.ci95,
          lowSampleWarning:
            datasetEval.correctnessPrecision.n < LOW_SAMPLE_N_THRESHOLD ||
            datasetEval.correctnessPrecision.lowSampleWarning,
          status: "complete",
        });
      } else {
        suites.push({
          id: `alce_${id}_correctness`,
          origin: "external",
          n: datasetEval.correctness.n,
          primaryMetric: datasetEval.correctnessMetric,
          score: datasetEval.correctness.mean,
          ci95: datasetEval.correctness.ci95,
          lowSampleWarning:
            datasetEval.correctness.n < LOW_SAMPLE_N_THRESHOLD ||
            datasetEval.correctness.lowSampleWarning,
          status: "complete",
        });
      }
    }
    suites.push({
      id: `alce_${id}_verbatim_quote_coverage`,
      origin: "cortex_authored",
      n: datasetEval.verbatimQuoteCoverage.n,
      primaryMetric:
        "verbatim quote coverage (Cortex additive diagnostic; not an official ALCE metric)",
      score: datasetEval.verbatimQuoteCoverage.mean,
      ci95: datasetEval.verbatimQuoteCoverage.ci95,
      lowSampleWarning:
        datasetEval.verbatimQuoteCoverage.n < LOW_SAMPLE_N_THRESHOLD ||
        datasetEval.verbatimQuoteCoverage.lowSampleWarning,
      status: "complete",
    });
  }
  return suites;
}

/**
 * Emit a `cortex/benchmark-manifest@1` for an ALCE evaluation and verify it
 * offline before returning. Throws if verification reports any error.
 *
 * `datasetInputs` supplies the raw examples so split/content digests are bound
 * to the exact evaluated data; when omitted the digest is derived from the
 * evaluated score records.
 */
export function buildAlceManifest(
  options: BuildAlceManifestOptions & {
    datasetInputs?: readonly AlceDatasetInput[];
  },
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  if (evaluation.datasets.length === 0) {
    throw new Error("ALCE manifest requires at least one evaluated dataset");
  }
  const inputs = new Map<AlceDatasetId, readonly AlceExample[]>();
  if (options.datasetInputs) {
    for (const input of options.datasetInputs) {
      inputs.set(input.dataset, input.examples);
    }
  } else {
    for (const datasetEval of evaluation.datasets) {
      inputs.set(datasetEval.dataset, []);
    }
  }
  const datasets = buildAlceDatasetReceipts(evaluation, inputs);
  const defaultModels: BenchmarkModelsInput = {
    embedder: modelReceipt("not_used"),
    embedderDim: 0,
    reranker: modelReceipt("not_used"),
    ingestModel: modelReceipt("not_used"),
    decomposerModel: modelReceipt("not_used"),
    readerModel: modelReceipt("not_used"),
    judgeModel: modelReceipt(evaluation.entailmentCheckerId),
  };
  const models: BenchmarkModelsInput = {
    ...defaultModels,
    ...(metadata.models ?? {}),
  };
  const accountOverrides = metadata.accounting ?? {};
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
    ...accountOverrides,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    dataset: ALCE_UPSTREAM,
    datasets: evaluation.datasetOrder.join(","),
    split: ALCE_SPLIT,
    devExamplesPerDataset: ALCE_DEV_EXAMPLES_PER_DATASET,
    noTrainingSet: true,
    entailmentChecker: evaluation.entailmentCheckerId,
    citationPrecisionEntailmentBased: true,
    verbatimQuoteCoverageSeparate: true,
    macroCitationRecall: evaluation.macroCitationRecall,
    macroCitationPrecision: evaluation.macroCitationPrecision,
    macroVerbatimQuoteCoverage: evaluation.macroVerbatimQuoteCoverage,
    caveats: ALCE_CAVEATS.join(" | "),
    ...(metadata.flags ?? {}),
  };
  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets,
    models,
    flags,
    environment: metadata.environment ?? defaultAlceEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.seed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting,
    suites: buildAlceSuites(evaluation),
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `ALCE manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}
