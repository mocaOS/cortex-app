/**
 * TimeQA external benchmark adapter (`evals/external-bench`).
 *
 * Upstream: https://github.com/wenhuchen/Time-Sensitive-QA, BSD-3-Clause.
 *
 * Official protocol:
 *   - Splits: `easy`, `hard`, and `human_paraphrased` (template easy/hard
 *     test splits + the human-paraphrased test split).
 *   - Gold targets are a list of strings. Unanswerable (`NULL`) rows have an
 *     empty-string target (`targets: [""]`), and the official EM / token F1
 *     awards credit for predicting NULL only on those rows.
 *   - Easy, hard and human-paraphrased are reported STRICTLY SEPARATELY, and
 *     within every split answerable rows and NULL/unanswerable rows are
 *     reported in separate cells — never blended into a pooled headline.
 *   - Time-evolving facts are stored in CortexEngine as versioned beliefs with
 *     explicit `validAt` / `invalidAt` intervals; point-in-time retrieval uses
 *     Cortex's `recall({ asOfValid })` authority and an explicit interval guard
 *     so superseded/expired versions never leak into a different time slice.
 *   - EM/F1 follow the official `utils.py` normalization (lowercase, ASCII
 *     punctuation removal, article removal, whitespace fix; token-count F1).
 *   - A frozen-reader RAG score is NOT directly comparable to fine-tuned
 *     TimeQA baselines trained on the official `train` split.
 *
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4 and
 * §1.1/§1.2. Zero new `CORTEX_*` environment variables; no network calls at
 * import or unit-test time.
 */

import * as os from "node:os";

import type { CortexEngine, PrincipalKeypair } from "@mocaos/cortex-core";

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

export const TIMEQA_UPSTREAM = "https://github.com/wenhuchen/Time-Sensitive-QA";
export const TIMEQA_LICENSE = "BSD-3-Clause";
export const TIMEQA_DATASET_ID = "timeqa_full";

export const TIMEQA_SPLITS = ["easy", "hard", "human_paraphrased"] as const;
export type TimeQASplit = (typeof TIMEQA_SPLITS)[number];

export const TIMEQA_OFFICIAL_TEST_COUNTS: Record<TimeQASplit, number> = {
  easy: 2997,
  hard: 3078,
  human_paraphrased: 989,
};

export const TIMEQA_COMPARABILITY_NOTE =
  "Frozen-reader RAG EM/F1 is NOT directly comparable to fine-tuned TimeQA baselines trained on the official train split (e.g. BigBird/FiD); pin the reader model/revision and report easy, hard, human_paraphrased, answerable and NULL cells separately.";

/* ------------------------------------------------------------------ raw input */

export interface TimeQAFactInput {
  id?: string;
  claimKey: string;
  content: string;
  /** Valid-time start: ISO date/timestamp or epoch milliseconds. */
  validAt?: string | number;
  /** Valid-time end (exclusive): ISO date/timestamp or epoch milliseconds. */
  invalidAt?: string | number;
  sourceUri?: string;
}

export interface TimeQAFact {
  id: string;
  claimKey: string;
  content: string;
  validAt?: number;
  invalidAt?: number;
  sourceUri?: string;
}

export interface TimeQARawRow {
  idx: string;
  question: string;
  context?: string;
  targets?: readonly string[];
  paragraphs?: ReadonlyArray<{ title?: string; text?: string } | string>;
  asOf?: string | number;
  facts?: readonly TimeQAFactInput[];
  /** Optional explicit split label; must agree with the caller's split. */
  split?: TimeQASplit;
}

/**
 * Shape of the upstream `annotated_*` files: time-span keyed facts for one
 * Wikidata property, each with answer spans inside a passage.
 */
export interface TimeQAAnnotatedRow {
  index: string;
  type?: string;
  link?: string;
  questions: ReadonlyArray<
    readonly [
      readonly [string, string],
      ReadonlyArray<{ para?: number; from?: number; end?: number; answer: string }>,
    ]
  >;
  paras?: readonly string[];
  succ?: boolean;
}

export interface TimeQAQuestion {
  id: string;
  question: string;
  split: TimeQASplit;
  targets: string[];
  answerable: boolean;
  answerability: "answerable" | "NULL";
  asOf?: number;
  context?: string;
  paragraphs?: string[];
  facts: TimeQAFact[];
}

/* --------------------------------------------------------------- normalization */

