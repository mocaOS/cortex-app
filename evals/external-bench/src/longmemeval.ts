/**
 * LongMemEval-S / LongMemEval-M / diagnostic oracle adapter (full cleaned
 * 500-question official protocol).
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * Hard invariants implemented here:
 *   - The cleaned 2025 release `xiaowu0162/longmemeval-cleaned` is pinned by
 *     filename; original and cleaned data are refused / never mixed.
 *   - The 470 answerable questions (6 official question types) are separated
 *     from the 30 `_abs` abstention questions. `_abs` questions NEVER enter a
 *     retrieval Recall@k / nDCG@k denominator.
 *   - Gold labels (`has_answer`, `answer_session_ids`) are stripped from the
 *     timestamped sessions before they are handed to `CortexEngine`; `validAt`
 *     is populated from `haystack_dates`.
 *   - The oracle release is a diagnostic upper-bound only and is NEVER
 *     conflated with LongMemEval-S or LongMemEval-M.
 *   - Retrieval and fixed-reader QA metrics report seeded bootstrap 95% CIs;
 *     abstention accuracy reports Wilson 95% CIs; outputs carry a verified
 *     `cortex/benchmark-manifest@1`.
 */

import * as os from "node:os";
import { basename } from "node:path";

import { CortexEngine, generateKeypair, type RecallResponse } from "@mocaos/cortex-core";

import {
  buildBenchmarkManifest,
  canonicalJson,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type DatasetReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";
import {
  lowSampleWarning as isLowSample,
  meanBootstrapCi95,
  wilsonCi95,
  type BootstrapResult,
} from "../../credibility/src/stats.ts";

export const LONG_MEM_EVAL_PINNED_DATASET = "xiaowu0162/longmemeval-cleaned";
export const LONG_MEM_EVAL_UPSTREAM_REF =
  "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned";
export const LONG_MEM_EVAL_LICENSE = "MIT";

export const LONG_MEM_EVAL_QUESTION_TYPES = [
  "single-session-user",
  "single-session-assistant",
  "single-session-preference",
  "temporal-reasoning",
  "knowledge-update",
  "multi-session",
] as const;
export type LongMemEvalQuestionType = (typeof LONG_MEM_EVAL_QUESTION_TYPES)[number];

export type LongMemEvalVariant = "S" | "M" | "ORACLE";

export interface LongMemEvalVariantSpec {
  id: "longmemeval_s_full" | "longmemeval_m_full" | "longmemeval_oracle_diagnostic";
  variant: LongMemEvalVariant;
  file: string;
  label: string;
  haystackDescription: string;
  diagnosticUpperBoundOnly: boolean;
  officialTotal: number;
  officialAnswerable: number;
  officialAbstention: number;
}

export const LONG_MEM_EVAL_VARIANTS: Record<LongMemEvalVariant, LongMemEvalVariantSpec> = {
  S: {
    id: "longmemeval_s_full",
    variant: "S",
    file: "longmemeval_s_cleaned.json",
    label: "LongMemEval-S (full cleaned)",
    haystackDescription: "~40-50 sessions / ~115k tokens per question",
    diagnosticUpperBoundOnly: false,
    officialTotal: 500,
    officialAnswerable: 470,
    officialAbstention: 30,
  },
  M: {
    id: "longmemeval_m_full",
    variant: "M",
    file: "longmemeval_m_cleaned.json",
    label: "LongMemEval-M (full cleaned)",
    haystackDescription: "~500 sessions / ~1.5M tokens per question",
    diagnosticUpperBoundOnly: false,
    officialTotal: 500,
    officialAnswerable: 470,
    officialAbstention: 30,
  },
  ORACLE: {
    id: "longmemeval_oracle_diagnostic",
    variant: "ORACLE",
    file: "longmemeval_oracle.json",
    label: "LongMemEval oracle (diagnostic upper bound only)",
    haystackDescription: "oracle evidence sessions only; diagnostic upper bound, never S/M",
    diagnosticUpperBoundOnly: true,
    officialTotal: 500,
    officialAnswerable: 470,
    officialAbstention: 30,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return round6(total / values.length);
}

function summarize(values: readonly number[], seed: number, resamples: number): BootstrapResult {
  if (values.length === 0) {
    return { n: 0, mean: 0, ci95: [0, 0], seed, resamples, lowSampleWarning: true };
  }
  return meanBootstrapCi95(values, { seed, resamples });
}

/* ------------------------------------------------------------------ source pinning */

const EXPECTED_FILES: Record<LongMemEvalVariant, string> = {
  S: "longmemeval_s_cleaned.json",
  M: "longmemeval_m_cleaned.json",
  ORACLE: "longmemeval_oracle.json",
};

/**
 * Refuse a mix of original (`longmemeval_s.json` / `longmemeval_m.json`) and
 * cleaned (`*_cleaned.json`) LongMemEval files in one run.
 */
export function assertNoMixedLongMemEvalSources(sources: readonly string[]): void {
  const cleaned = sources.filter((source) => /cleaned/iu.test(source));
  const original = sources.filter((source) => {
    const base = basename(source).toLowerCase();
    return (base === "longmemeval_s.json" || base === "longmemeval_m.json") && !base.includes("cleaned");
  });
  if (cleaned.length > 0 && original.length > 0) {
    throw new Error(
      `LongMemEval pinning error: refusing to mix original and cleaned data (${[...cleaned, ...original].join(", ")}); pin ${LONG_MEM_EVAL_PINNED_DATASET}`,
    );
  }
}

/**
 * Enforce the pinned cleaned 2025 release: variant S/M must come from
 * `longmemeval_s_cleaned.json` / `longmemeval_m_cleaned.json`; the oracle file
 * is accepted only as the explicitly diagnostic oracle variant.
 */
export function assertPinnedLongMemEvalSource(
  variant: LongMemEvalVariant,
  sourceFile: string,
): void {
  if (typeof sourceFile !== "string" || sourceFile.trim().length === 0) {
    throw new Error("LongMemEval pinning error: a source file name is required");
  }
  assertNoMixedLongMemEvalSources([sourceFile]);
  const base = basename(sourceFile.trim());
  const expected = EXPECTED_FILES[variant];
  if (base === expected) return;
  if (/^longmemeval_[sm]\.json$/iu.test(base)) {
    throw new Error(
      `LongMemEval pinning error: original dataset file "${base}" is refused; ${variant} requires cleaned file "${expected}" from ${LONG_MEM_EVAL_PINNED_DATASET}`,
    );
  }
  throw new Error(
    `LongMemEval pinning error: variant ${variant} requires "${expected}" from ${LONG_MEM_EVAL_PINNED_DATASET}, got "${base}"`,
  );
}

/* ------------------------------------------------------------------ date + labels */

/** Parses LongMemEval's `"2023/05/20 (Sat) 02:21"` wall-clock format as UTC. */
export function parseLongMemEvalDate(input: string): number | undefined {
  const trimmed = input.trim();
  if (trimmed.length === 0) return undefined;
  const wall =
    /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s*\([A-Za-z]{3}\))?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/u.exec(
      trimmed,
    );
  if (wall) {
    const year = Number(wall[1]);
    const month = Number(wall[2]);
    const day = Number(wall[3]);
    const hour = Number(wall[4]);
    const minute = Number(wall[5]);
    const second = wall[6] !== undefined ? Number(wall[6]) : 0;
    if (
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour <= 23 &&
      minute <= 59 &&
      second <= 59
    ) {
      return Date.UTC(year, month - 1, day, hour, minute, second);
    }
    return undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const ABSTENTION_KEYWORDS = [
  "not mentioned",
  "no information",
  "not available",
  "no evidence",
  "does not mention",
  "not specified",
  "unanswerable",
  "cannot be determined",
  "can't be determined",
  "unknown",
  "none",
];

export function isAbstentionAnswer(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (normalized.length === 0) return false;
  return ABSTENTION_KEYWORDS.some((keyword) => normalized.includes(keyword));
}

/* ------------------------------------------------------------------ raw dataset types */

export interface LongMemEvalTurn {
  role: string;
  content: string;
}

export interface LongMemEvalSession {
  sessionId: string;
  sessionIndex: number;
  dateStr: string;
  validAt: number;
  content: string;
  /** Safe metadata only: never `has_answer` or `answer_session_ids`. */
  metadata: { itemId: string; sessionId: string; dateStr: string; sessionIndex: number };
}

export interface PreparedLongMemEvalItem {
  questionId: string;
  questionType: LongMemEvalQuestionType | "abstention";
  rawQuestionType: string;
  question: string;
  answer: string;
  questionDate: string;
  isAbstention: boolean;
  sessions: LongMemEvalSession[];
  allSessionIds: string[];
  goldSessionIds: string[];
  goldSessionSource: "answer_session_ids" | "has_answer_turns" | "none" | "abstention";
  answerBearingSessionIds: string[];
  answerBearingTurnTexts: Array<{ sessionId: string; text: string }>;
}

export interface PreparedLongMemEvalDataset {
  variant: LongMemEvalVariant;
  sourceFile: string;
  items: PreparedLongMemEvalItem[];
  contentSha256: string;
  splitHash: string;
  totalQuestions: number;
  answerableCount: number;
  abstentionCount: number;
  totalSessions: number;
}

/* ------------------------------------------------------------------ parse + strip */

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function renderLongMemEvalSession(dateStr: string, sessionId: string, turns: readonly LongMemEvalTurn[]): string {
  const lines: string[] = [`Session ${dateStr.length > 0 ? dateStr : sessionId} (${sessionId}):`];
  for (const turn of turns) {
    lines.push(`${turn.role}: ${turn.content}`);
  }
  return lines.join("\n");
}

function normalizeQuestionType(value: unknown): LongMemEvalQuestionType | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (LONG_MEM_EVAL_QUESTION_TYPES as readonly string[]).includes(normalized)
    ? (normalized as LongMemEvalQuestionType)
    : undefined;
}

function parsePreparedItem(row: Record<string, unknown>, index: number): PreparedLongMemEvalItem {
  const questionIdRaw = row.question_id;
  if (typeof questionIdRaw !== "string" || questionIdRaw.trim().length === 0) {
    throw new Error(`LongMemEval item ${index} is missing a non-empty question_id`);
  }
  const questionId = questionIdRaw.trim();
  const isAbstention = questionId.endsWith("_abs");
  const rawQuestionType = typeof row.question_type === "string" ? row.question_type.trim() : "";
  const questionRaw = row.question;
  if (typeof questionRaw !== "string" || questionRaw.trim().length === 0) {
    throw new Error(`LongMemEval item ${questionId} is missing a non-empty question`);
  }
  const question = questionRaw.trim();
  let questionType: LongMemEvalQuestionType | "abstention" = "abstention";
  if (!isAbstention) {
    const normalized = normalizeQuestionType(rawQuestionType);
    if (normalized === undefined) {
      throw new Error(
        `LongMemEval item ${questionId} has unsupported question_type ${JSON.stringify(rawQuestionType)}; expected one of ${LONG_MEM_EVAL_QUESTION_TYPES.join(", ")}`,
      );
    }
    questionType = normalized;
  }
  const answer = typeof row.answer === "string" ? row.answer : row.answer === undefined || row.answer === null ? "" : String(row.answer);
  const questionDate = typeof row.question_date === "string" ? row.question_date : "";
  const rawDates = Array.isArray(row.haystack_dates) ? row.haystack_dates : [];
  const rawSessionIds = Array.isArray(row.haystack_session_ids) ? row.haystack_session_ids : [];
  const rawSessions = Array.isArray(row.haystack_sessions) ? row.haystack_sessions : [];
  const rawAnswerSessionIds = asStringArray(row.answer_session_ids);

  const sessions: LongMemEvalSession[] = [];
  const allSessionIds: string[] = [];
  const answerBearingSessionIdSet = new Set<string>();
  const answerBearingTurnTexts: Array<{ sessionId: string; text: string }> = [];

  for (let i = 0; i < rawSessions.length; i += 1) {
    const sessionIdRaw = rawSessionIds[i];
    const sessionId =
      typeof sessionIdRaw === "string" && sessionIdRaw.trim().length > 0
        ? sessionIdRaw.trim()
        : `${questionId}:s${i}`;
    const dateRaw = rawDates[i];
    const dateStr = typeof dateRaw === "string" ? dateRaw.trim() : "";
    const rawTurnsValue = rawSessions[i];
    const rawTurns = Array.isArray(rawTurnsValue) ? rawTurnsValue : [];
    const cleanTurns: LongMemEvalTurn[] = [];
    let hasAnswerTurn = false;
    for (const rawTurn of rawTurns) {
      if (!isRecord(rawTurn)) continue;
      const contentRaw = typeof rawTurn.content === "string" ? rawTurn.content : "";
      const content = contentRaw.replace(/\s+/gu, " ").trim();
      if (content.length === 0) continue;
      const roleRaw = typeof rawTurn.role === "string" ? rawTurn.role.trim().toLowerCase() : "user";
      const role = roleRaw.length > 0 ? roleRaw : "user";
      // Strip `has_answer`: only role + content reach the engine.
      cleanTurns.push({ role, content });
      if (rawTurn.has_answer === true) {
        hasAnswerTurn = true;
        answerBearingTurnTexts.push({ sessionId, text: content });
      }
    }
    if (hasAnswerTurn) answerBearingSessionIdSet.add(sessionId);
    const parsedDate = parseLongMemEvalDate(dateStr);
    const validAt = parsedDate ?? parseLongMemEvalDate(questionDate) ?? Date.UTC(2023, 0, 1) + i * 60_000;
    const content = renderLongMemEvalSession(dateStr, sessionId, cleanTurns);
    sessions.push({
      sessionId,
      sessionIndex: i,
      dateStr,
      validAt,
      content,
      metadata: { itemId: questionId, sessionId, dateStr, sessionIndex: i },
    });
    allSessionIds.push(sessionId);
  }

  let goldSessionIds: string[] = [];
  let goldSessionSource: PreparedLongMemEvalItem["goldSessionSource"] = "none";
  if (isAbstention) {
    goldSessionSource = "abstention";
    goldSessionIds = [];
  } else if (rawAnswerSessionIds.length > 0) {
    goldSessionSource = "answer_session_ids";
    goldSessionIds = [...new Set(rawAnswerSessionIds)];
  } else if (answerBearingSessionIdSet.size > 0) {
    goldSessionSource = "has_answer_turns";
    goldSessionIds = [...answerBearingSessionIdSet];
  }

  let answerBearingSessionIds = [...answerBearingSessionIdSet];
  if (answerBearingSessionIds.length === 0 && !isAbstention) {
    answerBearingSessionIds = [...goldSessionIds];
  }
  return {
    questionId,
    questionType,
    rawQuestionType,
    question,
    answer,
    questionDate,
    isAbstention,
    sessions,
    allSessionIds,
    goldSessionIds,
    goldSessionSource,
    answerBearingSessionIds,
    answerBearingTurnTexts,
  };
}

/**
 * Parse a cleaned LongMemEval file into gold-stripped, timestamped sessions.
 * `_abs` detection is exact (`question_id.endsWith("_abs")`).
 */
export function prepareLongMemEvalDataset(
  raw: unknown,
  options: { variant: LongMemEvalVariant; sourceFile?: string },
): PreparedLongMemEvalDataset {
  const variant = options.variant;
  const sourceFile = options.sourceFile ?? EXPECTED_FILES[variant];
  assertPinnedLongMemEvalSource(variant, sourceFile);

  let rawRows: unknown[] = [];
  if (Array.isArray(raw)) {
    rawRows = raw;
  } else if (isRecord(raw) && Array.isArray(raw.items)) {
    const tagCandidates = [raw.dataset, raw.version, raw.source, raw.dataset_tag].filter(
      (entry): entry is string => typeof entry === "string",
    );
    for (const tag of tagCandidates) {
      if (/original|uncleaned/iu.test(tag) && !/cleaned/iu.test(tag)) {
        throw new Error(
          `LongMemEval pinning error: dataset wrapper declares ${JSON.stringify(tag)}; cleaned 2025 release ${LONG_MEM_EVAL_PINNED_DATASET} is required`,
        );
      }
    }
    rawRows = raw.items;
  } else {
    throw new Error("LongMemEval dataset must be a JSON array of question items");
  }

  if (rawRows.length === 0) {
    throw new Error("LongMemEval dataset contains zero question items");
  }

  const items: PreparedLongMemEvalItem[] = [];
  const seenQuestionIds = new Set<string>();
  rawRows.forEach((row, index) => {
    if (!isRecord(row)) {
      throw new Error(`LongMemEval item ${index} must be an object`);
    }
    if (typeof row.dataset === "string") {
      if (/original|uncleaned/iu.test(row.dataset) && !/cleaned/iu.test(row.dataset)) {
        throw new Error(
          `LongMemEval pinning error: item ${index} declares dataset ${JSON.stringify(row.dataset)}; cleaned data required`,
        );
      }
    }
    const prepared = parsePreparedItem(row, index);
    if (seenQuestionIds.has(prepared.questionId)) {
      throw new Error(`LongMemEval dataset contains duplicate question_id ${prepared.questionId}`);
    }
    seenQuestionIds.add(prepared.questionId);
    items.push(prepared);
  });

  const answerableCount = items.filter((item) => !item.isAbstention).length;
  const abstentionCount = items.length - answerableCount;
  const totalSessions = items.reduce((sum, item) => sum + item.sessions.length, 0);
  const sortedIds = items.map((item) => item.questionId).sort();
  return {
    variant,
    sourceFile: basename(sourceFile),
    items,
    contentSha256: sha256Hex(canonicalJson(raw)),
    splitHash: sha256Hex(canonicalJson(sortedIds)),
    totalQuestions: items.length,
    answerableCount,
    abstentionCount,
    totalSessions,
  };
}

export function parseLongMemEvalDataset(
  raw: unknown,
  options: { variant: LongMemEvalVariant; sourceFile?: string },
): PreparedLongMemEvalItem[] {
  return prepareLongMemEvalDataset(raw, options).items;
}

/* ------------------------------------------------------------------ reader / judge */

export interface RetrievedSessionContext {
  sessionId: string;
  content: string;
  score: number;
}

export interface AnswerReaderRequest {
  questionId: string;
  question: string;
  questionType: string;
  questionDate: string;
  isAbstention: boolean;
  retrievedSessions: RetrievedSessionContext[];
}

export interface AnswerReaderReply {
  answer: string;
  abstain?: boolean;
}

export interface AnswerReader {
  id: string;
  read(request: AnswerReaderRequest): Promise<AnswerReaderReply> | AnswerReaderReply;
}

export interface AnswerJudgeRequest {
  questionId: string;
  question: string;
  questionType: string;
  goldAnswer: string;
  isAbstention: boolean;
  predictedAnswer: string;
  readerAbstained: boolean;
}

export interface AnswerJudgeReply {
  correct: boolean;
  rationale?: string;
}

export interface AnswerJudge {
  id: string;
  judge(request: AnswerJudgeRequest): Promise<AnswerJudgeReply> | AnswerJudgeReply;
}

function normalizeAnswerText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/gu, " ")
    .replace(/\b(a|an|the)\b/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Deterministic judge used when a reader is supplied without an explicit judge. */
export class NormalizedMatchJudge implements AnswerJudge {
  readonly id = "normalized-match-judge";

  judge(request: AnswerJudgeRequest): AnswerJudgeReply {
    if (request.isAbstention) {
      const ok = request.readerAbstained || isAbstentionAnswer(request.predictedAnswer);
      return { correct: ok, rationale: ok ? "abstained" : "answered an unanswerable _abs question" };
    }
    const prediction = normalizeAnswerText(request.predictedAnswer);
    const gold = normalizeAnswerText(request.goldAnswer);
    if (gold.length === 0) {
      return { correct: prediction.length > 0, rationale: "empty gold answer" };
    }
    if (prediction.length === 0) return { correct: false, rationale: "empty prediction" };
    const correct = prediction === gold || prediction.includes(gold) || gold.includes(prediction);
    return { correct, rationale: correct ? "normalized match" : "normalized mismatch" };
  }
}

/* ------------------------------------------------------------------ retrieval math */

function recallCoverage(ranked: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  if (relevant.size === 0 || k <= 0) return 0;
  let hits = 0;
  const seen = new Set<string>();
  for (const id of ranked.slice(0, k)) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (relevant.has(id)) hits += 1;
  }
  return hits / relevant.size;
}

function ndcgAtK(ranked: readonly string[], relevance: ReadonlyMap<string, number>, k: number): number {
  if (relevance.size === 0 || k <= 0) return 0;
  let dcg = 0;
  const seen = new Set<string>();
  const top = ranked.slice(0, k);
  for (let i = 0; i < top.length; i += 1) {
    const id = top[i];
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const rel = relevance.get(id) ?? 0;
    if (rel > 0) dcg += rel / Math.log2(i + 2);
  }
  const ideal = [...relevance.values()].filter((value) => value > 0).sort((a, b) => b - a).slice(0, k);
  let idcg = 0;
  for (let i = 0; i < ideal.length; i += 1) {
    idcg += (ideal[i] ?? 0) / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

/* ------------------------------------------------------------------ run types */

export interface LongMemEvalCategoryRetrieval {
  n: number;
  sessionRecallAt5: BootstrapResult;
  sessionRecallAt10: BootstrapResult;
  ndcgAt10: BootstrapResult;
  turnHitAt5: BootstrapResult;
  lowSampleWarning: boolean;
}

export interface LongMemEvalCategoryQa {
  n: number;
  accuracy: BootstrapResult;
  lowSampleWarning: boolean;
}

export interface LongMemEvalRetrievalMetrics {
  n: number;
  sessionRecallAt5: BootstrapResult;
  sessionRecallAt10: BootstrapResult;
  ndcgAt10: BootstrapResult;
  turnHitAt5: BootstrapResult;
  micro: {
    sessionRecallAt5: number;
    sessionRecallAt10: number;
    ndcgAt10: number;
    turnHitAt5: number;
  };
  macro: {
    sessionRecallAt5: number;
    sessionRecallAt10: number;
    ndcgAt10: number;
    turnHitAt5: number;
    categoryCount: number;
  };
  perCategory: Record<string, LongMemEvalCategoryRetrieval>;
  lowSampleWarning: boolean;
}

export interface LongMemEvalQaMetrics {
  n: number;
  accuracy: BootstrapResult;
  macroAccuracy: number;
  macroCategoryCount: number;
  perCategory: Record<string, LongMemEvalCategoryQa>;
  lowSampleWarning: boolean;
  readerModel: string;
  judgeModel: string;
}

export interface LongMemEvalAbstentionMetrics {
  n: number;
  strictCorrect: number;
  strictRate: number;
  strictCi95: [number, number] | null;
  lowSampleWarning: boolean;
  judgedN: number;
  judgedCorrect: number;
  judgedAccuracy: number | null;
  judgedCi95: [number, number] | null;
}

export interface LongMemEvalItemResult {
  questionId: string;
  questionType: string;
  isAbstention: boolean;
  split: "answerable" | "abstention";
  retrievedSessionIds: string[];
  sessionRecallAt5?: number;
  sessionRecallAt10?: number;
  ndcgAt10?: number;
  turnHitAt5?: number;
  strictAbstained?: boolean;
  predictedAnswer?: string;
  readerAbstained?: boolean;
  judgedCorrect?: boolean;
  abstentionCorrect?: boolean;
}

export interface LongMemEvalRunDiagnostics {
  goldLabelLeakFree: boolean;
  validAtPreserved: boolean;
  ingestedEvidence: number;
  minValidAt: number | null;
  maxValidAt: number | null;
}

export interface LongMemEvalRunResult {
  variant: LongMemEvalVariant;
  diagnosticUpperBoundOnly: boolean;
  dataset: {
    pinned: string;
    variantId: LongMemEvalVariantSpec["id"];
    sourceFile: string;
    contentSha256: string;
    splitHash: string;
    totalQuestions: number;
    answerableQuestions: number;
    abstentionQuestions: number;
    totalSessions: number;
  };
  retrievalOnly: boolean;
  readerModel: string;
  judgeModel: string;
  retrieval: LongMemEvalRetrievalMetrics;
  qa: LongMemEvalQaMetrics | null;
  abstention: LongMemEvalAbstentionMetrics;
  items: LongMemEvalItemResult[];
  diagnostics: LongMemEvalRunDiagnostics;
  accounting: RunAccountingReceipt;
  seed: number;
  resamples: number;
  executedAt: string;
  caveats: string[];
}

export interface LongMemEvalRunOptions {
  variant: LongMemEvalVariant;
  sourceFile?: string;
  seed?: number;
  resamples?: number;
  retrieveK?: number;
  maxTokens?: number;
  reader?: AnswerReader;
  judge?: AnswerJudge;
  /** Optional engine factory (defaults to a fresh in-memory CortexEngine per question). */
  engineFactory?: () => CortexEngine;
  executedAt?: string;
}

/* ------------------------------------------------------------------ run */

interface RunCounters {
  ingestMs: number;
  queryMs: number;
  embedTexts: number;
  llmCalls: number;
  providerErrors: number;
  failedCases: number;
}

export async function runLongMemEval(
  raw: unknown,
  options: LongMemEvalRunOptions,
): Promise<LongMemEvalRunResult> {
  const variant = options.variant;
  const seed = options.seed ?? 42;
  const resamples = options.resamples ?? 2000;
  const retrieveK = options.retrieveK ?? 10;
  const maxTokens = options.maxTokens ?? 20_000;
  const prepared = prepareLongMemEvalDataset(raw, {
    variant,
    ...(options.sourceFile !== undefined ? { sourceFile: options.sourceFile } : {}),
  });
  const spec = LONG_MEM_EVAL_VARIANTS[variant];
  const reader = options.reader;
  const judge = options.judge ?? (reader ? new NormalizedMatchJudge() : undefined);
  const retrievalOnly = reader === undefined;
  const readerModel = reader?.id ?? "retrieval-only";
  const judgeModel = judge?.id ?? "retrieval-only";

  const wallStart = performance.now();
  const counters: RunCounters = {
    ingestMs: 0,
    queryMs: 0,
    embedTexts: 0,
    llmCalls: 0,
    providerErrors: 0,
    failedCases: 0,
  };
  const diagnostics: LongMemEvalRunDiagnostics = {
    goldLabelLeakFree: true,
    validAtPreserved: true,
    ingestedEvidence: 0,
    minValidAt: null,
    maxValidAt: null,
  };
  const itemResults: LongMemEvalItemResult[] = [];
  const judgedAbstentionFlags: boolean[] = [];
  const strictAbstentionFlags: boolean[] = [];

  for (const item of prepared.items) {
    const engine = options.engineFactory ? options.engineFactory() : new CortexEngine({ dbPath: ":memory:" });
    const human = generateKeypair(`human:longmemeval:${variant}:${item.questionId}`, "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope(
      { id: `scope:longmemeval:${variant}:${item.questionId}`, name: `LongMemEval ${variant}`, kind: "team" },
      human,
    ).id;

    try {
      const ingestStart = performance.now();
      const evidenceToSession = new Map<string, string>();
      for (const session of item.sessions) {
        const record = await engine.recordEvidence(
          {
            scopeId,
            content: session.content,
            sourceClass: "longmemeval.session",
            validAt: session.validAt,
            metadata: { ...session.metadata },
          },
          human,
        );
        evidenceToSession.set(record.id, session.sessionId);
        diagnostics.ingestedEvidence += 1;
        counters.embedTexts += 1;
        diagnostics.minValidAt =
          diagnostics.minValidAt === null ? session.validAt : Math.min(diagnostics.minValidAt, session.validAt);
        diagnostics.maxValidAt =
          diagnostics.maxValidAt === null ? session.validAt : Math.max(diagnostics.maxValidAt, session.validAt);

        const stored = engine.getEvidence(record.id);
        if (!stored) {
          diagnostics.goldLabelLeakFree = false;
          diagnostics.validAtPreserved = false;
        } else {
          if (stored.validAt !== session.validAt) diagnostics.validAtPreserved = false;
          const metadata = stored.metadata ?? {};
          const metadataKeys = Object.keys(metadata);
          if (
            metadataKeys.includes("has_answer") ||
            metadataKeys.includes("answer_session_ids") ||
            metadataKeys.some((key) => /gold|answer_session/iu.test(key))
          ) {
            diagnostics.goldLabelLeakFree = false;
          }
          const serializedMetadata = JSON.stringify(metadata);
          const content = stored.content ?? "";
          if (
            serializedMetadata.includes("has_answer") ||
            serializedMetadata.includes("answer_session_ids") ||
            content.includes("has_answer") ||
            content.includes("answer_session_ids")
          ) {
            diagnostics.goldLabelLeakFree = false;
          }
        }
      }
      counters.ingestMs += Math.max(0, performance.now() - ingestStart);

      const queryStart = performance.now();
      const response: RecallResponse = await engine.recall({
        scopeId,
        query: item.question,
        k: retrieveK,
        maxTokens,
        fullContent: true,
      });
      counters.queryMs += Math.max(0, performance.now() - queryStart);

      const rankedSessions: string[] = [];
      const seenSessions = new Set<string>();
      for (const recalled of response.items) {
        if (recalled.type !== "evidence") continue;
        const sessionId = evidenceToSession.get(recalled.id);
        if (sessionId === undefined || seenSessions.has(sessionId)) continue;
        seenSessions.add(sessionId);
        rankedSessions.push(sessionId);
      }

      if (item.isAbstention) {
        const strictAbstained = response.status === "nothing_known" || rankedSessions.length === 0;
        strictAbstentionFlags.push(strictAbstained);
        const baseResult: LongMemEvalItemResult = {
          questionId: item.questionId,
          questionType: item.questionType,
          isAbstention: true,
          split: "abstention",
          retrievedSessionIds: rankedSessions,
          strictAbstained,
        };

        if (reader !== undefined) {
          try {
            const reply = await reader.read({
              questionId: item.questionId,
              question: item.question,
              questionType: item.questionType,
              questionDate: item.questionDate,
              isAbstention: true,
              retrievedSessions: rankedSessions.slice(0, retrieveK).map((sessionId) => ({
                sessionId,
                content: item.sessions.find((session) => session.sessionId === sessionId)?.content ?? "",
                score: 0,
              })),
            });
            const predictedAnswer = typeof reply.answer === "string" ? reply.answer : String(reply.answer ?? "");
            const readerAbstained = reply.abstain === true || isAbstentionAnswer(predictedAnswer);
            counters.llmCalls += 1;
            const effectiveJudge = judge ?? new NormalizedMatchJudge();
            const verdict = await effectiveJudge.judge({
              questionId: item.questionId,
              question: item.question,
              questionType: item.questionType,
              goldAnswer: item.answer,
              isAbstention: true,
              predictedAnswer,
              readerAbstained,
            });
            if (options.judge !== undefined) counters.llmCalls += 1;
            baseResult.predictedAnswer = predictedAnswer;
            baseResult.readerAbstained = readerAbstained;
            baseResult.abstentionCorrect = verdict.correct === true;
            baseResult.judgedCorrect = verdict.correct === true;
            judgedAbstentionFlags.push(verdict.correct === true);
          } catch {
            counters.providerErrors += 1;
            counters.failedCases += 1;
            baseResult.predictedAnswer = "";
            baseResult.readerAbstained = false;
            baseResult.abstentionCorrect = false;
            baseResult.judgedCorrect = false;
            judgedAbstentionFlags.push(false);
          }
        }
        itemResults.push(baseResult);
        continue;
      }

      const goldSet = new Set(item.goldSessionIds);
      const relevance = new Map<string, number>();
      for (const sessionId of item.goldSessionIds) relevance.set(sessionId, 1);
      const sessionRecallAt5 = recallCoverage(rankedSessions, goldSet, 5);
      const sessionRecallAt10 = recallCoverage(rankedSessions, goldSet, 10);
      const ndcg10 = ndcgAtK(rankedSessions, relevance, 10);
      const answerBearingSet = new Set(item.answerBearingSessionIds);
      const turnHitAt5 =
        answerBearingSet.size === 0
          ? 0
          : rankedSessions.slice(0, 5).some((sessionId) => answerBearingSet.has(sessionId))
            ? 1
            : 0;

      const baseResult: LongMemEvalItemResult = {
        questionId: item.questionId,
        questionType: item.questionType,
        isAbstention: false,
        split: "answerable",
        retrievedSessionIds: rankedSessions,
        sessionRecallAt5: round6(sessionRecallAt5),
        sessionRecallAt10: round6(sessionRecallAt10),
        ndcgAt10: round6(ndcg10),
        turnHitAt5,
      };

      if (reader !== undefined) {
        try {
          const reply = await reader.read({
            questionId: item.questionId,
            question: item.question,
            questionType: item.questionType,
            questionDate: item.questionDate,
            isAbstention: false,
            retrievedSessions: rankedSessions.slice(0, retrieveK).map((sessionId) => ({
              sessionId,
              content: item.sessions.find((session) => session.sessionId === sessionId)?.content ?? "",
              score: 0,
            })),
          });
          const predictedAnswer = typeof reply.answer === "string" ? reply.answer : String(reply.answer ?? "");
          const readerAbstained = reply.abstain === true || isAbstentionAnswer(predictedAnswer);
          counters.llmCalls += 1;
          const effectiveJudge = judge ?? new NormalizedMatchJudge();
          const verdict = await effectiveJudge.judge({
            questionId: item.questionId,
            question: item.question,
            questionType: item.questionType,
            goldAnswer: item.answer,
            isAbstention: false,
            predictedAnswer,
            readerAbstained,
          });
          if (options.judge !== undefined) counters.llmCalls += 1;
          baseResult.predictedAnswer = predictedAnswer;
          baseResult.readerAbstained = readerAbstained;
          baseResult.judgedCorrect = verdict.correct === true;
        } catch {
          counters.providerErrors += 1;
          counters.failedCases += 1;
          baseResult.predictedAnswer = "";
          baseResult.readerAbstained = false;
          baseResult.judgedCorrect = false;
        }
      }
      itemResults.push(baseResult);
    } finally {
      engine.close();
    }
  }

  const answerableResults = itemResults.filter((item) => item.split === "answerable");
  const abstentionResults = itemResults.filter((item) => item.split === "abstention");

  // Per-category retrieval (only the 6 answerable types; `_abs` never enters).
  const perCategoryRetrieval: Record<string, LongMemEvalCategoryRetrieval> = {};
  const categoryMeans: Record<string, number[]> = {
    sessionRecallAt5: [],
    sessionRecallAt10: [],
    ndcgAt10: [],
    turnHitAt5: [],
  };
  for (const type of LONG_MEM_EVAL_QUESTION_TYPES) {
    const rows = answerableResults.filter((item) => item.questionType === type);
    const sr5 = summarize(rows.map((item) => item.sessionRecallAt5 ?? 0), seed, resamples);
    const sr10 = summarize(rows.map((item) => item.sessionRecallAt10 ?? 0), seed, resamples);
    const ndcg = summarize(rows.map((item) => item.ndcgAt10 ?? 0), seed, resamples);
    const hit = summarize(rows.map((item) => item.turnHitAt5 ?? 0), seed, resamples);
    perCategoryRetrieval[type] = {
      n: rows.length,
      sessionRecallAt5: sr5,
      sessionRecallAt10: sr10,
      ndcgAt10: ndcg,
      turnHitAt5: hit,
      lowSampleWarning: isLowSample(rows.length),
    };
    if (rows.length > 0) {
      categoryMeans.sessionRecallAt5?.push(sr5.mean);
      categoryMeans.sessionRecallAt10?.push(sr10.mean);
      categoryMeans.ndcgAt10?.push(ndcg.mean);
      categoryMeans.turnHitAt5?.push(hit.mean);
    }
  }

  const overallSr5 = summarize(answerableResults.map((item) => item.sessionRecallAt5 ?? 0), seed, resamples);
  const overallSr10 = summarize(answerableResults.map((item) => item.sessionRecallAt10 ?? 0), seed, resamples);
  const overallNdcg = summarize(answerableResults.map((item) => item.ndcgAt10 ?? 0), seed, resamples);
  const overallHit = summarize(answerableResults.map((item) => item.turnHitAt5 ?? 0), seed, resamples);
  const retrieval: LongMemEvalRetrievalMetrics = {
    n: answerableResults.length,
    sessionRecallAt5: overallSr5,
    sessionRecallAt10: overallSr10,
    ndcgAt10: overallNdcg,
    turnHitAt5: overallHit,
    micro: {
      sessionRecallAt5: overallSr5.mean,
      sessionRecallAt10: overallSr10.mean,
      ndcgAt10: overallNdcg.mean,
      turnHitAt5: overallHit.mean,
    },
    macro: {
      sessionRecallAt5: meanOf(categoryMeans.sessionRecallAt5 ?? []),
      sessionRecallAt10: meanOf(categoryMeans.sessionRecallAt10 ?? []),
      ndcgAt10: meanOf(categoryMeans.ndcgAt10 ?? []),
      turnHitAt5: meanOf(categoryMeans.turnHitAt5 ?? []),
      categoryCount: (categoryMeans.sessionRecallAt5 ?? []).length,
    },
    perCategory: perCategoryRetrieval,
    lowSampleWarning: isLowSample(answerableResults.length),
  };

  let qa: LongMemEvalQaMetrics | null = null;
  if (reader !== undefined) {
    const perCategoryQa: Record<string, LongMemEvalCategoryQa> = {};
    const qaCategoryMeans: number[] = [];
    for (const type of LONG_MEM_EVAL_QUESTION_TYPES) {
      const rows = answerableResults.filter((item) => item.questionType === type);
      const summary = summarize(rows.map((item) => (item.judgedCorrect === true ? 1 : 0)), seed, resamples);
      perCategoryQa[type] = {
        n: rows.length,
        accuracy: summary,
        lowSampleWarning: isLowSample(rows.length),
      };
      if (rows.length > 0) qaCategoryMeans.push(summary.mean);
    }
    const overallQa = summarize(answerableResults.map((item) => (item.judgedCorrect === true ? 1 : 0)), seed, resamples);
    qa = {
      n: answerableResults.length,
      accuracy: overallQa,
      macroAccuracy: meanOf(qaCategoryMeans),
      macroCategoryCount: qaCategoryMeans.length,
      perCategory: perCategoryQa,
      lowSampleWarning: isLowSample(answerableResults.length),
      readerModel,
      judgeModel,
    };
  }

  const strictCorrect = strictAbstentionFlags.filter(Boolean).length;
  const abstentionN = abstentionResults.length;
  const judgedCorrectCount = judgedAbstentionFlags.filter(Boolean).length;
  const abstention: LongMemEvalAbstentionMetrics = {
    n: abstentionN,
    strictCorrect,
    strictRate: abstentionN > 0 ? round6(strictCorrect / abstentionN) : 0,
    strictCi95: abstentionN > 0 ? wilsonCi95(strictCorrect, abstentionN) : null,
    lowSampleWarning: isLowSample(abstentionN),
    judgedN: judgedAbstentionFlags.length,
    judgedCorrect: judgedCorrectCount,
    judgedAccuracy:
      judgedAbstentionFlags.length > 0 ? round6(judgedCorrectCount / judgedAbstentionFlags.length) : null,
    judgedCi95:
      judgedAbstentionFlags.length > 0 ? wilsonCi95(judgedCorrectCount, judgedAbstentionFlags.length) : null,
  };

  const wallMs = Math.max(0, performance.now() - wallStart);
  const accounting: RunAccountingReceipt = {
    wallMs: round6(wallMs),
    ingestMs: round6(counters.ingestMs),
    enrichMs: 0,
    queryMs: round6(counters.queryMs),
    embedTexts: counters.embedTexts,
    rerankCalls: 0,
    llmCalls: counters.llmCalls,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: counters.providerErrors,
    skippedCases: 0,
    failedCases: counters.failedCases,
  };

  const caveats: string[] = [
    `Pinned cleaned 2025 dataset ${LONG_MEM_EVAL_PINNED_DATASET} (${prepared.sourceFile}); original and cleaned data are never mixed.`,
    "Official separation: answerable questions (6 types) and `_abs` abstention questions are reported separately; `_abs` never enters retrieval Recall@k / nDCG@k denominators.",
    "Gold labels (`has_answer`, `answer_session_ids`) are stripped before ingestion; `validAt` is populated from `haystack_dates`.",
  ];
  if (variant === "ORACLE") {
    caveats.push("Oracle variant is a diagnostic upper bound ONLY; never conflate its score with LongMemEval-S or LongMemEval-M.");
  }
  if (variant === "M") {
    caveats.push("LongMemEval-M haystacks are ~500 sessions (~1.5M tokens) per question; do not treat M as S.");
  }

  return {
    variant,
    diagnosticUpperBoundOnly: spec.diagnosticUpperBoundOnly,
    dataset: {
      pinned: LONG_MEM_EVAL_PINNED_DATASET,
      variantId: spec.id,
      sourceFile: prepared.sourceFile,
      contentSha256: prepared.contentSha256,
      splitHash: prepared.splitHash,
      totalQuestions: prepared.totalQuestions,
      answerableQuestions: prepared.answerableCount,
      abstentionQuestions: prepared.abstentionCount,
      totalSessions: prepared.totalSessions,
    },
    retrievalOnly,
    readerModel,
    judgeModel,
    retrieval,
    qa,
    abstention,
    items: itemResults,
    diagnostics,
    accounting,
    seed,
    resamples,
    executedAt: options.executedAt ?? new Date().toISOString(),
    caveats,
  };
}

/* ------------------------------------------------------------------ oracle gap */

export interface OracleGapValue {
  oracle: number;
  baseline: number;
  gap: number;
}

export interface LongMemEvalOracleGap {
  diagnosticOnly: true;
  oracleVariant: "ORACLE";
  baselineVariant: "S" | "M";
  answerableN: number;
  metrics: {
    sessionRecallAt5: OracleGapValue;
    sessionRecallAt10: OracleGapValue;
    ndcgAt10: OracleGapValue;
    turnHitAt5: OracleGapValue;
    qaAccuracy: OracleGapValue | null;
  };
}

function gapValue(oracle: number, baseline: number): OracleGapValue {
  return { oracle: round6(oracle), baseline: round6(baseline), gap: round6(oracle - baseline) };
}

/**
 * Diagnostic oracle-to-S/M gap tracking. The result is explicitly marked
 * `diagnosticOnly` and never treated as a LongMemEval-S/M score.
 */
export function computeOracleGap(
  oracle: LongMemEvalRunResult,
  baseline: LongMemEvalRunResult,
): LongMemEvalOracleGap {
  if (oracle.variant !== "ORACLE") {
    throw new Error(`computeOracleGap requires an ORACLE run, got ${oracle.variant}`);
  }
  if (baseline.variant !== "S" && baseline.variant !== "M") {
    throw new Error(`computeOracleGap requires a LongMemEval-S or LongMemEval-M baseline, got ${baseline.variant}`);
  }
  return {
    diagnosticOnly: true,
    oracleVariant: "ORACLE",
    baselineVariant: baseline.variant,
    answerableN: baseline.retrieval.n,
    metrics: {
      sessionRecallAt5: gapValue(
        oracle.retrieval.sessionRecallAt5.mean,
        baseline.retrieval.sessionRecallAt5.mean,
      ),
      sessionRecallAt10: gapValue(
        oracle.retrieval.sessionRecallAt10.mean,
        baseline.retrieval.sessionRecallAt10.mean,
      ),
      ndcgAt10: gapValue(oracle.retrieval.ndcgAt10.mean, baseline.retrieval.ndcgAt10.mean),
      turnHitAt5: gapValue(oracle.retrieval.turnHitAt5.mean, baseline.retrieval.turnHitAt5.mean),
      qaAccuracy:
        oracle.qa !== null && baseline.qa !== null
          ? gapValue(oracle.qa.accuracy.mean, baseline.qa.accuracy.mean)
          : null,
    },
  };
}

/* ------------------------------------------------------------------ manifest */

export interface LongMemEvalManifestOptions {
  gitCommit: string;
  gitDirty?: boolean;
  cortexVersion?: string;
  executedAt?: string;
  environment?: Partial<RunEnvironmentReceipt>;
  models?: Partial<BenchmarkModelsInput>;
  accessStatus?: string;
  suitePrefix?: string;
}

export interface LongMemEvalManifestResult {
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
}

function defaultEnvironment(): RunEnvironmentReceipt {
  const bunVersion = (globalThis as { Bun?: { version?: string } }).Bun?.version;
  return {
    runtime: bunVersion !== undefined ? `bun ${bunVersion}` : `node ${process.version}`,
    os: os.platform(),
    arch: os.arch(),
    cpuCount: os.cpus().length,
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

function splitRuleForVariant(variant: LongMemEvalVariant): string {
  if (variant === "ORACLE") {
    return "LongMemEval oracle diagnostic upper bound ONLY (never conflated with S/M); 470 answerable questions + 30 '_abs' separated; retrieval denominators exclude '_abs'";
  }
  if (variant === "M") {
    return "LongMemEval-M cleaned official release; 470 answerable questions (6 types) + 30 '_abs' separated; retrieval denominators exclude '_abs'";
  }
  return "LongMemEval-S cleaned official release; 470 answerable questions (6 types) + 30 '_abs' separated; retrieval denominators exclude '_abs'";
}

/**
 * Build and verify a `cortex/benchmark-manifest@1` for a LongMemEval run.
 * Throws when offline verification reports any error.
 */
export function buildLongMemEvalManifest(
  run: LongMemEvalRunResult,
  options: LongMemEvalManifestOptions,
): LongMemEvalManifestResult {
  const prefix = options.suitePrefix ?? `longmemeval_${run.variant.toLowerCase()}`;
  const suites: SuiteResultReceipt[] = [];
  const pushMetric = (
    id: string,
    n: number,
    primaryMetric: string,
    score: number,
    ci95: [number, number] | null | undefined,
    lowSample: boolean,
  ): void => {
    if (n <= 0) return;
    suites.push({
      id: `${prefix}.${id}`,
      origin: "external",
      n,
      primaryMetric,
      score: round6(score),
      ...(ci95 !== null && ci95 !== undefined ? { ci95: [ci95[0], ci95[1]] as [number, number] } : {}),
      ...(lowSample || isLowSample(n) ? { lowSampleWarning: true } : {}),
      status: "complete",
    });
  };

  const ret = run.retrieval;
  pushMetric("session_recall@5", ret.n, "session_recall@5", ret.sessionRecallAt5.mean, ret.sessionRecallAt5.ci95, ret.sessionRecallAt5.lowSampleWarning);
  pushMetric("session_recall@10", ret.n, "session_recall@10", ret.sessionRecallAt10.mean, ret.sessionRecallAt10.ci95, ret.sessionRecallAt10.lowSampleWarning);
  pushMetric("ndcg@10", ret.n, "ndcg@10", ret.ndcgAt10.mean, ret.ndcgAt10.ci95, ret.ndcgAt10.lowSampleWarning);
  pushMetric("turn_hit@5", ret.n, "turn_hit@5", ret.turnHitAt5.mean, ret.turnHitAt5.ci95, ret.turnHitAt5.lowSampleWarning);

  for (const type of LONG_MEM_EVAL_QUESTION_TYPES) {
    const category = ret.perCategory[type];
    if (category === undefined || category.n <= 0) continue;
    pushMetric(`per_category.${type}.session_recall@5`, category.n, "session_recall@5", category.sessionRecallAt5.mean, category.sessionRecallAt5.ci95, category.lowSampleWarning);
    pushMetric(`per_category.${type}.session_recall@10`, category.n, "session_recall@10", category.sessionRecallAt10.mean, category.sessionRecallAt10.ci95, category.lowSampleWarning);
    pushMetric(`per_category.${type}.ndcg@10`, category.n, "ndcg@10", category.ndcgAt10.mean, category.ndcgAt10.ci95, category.lowSampleWarning);
    pushMetric(`per_category.${type}.turn_hit@5`, category.n, "turn_hit@5", category.turnHitAt5.mean, category.turnHitAt5.ci95, category.lowSampleWarning);
  }

  if (run.qa !== null) {
    pushMetric("qa_accuracy", run.qa.n, "fixed_reader_qa_accuracy", run.qa.accuracy.mean, run.qa.accuracy.ci95, run.qa.lowSampleWarning);
    for (const type of LONG_MEM_EVAL_QUESTION_TYPES) {
      const category = run.qa.perCategory[type];
      if (category === undefined || category.n <= 0) continue;
      pushMetric(`per_category.${type}.qa_accuracy`, category.n, "fixed_reader_qa_accuracy", category.accuracy.mean, category.accuracy.ci95, category.lowSampleWarning);
    }
  }

  if (run.abstention.n > 0) {
    pushMetric(
      "abstention_strict_rate",
      run.abstention.n,
      "abstention_strict_rate",
      run.abstention.strictRate,
      run.abstention.strictCi95,
      run.abstention.lowSampleWarning,
    );
    if (run.abstention.judgedN > 0 && run.abstention.judgedAccuracy !== null) {
      pushMetric(
        "abstention_accuracy",
        run.abstention.judgedN,
        "abstention_accuracy",
        run.abstention.judgedAccuracy,
        run.abstention.judgedCi95,
        isLowSample(run.abstention.judgedN),
      );
    }
  }

  const spec = LONG_MEM_EVAL_VARIANTS[run.variant];
  const dataset: DatasetReceipt = {
    id: spec.id,
    origin: "external",
    upstreamRef: LONG_MEM_EVAL_UPSTREAM_REF,
    license: LONG_MEM_EVAL_LICENSE,
    accessStatus: options.accessStatus ?? "public",
    contentSha256: run.dataset.contentSha256,
    splitHash: run.dataset.splitHash,
    splitRule: splitRuleForVariant(run.variant),
    nDocuments: run.dataset.totalSessions,
    nQueries: run.dataset.totalQuestions,
  };

  const defaultModels: BenchmarkModelsInput = {
    embedder: "deterministic-multilingual-256",
    embedderDim: 256,
    reranker: "none",
    ingestModel: "none",
    decomposerModel: "none",
    readerModel: run.readerModel,
    judgeModel: run.judgeModel,
  };
  const models: BenchmarkModelsInput = { ...defaultModels, ...(options.models ?? {}) };

  const flags: Record<string, boolean | number | string | null> = {
    variant: run.variant,
    datasetPinned: LONG_MEM_EVAL_PINNED_DATASET,
    datasetFile: run.dataset.sourceFile,
    diagnosticUpperBoundOnly: run.diagnosticUpperBoundOnly,
    answerableQuestions: run.dataset.answerableQuestions,
    abstentionQuestions: run.dataset.abstentionQuestions,
    abstentionSeparated: true,
    retrievalDenominatorExcludesAbs: true,
    goldLabelsStripped: run.diagnostics.goldLabelLeakFree,
    validAtFromHaystackDates: run.diagnostics.validAtPreserved,
    retrievalOnly: run.retrievalOnly,
    readerModel: run.readerModel,
    judgeModel: run.judgeModel,
    bootstrapSeed: run.seed,
    resamples: run.resamples,
  };

  const status = run.accounting.providerErrors > 0 ? "partial" : "complete";
  const environment: RunEnvironmentReceipt = {
    ...defaultEnvironment(),
    ...(options.environment ?? {}),
  };
  const manifest = buildBenchmarkManifest({
    gitCommit: options.gitCommit,
    gitDirty: options.gitDirty ?? false,
    cortexVersion: options.cortexVersion ?? "2.0.1",
    executedAt: options.executedAt ?? run.executedAt,
    profile: "external",
    status,
    datasets: [dataset],
    models,
    flags,
    environment,
    seeds: { bootstrapSeed: run.seed, samplingSeed: run.seed, resamples: run.resamples },
    accounting: run.accounting,
    suites,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(`LongMemEval manifest failed verification: ${verification.errors.join("; ")}`);
  }
  return { manifest, verification };
}