export function toTimeQAepochMs(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`TimeQA timestamp must be finite, got ${value}`);
    }
    return Math.trunc(value);
  }
  const trimmed = value.trim();
  if (/^-?\d+$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) {
      throw new Error(`TimeQA timestamp is not finite: ${JSON.stringify(value)}`);
    }
    // Four-digit years (e.g. "1985") are parsed as Jan 1 UTC rather than 1.985s.
    if (/^\d{4}$/u.test(trimmed)) return Date.UTC(numeric, 0, 1);
    return numeric;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`TimeQA timestamp could not be parsed: ${JSON.stringify(value)}`);
  }
  return parsed;
}

export function normalizeTimeQAFact(
  fact: TimeQAFactInput,
  index: number,
): TimeQAFact {
  const id =
    typeof fact.id === "string" && fact.id.trim().length > 0
      ? fact.id.trim()
      : `timeqa:fact:${index}`;
  const claimKey = String(fact.claimKey ?? "").trim();
  if (claimKey.length === 0) {
    throw new Error(`TimeQA fact ${id} requires a non-empty claimKey`);
  }
  const content = String(fact.content ?? "");
  if (content.trim().length === 0) {
    throw new Error(`TimeQA fact ${id} requires non-empty content`);
  }
  const validAt =
    fact.validAt !== undefined ? toTimeQAepochMs(fact.validAt) : undefined;
  const invalidAt =
    fact.invalidAt !== undefined ? toTimeQAepochMs(fact.invalidAt) : undefined;
  if (
    validAt !== undefined &&
    invalidAt !== undefined &&
    invalidAt <= validAt
  ) {
    throw new Error(
      `TimeQA fact ${id} has invalidAt (${invalidAt}) <= validAt (${validAt}); intervals are [validAt, invalidAt)`,
    );
  }
  const normalized: TimeQAFact = { id, claimKey, content };
  if (validAt !== undefined) normalized.validAt = validAt;
  if (invalidAt !== undefined) normalized.invalidAt = invalidAt;
  if (typeof fact.sourceUri === "string" && fact.sourceUri.trim().length > 0) {
    normalized.sourceUri = fact.sourceUri.trim();
  }
  return normalized;
}

export function isNullTimeQATarget(target: string): boolean {
  const normalized = String(target ?? "").trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === "null" ||
    normalized === "nothing_known"
  );
}

export function normalizeTimeQATargets(targets: readonly string[]): {
  targets: string[];
  answerable: boolean;
} {
  const list =
    targets.length === 0
      ? [""]
      : targets.map((target) => (typeof target === "string" ? target : String(target ?? "")));
  const answerable = list.some((target) => !isNullTimeQATarget(target));
  return { targets: list, answerable };
}

function isTimeQASplit(value: string): value is TimeQASplit {
  return (TIMEQA_SPLITS as readonly string[]).includes(value);
}

function isNormalizedTimeQAQuestion(value: unknown): value is TimeQAQuestion {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.question === "string" &&
    typeof record.split === "string" &&
    Array.isArray(record.targets) &&
    Array.isArray(record.facts) &&
    (record.answerability === "answerable" || record.answerability === "NULL")
  );
}

export function normalizeTimeQAQuestion(
  row: TimeQARawRow | TimeQAQuestion,
  split: TimeQASplit,
  index: number,
): TimeQAQuestion {
  if (isNormalizedTimeQAQuestion(row)) {
    if (!isTimeQASplit(row.split)) {
      throw new Error(`TimeQA question ${row.id} has unknown split ${JSON.stringify(row.split)}`);
    }
    return {
      ...row,
      targets: [...row.targets],
      facts: row.facts.map((fact, factIndex) =>
        normalizeTimeQAFact(fact, factIndex),
      ),
      ...(row.paragraphs !== undefined ? { paragraphs: [...row.paragraphs] } : {}),
    };
  }
  const raw = row as TimeQARawRow;
  if (!isTimeQASplit(split)) {
    throw new Error(
      `TimeQA split must be one of ${TIMEQA_SPLITS.join(", ")}, got ${JSON.stringify(split)}`,
    );
  }
  if (raw.split !== undefined && raw.split !== split) {
    throw new Error(
      `TimeQA row #${index} declares split ${JSON.stringify(raw.split)} but was parsed as ${JSON.stringify(split)}`,
    );
  }
  const { targets, answerable } = normalizeTimeQATargets(raw.targets ?? []);
  const id =
    typeof raw.idx === "string" && raw.idx.trim().length > 0
      ? raw.idx.trim()
      : `timeqa:q${index}`;
  const paragraphs =
    raw.paragraphs !== undefined
      ? raw.paragraphs.map((entry) =>
          typeof entry === "string"
            ? entry
            : [entry.title, entry.text].filter((part) => part !== undefined).join(" "),
        )
      : undefined;
  const facts = Array.isArray(raw.facts)
    ? raw.facts.map((fact, factIndex) => normalizeTimeQAFact(fact, factIndex))
    : [];
  const question: TimeQAQuestion = {
    id,
    question: String(raw.question ?? ""),
    split,
    targets,
    answerable,
    answerability: answerable ? "answerable" : "NULL",
    facts,
  };
  if (raw.asOf !== undefined) question.asOf = toTimeQAepochMs(raw.asOf);
  if (typeof raw.context === "string") question.context = raw.context;
  if (paragraphs !== undefined) question.paragraphs = paragraphs;
  return question;
}

export function parseTimeQARows(
  rows: readonly TimeQARawRow[],
  split: TimeQASplit,
): TimeQAQuestion[] {
  return rows.map((row, index) => normalizeTimeQAQuestion(row, split, index));
}

/**
 * Convert one upstream `annotated_*` row (time-evolving Wikidata facts) into
 * explicit [validAt, invalidAt) TimeQA facts suitable for CortexEngine.
 */
export function factsFromTimeQAAnnotatedRow(
  row: TimeQAAnnotatedRow,
): TimeQAFactInput[] {
  const facts: TimeQAFactInput[] = [];
  const label = row.link ?? row.index;
  row.questions.forEach((entry, periodIndex) => {
    const span = entry[0];
    const answers = entry[1];
    const start = toTimeQAepochMs(String(span[0]));
    const end = toTimeQAepochMs(String(span[1]));
    answers.forEach((answerSpan, answerIndex) => {
      const answer = String(answerSpan.answer ?? "").trim();
      if (answer.length === 0) return;
      facts.push({
        id: `${row.index}:${periodIndex}:${answerIndex}`,
        claimKey: `${row.index}${row.type !== undefined ? `#${row.type}` : ""}`,
        content: `${label}${row.type !== undefined ? ` ${row.type}` : ""}: ${answer} (${span[0]} to ${span[1]})`,
        validAt: start,
        invalidAt: end > start ? end : start + 1,
        sourceUri: `timeqa:annotated:${row.index}`,
      });
    });
  });
  return facts;
}

/* ------------------------------------------------------------------ scoring */

const PYTHON_PUNCTUATION = new Set<number>(
  [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"].map((char) => char.charCodeAt(0)),
);

/** Official TimeQA `utils.normalize_answer`. */
export function normalizeTimeQAAnswer(value: string): string {
  const lowered = String(value ?? "").toLowerCase();
  let depunctuated = "";
  for (const char of lowered) {
    if (!PYTHON_PUNCTUATION.has(char.charCodeAt(0))) depunctuated += char;
  }
  return depunctuated
    .replace(/\b(a|an|the)\b/gu, " ")
    .split(/\s+/u)
    .filter((token) => token.length > 0)
    .join(" ");
}

function timeQATokens(value: string): string[] {
  const normalized = normalizeTimeQAAnswer(value);
  return normalized.length === 0 ? [] : normalized.split(" ");
}

export function timeQAExactMatch(gold: string, prediction: string): number {
  return normalizeTimeQAAnswer(gold) === normalizeTimeQAAnswer(prediction) ? 1 : 0;
}

export function timeQAF1(gold: string, prediction: string): number {
  const goldTokens = timeQATokens(gold);
  const predTokens = timeQATokens(prediction);
  if (goldTokens.length === 0 || predTokens.length === 0) {
    return goldTokens.length === predTokens.length ? 1 : 0;
  }
  const goldCounts = new Map<string, number>();
  for (const token of goldTokens) {
    goldCounts.set(token, (goldCounts.get(token) ?? 0) + 1);
  }
  let common = 0;
  for (const token of predTokens) {
    const remaining = goldCounts.get(token) ?? 0;
    if (remaining > 0) {
      common += 1;
      goldCounts.set(token, remaining - 1);
    }
  }
  if (common === 0) return 0;
  const precision = common / predTokens.length;
  const recall = common / goldTokens.length;
  return (2 * precision * recall) / (precision + recall);
}

const NULL_PREDICTION_MARKERS = new Set([
  "",
  "null",
  "none",
  "nothing_known",
  "insufficient information",
  "unanswerable",
]);

export function isTimeQANullPrediction(
  prediction: string | null | undefined,
): boolean {
  if (prediction === null || prediction === undefined) return true;
  const normalized = prediction.trim().toLowerCase().replace(/[.!?]+$/u, "").trim();
  return NULL_PREDICTION_MARKERS.has(normalized);
}

export interface TimeQAScoreDetail {
  exactMatch: number;
  f1: number;
  goldNull: boolean;
  predictionNull: boolean;
  normalizedPrediction: string;
  normalizedTargets: string[];
}

/**
 * Official TimeQA EM / token F1 with explicit NULL handling: a NULL gold target
 * scores 1 only against a NULL prediction; an answerable gold target scores 0
 * against a NULL prediction. Multi-target questions take the max over targets.
 */
export function scoreTimeQAAnswer(
  targets: readonly string[],
  prediction: string | null | undefined,
): TimeQAScoreDetail {
  const predictionNull = isTimeQANullPrediction(prediction);
  const canonicalPrediction = predictionNull ? "" : String(prediction ?? "");
  const targetList = targets.length === 0 ? [""] : [...targets];
  const goldNull = targetList.every((target) => isNullTimeQATarget(target));
  let exactMatch = 0;
  let f1 = 0;
  for (const target of targetList) {
    const canonicalGold = isNullTimeQATarget(target) ? "" : target;
    exactMatch = Math.max(exactMatch, timeQAExactMatch(canonicalGold, canonicalPrediction));
    f1 = Math.max(f1, timeQAF1(canonicalGold, canonicalPrediction));
  }
  return {
    exactMatch,
    f1: Math.round(f1 * 1e6) / 1e6,
    goldNull,
    predictionNull,
    normalizedPrediction: normalizeTimeQAAnswer(canonicalPrediction),
    normalizedTargets: targetList.map((target) =>
      normalizeTimeQAAnswer(isNullTimeQATarget(target) ? "" : target),
    ),
  };
}

/* ----------------------------------------------------------- CortexEngine IO */

export interface StoredTimeQAFact {
  id: string;
  claimKey: string;
  storedClaimKey: string;
  evidenceId: string;
  beliefId: string;
  content: string;
  validAt?: number;
  invalidAt?: number;
  sourceUri?: string;
}

export interface IngestTimeQAFactsResult {
  facts: StoredTimeQAFact[];
  byClaimKey: Record<string, StoredTimeQAFact[]>;
}

/**
 * Store versioned time-bounded facts in CortexEngine with explicit
 * `validAt` / `invalidAt` intervals. Every version is a separate belief whose
 * stored claim key is version-qualified (`<claimKey>#<factId>`) so overlapping
 * versions preserve their exact intervals instead of being marked contested.
 */
export async function ingestTimeQAFacts(
  engine: CortexEngine,
  scopeId: string,
  facts: readonly TimeQAFactInput[],
  signer: PrincipalKeypair,
): Promise<IngestTimeQAFactsResult> {
  const stored: StoredTimeQAFact[] = [];
  const byClaimKey: Record<string, StoredTimeQAFact[]> = {};
  for (let index = 0; index < facts.length; index += 1) {
    const fact = normalizeTimeQAFact(facts[index] as TimeQAFactInput, index);
    const sourceUri =
      fact.sourceUri ?? `timeqa:fact:${fact.id}`;
    const storedClaimKey = `${fact.claimKey}#${fact.id}`;
    const evidenceInput: Parameters<CortexEngine["recordEvidence"]>[0] = {
      scopeId,
      content: fact.content,
      sourceUri,
      metadata: {
        benchmark: "timeqa",
        factId: fact.id,
        versionedClaimKey: fact.claimKey,
        validAt: fact.validAt ?? null,
        invalidAt: fact.invalidAt ?? null,
      },
    };
    if (fact.validAt !== undefined) evidenceInput.validAt = fact.validAt;
    const evidence = await engine.recordEvidence(evidenceInput, signer);
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: storedClaimKey,
        content: fact.content,
        derivedFrom: [evidence.id],
        ...(fact.validAt !== undefined ? { validAt: fact.validAt } : {}),
        ...(fact.invalidAt !== undefined ? { invalidAt: fact.invalidAt } : {}),
        metadata: {
          benchmark: "timeqa",
          factId: fact.id,
          versionedClaimKey: fact.claimKey,
          validAt: fact.validAt ?? null,
          invalidAt: fact.invalidAt ?? null,
        },
      },
      signer,
    );
    const record: StoredTimeQAFact = {
      id: fact.id,
      claimKey: fact.claimKey,
      storedClaimKey,
      evidenceId: evidence.id,
      beliefId: belief.id,
      content: fact.content,
    };
    if (fact.validAt !== undefined) record.validAt = fact.validAt;
    if (fact.invalidAt !== undefined) record.invalidAt = fact.invalidAt;
    if (fact.sourceUri !== undefined) record.sourceUri = fact.sourceUri;
    stored.push(record);
    const group = byClaimKey[fact.claimKey];
    if (group) group.push(record);
    else byClaimKey[fact.claimKey] = [record];
  }
  return { facts: stored, byClaimKey };
}

export interface TimeQAStoredFactView {
  id: string;
  content: string;
  claimKey?: string;
  validAt?: number;
  invalidAt?: number;
  score?: number;
}

export interface TimeQARetrievalOutcome {
  status?: "ok" | "nothing_known";
  abstained?: boolean;
  facts: readonly TimeQAStoredFactView[];
}

export type TimeQARetriever = (
  question: TimeQAQuestion,
) => TimeQARetrievalOutcome | Promise<TimeQARetrievalOutcome>;

export interface TimeQACortexRetrieverOptions {
  k?: number;
  /** Default as-of valid time when the question has no explicit `asOf`. */
  asOfValid?: number;
  /** Include evidence items too (default false: interval-correct beliefs only). */
  includeEvidence?: boolean;
}

/**
 * CortexEngine-backed retriever for TimeQA. Uses `recall({ asOfValid })` so
 * the engine's temporal authority selects exactly the belief versions valid at
 * the asked instant; evidence rows (which have no `invalidAt` column) are
 * excluded by default to guarantee the [validAt, invalidAt) interval contract.
 */
export function createTimeQACortexRetriever(
  engine: CortexEngine,
  scopeId: string,
  options: TimeQACortexRetrieverOptions = {},
): TimeQARetriever {
  const k = options.k ?? 10;
  const includeEvidence = options.includeEvidence === true;
  return async (question) => {
    const asOfValid = question.asOf ?? options.asOfValid;
    const response = await engine.recall({
      scopeId,
      query: question.question,
      k,
      fullContent: true,
      ...(asOfValid !== undefined ? { asOfValid } : {}),
    });
    const facts: TimeQAStoredFactView[] = [];
    for (const item of response.items) {
      if (!includeEvidence && item.type !== "belief") continue;
      if (asOfValid !== undefined) {
        if (item.validAt !== undefined && item.validAt > asOfValid) continue;
        if (item.invalidAt !== undefined && item.invalidAt <= asOfValid) continue;
      }
      const view: TimeQAStoredFactView = {
        id: item.id,
        content: item.content,
        score: item.score,
      };
      if (item.claimKey !== undefined) view.claimKey = item.claimKey;
      if (item.validAt !== undefined) view.validAt = item.validAt;
      if (item.invalidAt !== undefined) view.invalidAt = item.invalidAt;
      facts.push(view);
    }
    return {
      status: response.status === "nothing_known" ? "nothing_known" : "ok",
      abstained: response.status === "nothing_known",
      facts,
    };
  };
}

export interface TimeQAReaderInput {
  question: TimeQAQuestion;
  questionText: string;
  facts: readonly TimeQAStoredFactView[];
  context: string;
  asOf?: number;
  retrievalAbstained: boolean;
}

export type TimeQAReader = (
  input: TimeQAReaderInput,
) => string | null | Promise<string | null>;

/* ----------------------------------------------------------------- execution */

export interface TimeQACellStats {
  split: TimeQASplit;
  answerability: "answerable" | "NULL";
  n: number;
  exactMatch: {
    passed: number;
    n: number;
    mean: number;
    ci95Wilson: [number, number];
    ci95Bootstrap: [number, number];
    lowSampleWarning: boolean;
  };
  f1: {
    n: number;
    mean: number;
    ci95: [number, number];
    lowSampleWarning: boolean;
  };
}

export interface TimeQASplitReport {
  split: TimeQASplit;
  nTotal: number;
  answerable?: TimeQACellStats;
  unanswerableNull?: TimeQACellStats;
}

export interface TimeQAPerQuestionResult {
  id: string;
  split: TimeQASplit;
  answerability: "answerable" | "NULL";
  targets: string[];
  prediction: string | null;
  predictionNull: boolean;
  exactMatch: number;
  f1: number;
  factCount: number;
  retrievalAbstained: boolean;
}

export interface TimeQAReport {
  benchmark: "timeqa";
  protocol: {
    upstream: string;
    license: string;
    datasetId: string;
    splits: TimeQASplit[];
    separation: string;
    frozenReaderRag: true;
  };
  counts: {
    total: number;
    bySplit: Record<TimeQASplit, number>;
    answerableTotal: number;
    nullTotal: number;
    isOfficialFullProtocol: boolean;
    officialTestCounts: Record<TimeQASplit, number>;
  };
  /** One entry per present split; easy/hard/human cells are never pooled. */
  splits: TimeQASplitReport[];
  perQuestion: TimeQAPerQuestionResult[];
  comparabilityNote: string;
  notes: string[];
  datasets: DatasetReceipt[];
  seeds: { bootstrapSeed: number; samplingSeed: number; resamples: number };
  timing: { wallMs: number; queryMs: number };
  lowSampleWarnings: string[];
}

export interface TimeQARunOptions {
  questions: readonly (TimeQARawRow | TimeQAQuestion)[];
  /** Required when any raw rows are passed. */
  split?: TimeQASplit;
  retrieve?: TimeQARetriever;
  reader: TimeQAReader;
  bootstrap?: BootstrapOptions;
  datasetId?: string;
  splitRule?: string;
  strictOfficialCounts?: boolean;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function buildContext(
  question: TimeQAQuestion,
  facts: readonly TimeQAStoredFactView[],
): string {
  const parts: string[] = [];
  if (typeof question.context === "string" && question.context.trim().length > 0) {
    parts.push(question.context);
  }
  if (question.paragraphs !== undefined && question.paragraphs.length > 0) {
    for (const paragraph of question.paragraphs) {
      if (paragraph.trim().length > 0) parts.push(paragraph);
    }
  }
  if (facts.length > 0) {
    parts.push(facts.map((fact) => fact.content).join("\n"));
  }
  return parts.join("\n");
}

function cellStats(
  rows: readonly TimeQAPerQuestionResult[],
  split: TimeQASplit,
  answerability: "answerable" | "NULL",
  seed: number,
  resamples: number,
): TimeQACellStats {
  const n = rows.length;
  const passed = rows.reduce((sum, row) => sum + row.exactMatch, 0);
  const emValues = rows.map((row) => row.exactMatch);
  const f1Values = rows.map((row) => row.f1);
  const emBootstrap = meanBootstrapCi95(emValues, { seed, resamples });
  const f1Bootstrap = meanBootstrapCi95(f1Values, { seed, resamples });
  return {
    split,
    answerability,
    n,
    exactMatch: {
      passed,
      n,
      mean: round6(passed / n),
      ci95Wilson: wilsonCi95(passed, n),
      ci95Bootstrap: emBootstrap.ci95,
      lowSampleWarning: n < 30,
    },
    f1: {
      n,
      mean: f1Bootstrap.mean,
      ci95: f1Bootstrap.ci95,
      lowSampleWarning: n < 30,
    },
  };
}

function countTimeQAQuestions(
  questions: readonly TimeQAQuestion[],
): Record<TimeQASplit, number> {
  const counts: Record<TimeQASplit, number> = {
    easy: 0,
    hard: 0,
    human_paraphrased: 0,
  };
  for (const question of questions) counts[question.split] += 1;
  return counts;
}

export function validateTimeQAOfficialCounts(
  questions: readonly TimeQAQuestion[],
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const counts = countTimeQAQuestions(questions);
  for (const split of TIMEQA_SPLITS) {
    if (counts[split] !== TIMEQA_OFFICIAL_TEST_COUNTS[split]) {
      errors.push(
        `expected ${TIMEQA_OFFICIAL_TEST_COUNTS[split]} ${split} test questions, got ${counts[split]}`,
      );
    }
  }
  return { ok: errors.length === 0, errors };
}

export async function runTimeQABenchmark(
  options: TimeQARunOptions,
): Promise<TimeQAReport> {
  const questions: TimeQAQuestion[] = options.questions.map((row, index) => {
    if (isNormalizedTimeQAQuestion(row)) {
      const rowSplit = (row as TimeQAQuestion).split;
      return normalizeTimeQAQuestion(row, rowSplit, index);
    }
    if (options.split === undefined) {
      throw new Error(
        `TimeQA run requires options.split for raw rows (row #${index})`,
      );
    }
    return normalizeTimeQAQuestion(row, options.split, index);
  });
  if (options.strictOfficialCounts === true) {
    const validation = validateTimeQAOfficialCounts(questions);
    if (!validation.ok) {
      throw new Error(
        `TimeQA official count validation failed: ${validation.errors.join("; ")}`,
      );
    }
  }
  const seed = options.bootstrap?.seed ?? DEFAULT_SEED;
  const resamples = options.bootstrap?.resamples ?? DEFAULT_RESAMPLES;
  const startedAt = performance.now();
  let queryMs = 0;
  const perQuestion: TimeQAPerQuestionResult[] = [];
  for (const question of questions) {
    const queryStarted = performance.now();
    let facts: readonly TimeQAStoredFactView[] = [];
    let retrievalAbstained = false;
    if (options.retrieve !== undefined) {
      const outcome = await options.retrieve(question);
      facts = outcome.facts;
      retrievalAbstained =
        outcome.abstained === true || outcome.status === "nothing_known";
    }
    const context = buildContext(question, facts);
    const rawPrediction = await options.reader({
      question,
      questionText: question.question,
      facts,
      context,
      ...(question.asOf !== undefined ? { asOf: question.asOf } : {}),
      retrievalAbstained,
    });
    const prediction =
      rawPrediction === undefined ? null : rawPrediction;
    const score = scoreTimeQAAnswer(question.targets, prediction);
    perQuestion.push({
      id: question.id,
      split: question.split,
      answerability: question.answerability,
      targets: [...question.targets],
      prediction,
      predictionNull: score.predictionNull,
      exactMatch: score.exactMatch,
      f1: score.f1,
      factCount: facts.length,
      retrievalAbstained,
    });
    queryMs += performance.now() - queryStarted;
  }

  const presentSplits = TIMEQA_SPLITS.filter((split) =>
    perQuestion.some((row) => row.split === split),
  );
  const splitReports: TimeQASplitReport[] = [];
  for (const split of presentSplits) {
    const splitRows = perQuestion.filter((row) => row.split === split);
    const report: TimeQASplitReport = {
      split,
      nTotal: splitRows.length,
    };
    const answerableRows = splitRows.filter(
      (row) => row.answerability === "answerable",
    );
    const nullRows = splitRows.filter((row) => row.answerability === "NULL");
    if (answerableRows.length > 0) {
      report.answerable = cellStats(
        answerableRows,
        split,
        "answerable",
        seed,
        resamples,
      );
    }
    if (nullRows.length > 0) {
      report.unanswerableNull = cellStats(
        nullRows,
        split,
        "NULL",
        seed,
        resamples,
      );
    }
    splitReports.push(report);
  }

  const countsBySplit = countTimeQAQuestions(questions);
  const answerableTotal = questions.filter((question) => question.answerable).length;
  const nullTotal = questions.length - answerableTotal;
  const isOfficialFullProtocol = TIMEQA_SPLITS.every(
    (split) => countsBySplit[split] === TIMEQA_OFFICIAL_TEST_COUNTS[split],
  );

  const documentKeys = new Set<string>();
  for (const question of questions) {
    if (typeof question.context === "string" && question.context.trim().length > 0) {
      documentKeys.add(`ctx:${question.context.trim()}`);
    }
    if (question.paragraphs !== undefined) {
      for (const paragraph of question.paragraphs) {
        if (paragraph.trim().length > 0) documentKeys.add(`para:${paragraph.trim()}`);
      }
    }
    for (const fact of question.facts) {
      documentKeys.add(`fact:${fact.id}`);
    }
  }
  const splitRule =
    options.splitRule ??
    `official TimeQA splits (${presentSplits.join("+")}); easy/hard/human_paraphrased reported separately; answerable vs NULL reported separately; intervals stored as [validAt, invalidAt) versioned beliefs`;
  const datasetId = options.datasetId ?? TIMEQA_DATASET_ID;
  const contentSha256 = computeContentDigest({
    questions: questions.map((question) => ({
      id: question.id,
      question: question.question,
      split: question.split,
      targets: question.targets,
      answerable: question.answerable,
      asOf: question.asOf ?? null,
      context: question.context ?? null,
      facts: question.facts.map((fact) => ({
        id: fact.id,
        claimKey: fact.claimKey,
        content: fact.content,
        validAt: fact.validAt ?? null,
        invalidAt: fact.invalidAt ?? null,
      })),
    })),
  });
  const splitHash = computeContentDigest({
    splitRule,
    ids: questions.map(
      (question) => `${question.id}:${question.split}:${question.answerability}`,
    ),
  });
  const datasetReceipt: DatasetReceipt = {
    id: datasetId,
    origin: "external",
    upstreamRef: TIMEQA_UPSTREAM,
    license: TIMEQA_LICENSE,
    accessStatus: "public",
    contentSha256,
    splitHash,
    splitRule,
    nDocuments: documentKeys.size,
    nQueries: questions.length,
  };

  const lowSampleWarnings: string[] = [];
  for (const splitReport of splitReports) {
    if (splitReport.answerable?.exactMatch.lowSampleWarning === true) {
      lowSampleWarnings.push(
        `${splitReport.split} answerable n=${splitReport.answerable.n} < 30`,
      );
    }
    if (splitReport.unanswerableNull?.exactMatch.lowSampleWarning === true) {
      lowSampleWarnings.push(
        `${splitReport.split} NULL n=${splitReport.unanswerableNull.n} < 30`,
      );
    }
  }

  const notes = [
    "Easy, hard and human_paraphrased splits are reported strictly separately; answerable rows and NULL/unanswerable rows are reported in separate cells and never blended into a pooled headline.",
    "Official TimeQA EM / token F1 normalization and NULL handling: gold targets `[\"\"]` (or NULL) score 1 only for a NULL prediction; an answerable gold scores 0 against a NULL prediction.",
    "Temporal facts are stored in CortexEngine as versioned beliefs with explicit [validAt, invalidAt) intervals; point-in-time retrieval uses recall({ asOfValid }) plus an interval guard.",
    TIMEQA_COMPARABILITY_NOTE,
  ];
  if (!isOfficialFullProtocol) {
    notes.push(
      "This run is NOT the complete official TimeQA test protocol across all three splits; report the observed split counts with every score.",
    );
  }

  const report: TimeQAReport = {
    benchmark: "timeqa",
    protocol: {
      upstream: TIMEQA_UPSTREAM,
      license: TIMEQA_LICENSE,
      datasetId,
      splits: presentSplits,
      separation:
        "easy|hard|human_paraphrased x answerable|NULL reported as separate cells; never blended",
      frozenReaderRag: true,
    },
    counts: {
      total: questions.length,
      bySplit: countsBySplit,
      answerableTotal,
      nullTotal,
      isOfficialFullProtocol,
      officialTestCounts: { ...TIMEQA_OFFICIAL_TEST_COUNTS },
    },
    splits: splitReports,
    perQuestion,
    comparabilityNote: TIMEQA_COMPARABILITY_NOTE,
    notes,
    datasets: [datasetReceipt],
    seeds: { bootstrapSeed: seed, samplingSeed: seed, resamples },
    timing: {
      wallMs: round6(performance.now() - startedAt),
      queryMs: round6(queryMs),
    },
    lowSampleWarnings,
  };
  return report;
}

/* ---------------------------------------------------------------- manifest */

export interface TimeQAManifestMeta {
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
  datasetId?: string;
}

function defaultEnvironment(): RunEnvironmentReceipt {
  const versions = process.versions as unknown as Record<string, string | undefined>;
  const bunVersion = versions.bun ?? process.version;
  return {
    runtime: `bun ${bunVersion}`,
    os: os.platform(),
    arch: os.arch(),
    cpuCount: Math.max(1, os.cpus().length),
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

function cellSuiteId(
  split: TimeQASplit,
  answerability: "answerable" | "NULL",
  metric: "em" | "f1",
): string {
  const cell = answerability === "answerable" ? "answerable" : "null";
  return `timeqa_${split}_${cell}_${metric}`;
}

export function buildTimeQAManifest(
  report: TimeQAReport,
  meta: TimeQAManifestMeta,
): BenchmarkManifest {
  const suites: SuiteResultReceipt[] = [];
  const cellsToSuites = (
    split: TimeQASplit,
    answerability: "answerable" | "NULL",
    cell: TimeQACellStats,
  ): void => {
    suites.push({
      id: cellSuiteId(split, answerability, "em"),
      origin: "external",
      n: cell.n,
      primaryMetric: `Exact Match (${split}, ${answerability}; official TimeQA normalization)`,
      score: cell.exactMatch.mean,
      ci95: cell.exactMatch.ci95Wilson,
      lowSampleWarning: cell.exactMatch.lowSampleWarning,
      status: "complete",
    });
    suites.push({
      id: cellSuiteId(split, answerability, "f1"),
      origin: "external",
      n: cell.n,
      primaryMetric: `Token F1 (${split}, ${answerability}; official TimeQA token F1)`,
      score: cell.f1.mean,
      ci95: cell.f1.ci95,
      lowSampleWarning: cell.f1.lowSampleWarning,
      status: "complete",
    });
  };
  for (const splitReport of report.splits) {
    if (splitReport.answerable !== undefined) {
      cellsToSuites(splitReport.split, "answerable", splitReport.answerable);
    }
    if (splitReport.unanswerableNull !== undefined) {
      cellsToSuites(splitReport.split, "NULL", splitReport.unanswerableNull);
    }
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
    llmCalls: meta.accounting?.llmCalls ?? report.perQuestion.length,
    inputTokens: meta.accounting?.inputTokens ?? 0,
    outputTokens: meta.accounting?.outputTokens ?? 0,
    providerErrors: meta.accounting?.providerErrors ?? 0,
    skippedCases: meta.accounting?.skippedCases ?? 0,
    failedCases: meta.accounting?.failedCases ?? 0,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    splits: report.protocol.splits.join(","),
    easyHardSeparate: true,
    answerableNullSeparate: true,
    frozenReaderRag: true,
    comparability:
      "frozen_reader_rag_not_comparable_to_fine_tuned_train_baselines",
    observedQueries: report.counts.total,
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
