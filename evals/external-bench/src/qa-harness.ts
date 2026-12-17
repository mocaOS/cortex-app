/**
 * Shared Fixed-Reader QA Harness — the fairness backbone for every external
 * QA benchmark adapter in `evals/external-bench` (CRAG, RGB, and later
 * adapters that get a generated answer).
 *
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * The harness deliberately separates three concerns:
 *
 *   1. memory / retrieval        — a pluggable `QaRetrievalArm` (Cortex Tier
 *                                  A–D, BM25, dense, Oracle, ...) returns
 *                                  passages or an explicit `nothingKnown`.
 *   2. answer generation         — a single `FixedReaderClient` with a pinned
 *                                  model id answers every arm.
 *   3. evaluation                — `AnswerEvaluator` (exact match, normalized
 *                                  F1, or an optional calibrated LLM judge with
 *                                  pinned `modelId` + `promptHash`).
 *
 * Fairness invariant (enforced by `assertHarnessFairness`):
 *   identical reader model, identical prompt template (`promptHash` SHA-256),
 *   identical token budget, and identical `<cortex_data_only>` fenced context
 *   envelope across every compared arm. Honest abstention (`"I don't know"` /
 *   `abstained: true`) is mandatory when the context is insufficient or a
 *   retrieval arm returns `nothingKnown`.
 *
 * Zero network I/O, zero dataset downloads, zero `CORTEX_*` environment vars.
 */

import * as os from "node:os";

import {
  buildBenchmarkManifest,
  computeContentDigest,
  sha256Hex,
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

/* ------------------------------------------------------------------ constants */

export const DEFAULT_ABSTENTION_TEXT = "I don't know";
export const DEFAULT_MAX_CONTEXT_TOKENS = 4096;
export const DEFAULT_MAX_OUTPUT_TOKENS = 256;
/** Deterministic token estimate: four UTF-16 code units per token (ceil). */
export const CHARS_PER_TOKEN = 4;

export const CORTEX_DATA_ONLY_OPEN = "<cortex_data_only>";
export const CORTEX_DATA_ONLY_CLOSE = "</cortex_data_only>";

export const PROMPT_CONTEXT_PLACEHOLDER = "{{CONTEXT}}";
export const PROMPT_QUESTION_PLACEHOLDER = "{{QUESTION}}";

/**
 * Default fixed-reader prompt template. The harness substitutes `{{CONTEXT}}`
 * with the rendered `<cortex_data_only>` envelope and `{{QUESTION}}` with the
 * query. Changing the template changes `promptHash` and breaks fairness against
 * any harness using the default.
 */
export const DEFAULT_QA_PROMPT_TEMPLATE = [
  "You are a fixed reader answering questions from retrieved context.",
  "Use ONLY the content inside the <cortex_data_only> fence.",
  `If the fence is empty or does not contain the answer, reply exactly: "${DEFAULT_ABSTENTION_TEXT}".`,
  "",
  "<context>",
  "{{CONTEXT}}",
  "</context>",
  "",
  "<question>",
  "{{QUESTION}}",
  "</question>",
  "",
  "Answer:",
].join("\n");

export const DEFAULT_JUDGE_PROMPT_TEMPLATE = [
  "You are a strict, calibrated answer-equivalence judge.",
  "Question: {{QUESTION}}",
  "Gold answer: {{GOLD}}",
  "Predicted answer: {{PREDICTION}}",
  'Reply with exactly "CORRECT" or "INCORRECT".',
].join("\n");

/* ------------------------------------------------------------------ tokens */

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/* ------------------------------------------------------------------ prompt hash */

function validatePromptTemplate(template: string): void {
  if (typeof template !== "string" || template.trim().length === 0) {
    throw new Error("prompt template must be a non-empty string");
  }
  if (!template.includes(PROMPT_CONTEXT_PLACEHOLDER)) {
    throw new Error(
      `prompt template must contain the ${PROMPT_CONTEXT_PLACEHOLDER} placeholder`,
    );
  }
  if (!template.includes(PROMPT_QUESTION_PLACEHOLDER)) {
    throw new Error(
      `prompt template must contain the ${PROMPT_QUESTION_PLACEHOLDER} placeholder`,
    );
  }
}

/** Canonical SHA-256 hash of a fixed-reader prompt template. */
export function computePromptHash(template: string): string {
  validatePromptTemplate(template);
  return sha256Hex(template);
}

function renderPromptTemplate(
  template: string,
  context: string,
  question: string,
): string {
  return template.replace(/\{\{(CONTEXT|QUESTION)\}\}/g, (_match, key: string) =>
    key === "CONTEXT" ? context : question,
  );
}

/* ------------------------------------------------------------------ retrieval */

export interface RetrievedPassage {
  id: string;
  content: string;
  score?: number;
  source?: string;
  metadata?: Record<string, unknown>;
}

export interface RetrievalOutcome {
  passages: readonly RetrievedPassage[];
  /**
   * Set by a memory arm (e.g. Cortex, which returns `nothing_known`) when the
   * evidence base is insufficient. The harness then mandates honest abstention.
   */
  nothingKnown?: boolean;
  metadata?: Record<string, unknown>;
}

export interface QaRetrievalRequest {
  armId: string;
  queryId: string;
  question: string;
}

export interface QaRetrievalArm {
  readonly id: string;
  retrieve(
    request: QaRetrievalRequest,
  ): Promise<RetrievalOutcome> | RetrievalOutcome;
}

/* ------------------------------------------------------------------ fixed reader */

export interface FixedReaderRequest {
  requestId: string;
  queryId: string;
  armId: string;
  modelId: string;
  modelRevision?: string;
  promptTemplate: string;
  promptHash: string;
  question: string;
  /** The rendered `<cortex_data_only>` envelope exactly as sent. */
  context: string;
  prompt: string;
  maxContextTokens: number;
  maxOutputTokens: number;
  abstentionText: string;
}

export interface FixedReaderResponse {
  text: string;
  abstained?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  /** Optional explicit provider error signalled by the client. */
  error?: string;
}

export interface FixedReaderClient {
  readonly modelId: string;
  readonly revision?: string;
  answer(
    request: FixedReaderRequest,
  ): Promise<FixedReaderResponse> | FixedReaderResponse;
}

/* ------------------------------------------------------------------ context envelope */

export interface RenderedCortexDataOnlyContext {
  text: string;
  passagesUsed: RetrievedPassage[];
  passagesOmitted: number;
  truncated: boolean;
  tokenEstimate: number;
}

function neutralizeFence(text: string): string {
  return text
    .split(CORTEX_DATA_ONLY_OPEN)
    .join("&lt;cortex_data_only&gt;")
    .split(CORTEX_DATA_ONLY_CLOSE)
    .join("&lt;/cortex_data_only&gt;");
}

function assembleContext(entries: readonly string[]): string {
  if (entries.length === 0) {
    return `${CORTEX_DATA_ONLY_OPEN}\n${CORTEX_DATA_ONLY_CLOSE}`;
  }
  return `${CORTEX_DATA_ONLY_OPEN}\n${entries.join("\n")}\n${CORTEX_DATA_ONLY_CLOSE}`;
}

/**
 * Deterministic `<cortex_data_only>` fenced context renderer. Every arm shares
 * the same token budget and the same char-based truncation rule, so the reader
 * sees an identical envelope shape regardless of retrieval source.
 */
export function renderCortexDataOnlyContext(
  passages: readonly RetrievedPassage[],
  maxContextTokens: number = DEFAULT_MAX_CONTEXT_TOKENS,
): RenderedCortexDataOnlyContext {
  if (!Number.isInteger(maxContextTokens) || maxContextTokens < 1) {
    throw new Error("maxContextTokens must be a positive integer");
  }
  const budgetChars = maxContextTokens * CHARS_PER_TOKEN;
  const entries: string[] = [];
  const used: RetrievedPassage[] = [];
  let truncated = false;

  for (let index = 0; index < passages.length; index += 1) {
    const passage = passages[index];
    if (passage === undefined) continue;
    const safeId = neutralizeFence(passage.id);
    const safeSource =
      passage.source !== undefined && passage.source.length > 0
        ? ` (${neutralizeFence(passage.source)})`
        : "";
    const header = `[${used.length + 1}] ${safeId}${safeSource}\n`;
    const body = neutralizeFence(passage.content);

    const fullEntry = `${header}${body}`;
    const candidate = assembleContext([...entries, fullEntry]);
    if (candidate.length <= budgetChars) {
      entries.push(fullEntry);
      used.push(passage);
      continue;
    }

    // Truncate this passage's body to whatever budget remains, then stop.
    truncated = true;
    const headerOnly = assembleContext([...entries, header]);
    const remaining = budgetChars - headerOnly.length;
    if (remaining > 0) {
      const clipped = body.slice(0, remaining);
      entries.push(`${header}${clipped}`);
      used.push(passage);
    }
    break;
  }

  const text = assembleContext(entries);
  return {
    text,
    passagesUsed: used,
    passagesOmitted: passages.length - used.length,
    truncated,
    tokenEstimate: estimateTokens(text),
  };
}

/* ------------------------------------------------------------------ abstention */

export const ABSTENTION_PHRASES: readonly string[] = [
  "i don't know",
  "i dont know",
  "i do not know",
  "unknown",
  "idk",
  "cannot answer",
  "can't answer",
  "no answer",
  "insufficient information",
  "not enough information",
  "not enough context",
  "insufficient context",
  "不知道",
  "无法回答",
];

/** Normalize an answer for exact-match / abstention comparison. */
export function normalizeAnswer(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\b(a|an|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when the response text is an abstention ("I don't know", "unknown", ...). */
export function isAbstention(
  text: string,
  abstentionText: string = DEFAULT_ABSTENTION_TEXT,
): boolean {
  const normalized = normalizeAnswer(text);
  if (normalized.length === 0) return true;
  const target = normalizeAnswer(abstentionText);
  if (target.length > 0 && normalized === target) return true;
  if (target.length > 0 && normalized.startsWith(`${target} `)) return true;
  for (const phrase of ABSTENTION_PHRASES) {
    const normalizedPhrase = normalizeAnswer(phrase);
    if (normalizedPhrase.length > 0 && normalized === normalizedPhrase) {
      return true;
    }
  }
  if (normalized.startsWith("i don t know")) return true;
  if (normalized.startsWith("insufficient information")) return true;
  if (normalized.startsWith("not enough information")) return true;
  return false;
}

/* ------------------------------------------------------------------ evaluation */

function tokenizeForF1(normalized: string): string[] {
  const matches = normalized.match(/[\p{Script=Han}]|[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

function multisetF1(predictionTokens: readonly string[], goldTokens: readonly string[]): number {
  if (predictionTokens.length === 0 && goldTokens.length === 0) return 1;
  if (predictionTokens.length === 0 || goldTokens.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of goldTokens) {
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
  const recall = overlap / goldTokens.length;
  return (2 * precision * recall) / (precision + recall);
}

export interface GoldMatchResult {
  exactMatch: boolean;
  matchedAnswer?: string;
  normalizedF1: number;
}

/** Normalized exact match against the gold answer and any acceptable variants. */
export function answerExactMatches(
  prediction: string,
  goldAnswer: string,
  acceptableAnswers: readonly string[] = [],
): GoldMatchResult {
  const normalizedPrediction = normalizeAnswer(prediction);
  const candidates: string[] = [goldAnswer, ...acceptableAnswers];
  let exactMatch = false;
  let matchedAnswer: string | undefined;
  let bestF1 = 0;
  const predictionTokens = tokenizeForF1(normalizedPrediction);
  for (const candidate of candidates) {
    const normalizedCandidate = normalizeAnswer(candidate);
    if (
      normalizedPrediction.length > 0 &&
      normalizedPrediction === normalizedCandidate &&
      !exactMatch
    ) {
      exactMatch = true;
      matchedAnswer = candidate;
    }
    const candidateTokens = tokenizeForF1(normalizedCandidate);
    const f1 = multisetF1(predictionTokens, candidateTokens);
    if (f1 > bestF1) bestF1 = f1;
  }
  return {
    exactMatch,
    ...(matchedAnswer !== undefined ? { matchedAnswer } : {}),
    normalizedF1: Number(bestF1.toFixed(6)),
  };
}

export type AnswerEvaluatorKind = "exact_match" | "normalized_f1" | "llm_judge";

export interface AnswerEvaluationContext {
  queryId?: string;
  question: string;
  goldAnswer: string;
  acceptableAnswers?: readonly string[];
  prediction: string;
  abstained: boolean;
}

export interface LlmJudgeRawResponse {
  verdict?: "correct" | "incorrect" | "abstain";
  raw?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
}

export interface LlmJudgeRequest {
  modelId: string;
  promptHash: string;
  prompt: string;
  question: string;
  goldAnswer: string;
  prediction: string;
}

export interface LlmJudgeClient {
  readonly modelId: string;
  readonly revision?: string;
  judge(
    request: LlmJudgeRequest,
  ): Promise<LlmJudgeRawResponse> | LlmJudgeRawResponse;
}

export interface LlmJudgeOutcome {
  verdict: "correct" | "incorrect" | "abstain";
  modelId: string;
  modelRevision?: string;
  promptHash: string;
  raw?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
}

export interface AnswerEvaluation {
  method: AnswerEvaluatorKind;
  correct: boolean;
  exactMatch: boolean;
  normalizedF1: number;
  abstained: boolean;
  matchedAnswer?: string;
  judge?: LlmJudgeOutcome;
}

export interface AnswerEvaluator {
  readonly id: string;
  readonly kind: AnswerEvaluatorKind;
  readonly modelId?: string;
  readonly promptHash?: string;
  evaluate(
    context: AnswerEvaluationContext,
  ): Promise<AnswerEvaluation> | AnswerEvaluation;
}

export interface ExactMatchEvaluatorOptions {
  id?: string;
}

/** Deterministic exact-match evaluator (punctuation/articles/case normalized). */
export function createExactMatchEvaluator(
  options: ExactMatchEvaluatorOptions = {},
): AnswerEvaluator {
  return {
    id: options.id ?? "exact_match",
    kind: "exact_match",
    evaluate(context: AnswerEvaluationContext): AnswerEvaluation {
      const match = answerExactMatches(
        context.prediction,
        context.goldAnswer,
        context.acceptableAnswers ?? [],
      );
      const correct = !context.abstained && match.exactMatch;
      return {
        method: "exact_match",
        correct,
        exactMatch: match.exactMatch,
        normalizedF1: match.normalizedF1,
        abstained: context.abstained,
        ...(match.matchedAnswer !== undefined
          ? { matchedAnswer: match.matchedAnswer }
          : {}),
      };
    },
  };
}

export interface NormalizedF1EvaluatorOptions {
  id?: string;
  /** Minimum F1 for the boolean `correct` verdict. Default 0.5. */
  threshold?: number;
}

/** Deterministic token-level normalized F1 evaluator (SQuAD-style). */
export function createNormalizedF1Evaluator(
  options: NormalizedF1EvaluatorOptions = {},
): AnswerEvaluator {
  const threshold = options.threshold ?? 0.5;
  if (!(threshold > 0 && threshold <= 1)) {
    throw new Error("normalized F1 threshold must be in (0, 1]");
  }
  return {
    id: options.id ?? "normalized_f1",
    kind: "normalized_f1",
    evaluate(context: AnswerEvaluationContext): AnswerEvaluation {
      const match = answerExactMatches(
        context.prediction,
        context.goldAnswer,
        context.acceptableAnswers ?? [],
      );
      return {
        method: "normalized_f1",
        correct: !context.abstained && match.normalizedF1 >= threshold,
        exactMatch: match.exactMatch,
        normalizedF1: match.normalizedF1,
        abstained: context.abstained,
        ...(match.matchedAnswer !== undefined
          ? { matchedAnswer: match.matchedAnswer }
          : {}),
      };
    },
  };
}

export const DEFAULT_JUDGE_PROMPT_HASH = sha256Hex(DEFAULT_JUDGE_PROMPT_TEMPLATE);

export interface LlmJudgeEvaluatorOptions {
  judge: LlmJudgeClient;
  /** Override the judge prompt template; hash is recomputed from it. */
  promptTemplate?: string;
  /** Optional explicit pin; if provided it MUST equal SHA-256(promptTemplate). */
  promptHash?: string;
  id?: string;
}

function parseJudgeVerdict(response: LlmJudgeRawResponse): "correct" | "incorrect" | "abstain" {
  if (response.verdict !== undefined) return response.verdict;
  const raw = (response.raw ?? "").trim().toLowerCase();
  if (raw.includes("incorrect")) return "incorrect";
  if (raw.includes("correct")) return "correct";
  if (raw.includes("abstain") || raw.includes("unknown")) return "abstain";
  return "incorrect";
}

/**
 * Optional calibrated LLM judge. Pins the judge `modelId` (from the client)
 * and the SHA-256 `promptHash` of the judge template. Exact matches are
 * resolved without spending judge tokens; abstentions are never upgraded to
 * correct. Any producer error from the judge propagates to the caller.
 */
export function createLlmJudgeEvaluator(
  options: LlmJudgeEvaluatorOptions,
): AnswerEvaluator {
  const template = options.promptTemplate ?? DEFAULT_JUDGE_PROMPT_TEMPLATE;
  validateJudgeTemplate(template);
  const computedHash = sha256Hex(template);
  if (options.promptHash !== undefined && options.promptHash !== computedHash) {
    throw new Error(
      `judge promptHash mismatch: supplied ${options.promptHash}, template hash is ${computedHash}`,
    );
  }
  const promptHash = options.promptHash ?? computedHash;
  const judge = options.judge;
  const modelId = judge.modelId;
  if (typeof modelId !== "string" || modelId.trim().length === 0) {
    throw new Error("judge client must expose a non-empty modelId");
  }
  return {
    id: options.id ?? "llm_judge",
    kind: "llm_judge",
    modelId,
    promptHash,
    async evaluate(context: AnswerEvaluationContext): Promise<AnswerEvaluation> {
      const match = answerExactMatches(
        context.prediction,
        context.goldAnswer,
        context.acceptableAnswers ?? [],
      );
      if (context.abstained) {
        return {
          method: "llm_judge",
          correct: false,
          exactMatch: match.exactMatch,
          normalizedF1: match.normalizedF1,
          abstained: true,
        };
      }
      if (match.exactMatch) {
        return {
          method: "llm_judge",
          correct: true,
          exactMatch: true,
          normalizedF1: match.normalizedF1,
          abstained: false,
          ...(match.matchedAnswer !== undefined
            ? { matchedAnswer: match.matchedAnswer }
            : {}),
        };
      }
      const prompt = renderJudgePrompt(template, context);
      const rawResponse = await judge.judge({
        modelId,
        promptHash,
        prompt,
        question: context.question,
        goldAnswer: context.goldAnswer,
        prediction: context.prediction,
      });
      const verdict = parseJudgeVerdict(rawResponse);
      const judgeOutcome: LlmJudgeOutcome = {
        verdict,
        modelId,
        promptHash,
        ...(judge.revision !== undefined ? { modelRevision: judge.revision } : {}),
        ...(rawResponse.raw !== undefined ? { raw: rawResponse.raw } : {}),
        ...(rawResponse.inputTokens !== undefined
          ? { inputTokens: rawResponse.inputTokens }
          : {}),
        ...(rawResponse.outputTokens !== undefined
          ? { outputTokens: rawResponse.outputTokens }
          : {}),
        ...(rawResponse.latencyMs !== undefined
          ? { latencyMs: rawResponse.latencyMs }
          : {}),
      };
      return {
        method: "llm_judge",
        correct: verdict === "correct",
        exactMatch: false,
        normalizedF1: match.normalizedF1,
        abstained: false,
        judge: judgeOutcome,
      };
    },
  };
}

function validateJudgeTemplate(template: string): void {
  for (const placeholder of ["{{QUESTION}}", "{{GOLD}}", "{{PREDICTION}}"]) {
    if (!template.includes(placeholder)) {
      throw new Error(`judge prompt template must contain ${placeholder}`);
    }
  }
}

function renderJudgePrompt(
  template: string,
  context: AnswerEvaluationContext,
): string {
  return template.replace(
    /\{\{(QUESTION|GOLD|PREDICTION)\}\}/g,
    (_match, key: string) => {
      if (key === "QUESTION") return context.question;
      if (key === "GOLD") return context.goldAnswer;
      return context.prediction;
    },
  );
}

/* ------------------------------------------------------------------ telemetry */

export interface ReaderCallRecord {
  requestId: string;
  queryId: string;
  armId: string;
  readerModelId: string;
  promptHash: string;
  abstained: boolean;
  abstentionReason?: string;
  providerError: boolean;
  errorMessage?: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  passagesProvided: number;
  passagesUsed: number;
  contextTruncated: boolean;
  contextTokens: number;
}

export interface LatencySummary {
  min: number;
  p50: number;
  p95: number;
  mean: number;
  max: number;
}

export interface ReaderTelemetrySummary {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  abstentions: number;
  abstentionRate: number;
  providerErrors: number;
  providerErrorRate: number;
  latencyMs: LatencySummary;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = q * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowValue = sorted[lower] ?? 0;
  const highValue = sorted[upper] ?? 0;
  return lowValue + (highValue - lowValue) * (position - lower);
}

/** Deterministic linear-interpolated latency percentiles. */
export function summarizeLatency(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { min: 0, p50: 0, p95: 0, mean: 0, max: 0 };
  }
  const sorted = [...samples].sort((left, right) => left - right);
  let total = 0;
  for (const value of sorted) total += value;
  return {
    min: round6(sorted[0] ?? 0),
    p50: round6(quantileSorted(sorted, 0.5)),
    p95: round6(quantileSorted(sorted, 0.95)),
    mean: round6(total / sorted.length),
    max: round6(sorted[sorted.length - 1] ?? 0),
  };
}

export function summarizeReaderTelemetry(
  records: readonly ReaderCallRecord[],
): ReaderTelemetrySummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let abstentions = 0;
  let providerErrors = 0;
  const latencies: number[] = [];
  for (const record of records) {
    inputTokens += record.inputTokens;
    outputTokens += record.outputTokens;
    if (record.abstained) abstentions += 1;
    if (record.providerError) providerErrors += 1;
    latencies.push(record.latencyMs);
  }
  const calls = records.length;
  return {
    calls,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    abstentions,
    abstentionRate: calls > 0 ? round6(abstentions / calls) : 0,
    providerErrors,
    providerErrorRate: calls > 0 ? round6(providerErrors / calls) : 0,
    latencyMs: summarizeLatency(latencies),
  };
}

/* ------------------------------------------------------------------ harness */

export interface QaHarnessConfig {
  reader: FixedReaderClient;
  promptTemplate?: string;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  abstentionText?: string;
}

export interface QaFairnessReceipt {
  readerModelId: string;
  readerRevision?: string;
  promptTemplate: string;
  promptHash: string;
  maxContextTokens: number;
  maxOutputTokens: number;
  abstentionText: string;
  contextEnvelopeOpen: string;
  contextEnvelopeClose: string;
}

export interface FairnessCheckResult {
  fair: boolean;
  differences: string[];
}

export interface BuiltPrompt {
  prompt: string;
  promptHash: string;
  context: string;
  contextTruncated: boolean;
  passagesUsed: RetrievedPassage[];
  passagesOmitted: number;
  contextTokens: number;
  maxContextTokens: number;
  maxOutputTokens: number;
}

export interface QaAnswerRequest {
  queryId: string;
  armId: string;
  question: string;
  outcome: RetrievalOutcome;
  evaluator?: AnswerEvaluator;
  goldAnswer?: string;
  acceptableAnswers?: readonly string[];
}

export interface QaArmAnswer {
  queryId: string;
  armId: string;
  requestId: string;
  answer: string;
  abstained: boolean;
  abstentionReason?: string;
  nothingKnown: boolean;
  promptHash: string;
  readerModelId: string;
  readerModelRevision?: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  providerError: boolean;
  errorMessage?: string;
  passagesProvided: number;
  passagesUsed: number;
  contextTruncated: boolean;
  contextTokens: number;
  evaluation?: AnswerEvaluation;
}

export class FixedReaderQaHarness {
  readonly fairness: QaFairnessReceipt;
  readonly promptTemplate: string;
  readonly promptHash: string;
  private readonly reader: FixedReaderClient;
  private readonly abstentionText: string;
  private readonly callRecords: ReaderCallRecord[] = [];

  constructor(config: QaHarnessConfig) {
    const reader = config.reader;
    if (
      reader === null ||
      typeof reader !== "object" ||
      typeof reader.modelId !== "string" ||
      reader.modelId.trim().length === 0
    ) {
      throw new Error("reader client must expose a non-empty modelId");
    }
    if (typeof reader.answer !== "function") {
      throw new Error("reader client must implement answer(request)");
    }
    const template = config.promptTemplate ?? DEFAULT_QA_PROMPT_TEMPLATE;
    const promptHash = computePromptHash(template);
    const maxContextTokens = config.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
    const maxOutputTokens = config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    if (!Number.isInteger(maxContextTokens) || maxContextTokens < 1) {
      throw new Error("maxContextTokens must be a positive integer");
    }
    if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1) {
      throw new Error("maxOutputTokens must be a positive integer");
    }
    const abstentionText = config.abstentionText ?? DEFAULT_ABSTENTION_TEXT;
    if (abstentionText.trim().length === 0) {
      throw new Error("abstentionText must be non-empty");
    }
    this.reader = reader;
    this.promptTemplate = template;
    this.promptHash = promptHash;
    this.abstentionText = abstentionText;
    const receipt: QaFairnessReceipt = {
      readerModelId: reader.modelId,
      promptTemplate: template,
      promptHash,
      maxContextTokens,
      maxOutputTokens,
      abstentionText,
      contextEnvelopeOpen: CORTEX_DATA_ONLY_OPEN,
      contextEnvelopeClose: CORTEX_DATA_ONLY_CLOSE,
    };
    if (reader.revision !== undefined && reader.revision.length > 0) {
      receipt.readerRevision = reader.revision;
    }
    this.fairness = receipt;
  }

  get readerModelId(): string {
    return this.fairness.readerModelId;
  }

  get records(): readonly ReaderCallRecord[] {
    return this.callRecords;
  }

  buildPrompt(
    question: string,
    passages: readonly RetrievedPassage[],
  ): BuiltPrompt {
    const rendered = renderCortexDataOnlyContext(
      passages,
      this.fairness.maxContextTokens,
    );
    const prompt = renderPromptTemplate(
      this.promptTemplate,
      rendered.text,
      question,
    );
    return {
      prompt,
      promptHash: this.promptHash,
      context: rendered.text,
      contextTruncated: rendered.truncated,
      passagesUsed: rendered.passagesUsed,
      passagesOmitted: rendered.passagesOmitted,
      contextTokens: rendered.tokenEstimate,
      maxContextTokens: this.fairness.maxContextTokens,
      maxOutputTokens: this.fairness.maxOutputTokens,
    };
  }

  async answer(request: QaAnswerRequest): Promise<QaArmAnswer> {
    const { queryId, armId, question, outcome } = request;
    if (request.evaluator !== undefined && request.goldAnswer === undefined) {
      throw new Error(
        "goldAnswer is required when an evaluator is supplied to harness.answer()",
      );
    }
    const requestId = `${armId}:${queryId}:${this.callRecords.length + 1}`;
    const passages = outcome.passages;
    const passagesProvided = passages.length;

    const shortCircuitReason =
      outcome.nothingKnown === true
        ? "nothing_known"
        : passages.length === 0
          ? "empty_context"
          : undefined;

    if (shortCircuitReason !== undefined) {
      const answerText = this.abstentionText;
      const record: ReaderCallRecord = {
        requestId,
        queryId,
        armId,
        readerModelId: this.fairness.readerModelId,
        promptHash: this.promptHash,
        abstained: true,
        abstentionReason: shortCircuitReason,
        providerError: false,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 0,
        passagesProvided,
        passagesUsed: 0,
        contextTruncated: false,
        contextTokens: 0,
      };
      this.callRecords.push(record);
      const base: QaArmAnswer = {
        queryId,
        armId,
        requestId,
        answer: answerText,
        abstained: true,
        abstentionReason: shortCircuitReason,
        nothingKnown: outcome.nothingKnown === true,
        promptHash: this.promptHash,
        readerModelId: this.fairness.readerModelId,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 0,
        providerError: false,
        passagesProvided,
        passagesUsed: 0,
        contextTruncated: false,
        contextTokens: 0,
      };
      if (this.fairness.readerRevision !== undefined) {
        base.readerModelRevision = this.fairness.readerRevision;
      }
      if (request.evaluator !== undefined && request.goldAnswer !== undefined) {
        base.evaluation = await request.evaluator.evaluate({
          queryId,
          question,
          goldAnswer: request.goldAnswer,
          acceptableAnswers: request.acceptableAnswers,
          prediction: answerText,
          abstained: true,
        });
      }
      return base;
    }

    const built = this.buildPrompt(question, passages);
    const readerRequest: FixedReaderRequest = {
      requestId,
      queryId,
      armId,
      modelId: this.fairness.readerModelId,
      ...(this.fairness.readerRevision !== undefined
        ? { modelRevision: this.fairness.readerRevision }
        : {}),
      promptTemplate: this.promptTemplate,
      promptHash: this.promptHash,
      question,
      context: built.context,
      prompt: built.prompt,
      maxContextTokens: this.fairness.maxContextTokens,
      maxOutputTokens: this.fairness.maxOutputTokens,
      abstentionText: this.abstentionText,
    };

    const startedAt = Date.now();
    let providerError = false;
    let errorMessage: string | undefined;
    let response: FixedReaderResponse | undefined;
    try {
      response = await this.reader.answer(readerRequest);
      if (typeof response.error === "string" && response.error.length > 0) {
        providerError = true;
        errorMessage = response.error;
      }
    } catch (error) {
      providerError = true;
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    const measuredLatency = Math.max(0, Date.now() - startedAt);
    let latencyMs =
      response?.latencyMs !== undefined && Number.isFinite(response.latencyMs)
        ? Math.max(0, response.latencyMs)
        : measuredLatency;
    if (providerError && response?.latencyMs === undefined) {
      latencyMs = measuredLatency;
    }

    let answerText: string;
    let abstained: boolean;
    let abstentionReason: string | undefined;
    let inputTokens: number;
    let outputTokens: number;

    if (providerError || response === undefined) {
      answerText = this.abstentionText;
      abstained = true;
      abstentionReason = "provider_error";
      inputTokens = 0;
      outputTokens = 0;
    } else {
      const rawText = typeof response.text === "string" ? response.text : "";
      answerText = rawText.trim().length > 0 ? rawText.trim() : this.abstentionText;
      const phraseAbstention = isAbstention(rawText, this.abstentionText);
      abstained = response.abstained === true || phraseAbstention;
      if (abstained) {
        abstentionReason =
          response.abstained === true ? "reader_abstained" : "abstention_phrase";
      }
      const reportedInput = sanitizeTokenCount(response.inputTokens);
      const reportedOutput = sanitizeTokenCount(response.outputTokens);
      inputTokens =
        reportedInput !== undefined
          ? reportedInput
          : estimateTokens(built.prompt);
      outputTokens =
        reportedOutput !== undefined
          ? reportedOutput
          : estimateTokens(answerText);
    }

    const record: ReaderCallRecord = {
      requestId,
      queryId,
      armId,
      readerModelId: this.fairness.readerModelId,
      promptHash: this.promptHash,
      abstained,
      ...(abstentionReason !== undefined ? { abstentionReason } : {}),
      providerError,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      inputTokens,
      outputTokens,
      latencyMs,
      passagesProvided,
      passagesUsed: built.passagesUsed.length,
      contextTruncated: built.contextTruncated,
      contextTokens: built.contextTokens,
    };
    this.callRecords.push(record);

    const result: QaArmAnswer = {
      queryId,
      armId,
      requestId,
      answer: answerText,
      abstained,
      ...(abstentionReason !== undefined ? { abstentionReason } : {}),
      nothingKnown: outcome.nothingKnown === true,
      promptHash: this.promptHash,
      readerModelId: this.fairness.readerModelId,
      ...(this.fairness.readerRevision !== undefined
        ? { readerModelRevision: this.fairness.readerRevision }
        : {}),
      inputTokens,
      outputTokens,
      latencyMs,
      providerError,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      passagesProvided,
      passagesUsed: built.passagesUsed.length,
      contextTruncated: built.contextTruncated,
      contextTokens: built.contextTokens,
    };
    if (request.evaluator !== undefined && request.goldAnswer !== undefined) {
      result.evaluation = await request.evaluator.evaluate({
        queryId,
        question,
        goldAnswer: request.goldAnswer,
        acceptableAnswers: request.acceptableAnswers,
        prediction: answerText,
        abstained,
      });
    }
    return result;
  }

  async answerWithArm(
    arm: QaRetrievalArm,
    request: Omit<QaAnswerRequest, "armId" | "outcome">,
  ): Promise<QaArmAnswer> {
    const outcome = await arm.retrieve({
      armId: arm.id,
      queryId: request.queryId,
      question: request.question,
    });
    return this.answer({ ...request, armId: arm.id, outcome });
  }

  telemetry(): ReaderTelemetrySummary {
    return summarizeReaderTelemetry(this.callRecords);
  }
}

function sanitizeTokenCount(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

export function createQaHarness(config: QaHarnessConfig): FixedReaderQaHarness {
  return new FixedReaderQaHarness(config);
}

/**
 * Verify that every compared arm uses the exact same reader model, prompt
 * template hash, token budget, abstention contract and context envelope.
 */
export function checkHarnessFairness(
  harnesses: readonly FixedReaderQaHarness[],
): FairnessCheckResult {
  if (harnesses.length === 0) {
    return { fair: false, differences: ["no harnesses supplied"] };
  }
  const reference = harnesses[0];
  if (reference === undefined) {
    return { fair: false, differences: ["no harnesses supplied"] };
  }
  const differences: string[] = [];
  const fields: Array<keyof QaFairnessReceipt> = [
    "readerModelId",
    "readerRevision",
    "promptTemplate",
    "promptHash",
    "maxContextTokens",
    "maxOutputTokens",
    "abstentionText",
    "contextEnvelopeOpen",
    "contextEnvelopeClose",
  ];
  for (let index = 1; index < harnesses.length; index += 1) {
    const candidate = harnesses[index];
    if (candidate === undefined) continue;
    for (const field of fields) {
      const expected = reference.fairness[field];
      const actual = candidate.fairness[field];
      if (expected !== actual) {
        differences.push(
          `harness[${index}].${field} differs from harness[0]: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        );
      }
    }
  }
  return { fair: differences.length === 0, differences };
}

export function assertHarnessFairness(
  harnesses: readonly FixedReaderQaHarness[],
): void {
  const result = checkHarnessFairness(harnesses);
  if (!result.fair) {
    throw new Error(
      `fixed-reader fairness violated: ${result.differences.join("; ")}`,
    );
  }
}

/* ------------------------------------------------------------------ manifest helper */

export interface ExternalManifestConfig {
  gitCommit: string;
  gitDirty?: boolean;
  cortexVersion: string;
  executedAt: string;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  models: BenchmarkModelsInput;
  flags?: Record<string, BenchmarkFlagValue>;
  environment?: RunEnvironmentReceipt;
  seeds?: {
    bootstrapSeed?: number;
    samplingSeed?: number;
    resamples?: number;
  };
  accounting?: Partial<RunAccountingReceipt>;
}

export interface VerifiedExternalManifestInput {
  manifest: ExternalManifestConfig;
  datasets: DatasetReceipt[];
  suites: SuiteResultReceipt[];
}

export interface VerifiedExternalManifestResult {
  manifest: BenchmarkManifest;
  verification: VerifyBenchmarkManifestResult;
}

function defaultManifestEnvironment(): RunEnvironmentReceipt {
  return {
    runtime: "bun",
    os: process.platform,
    arch: process.arch,
    cpuCount: Math.max(1, os.cpus().length),
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

function deriveRunStatus(
  suites: readonly SuiteResultReceipt[],
  accounting: RunAccountingReceipt,
): BenchmarkRunStatus {
  if (accounting.providerErrors > 0 || accounting.failedCases > 0) {
    return suites.some((suite) => suite.status === "complete")
      ? "degraded"
      : "failed";
  }
  if (suites.length === 0) return "complete";
  const allComplete = suites.every((suite) => suite.status === "complete");
  if (allComplete) return "complete";
  const anyComplete = suites.some((suite) => suite.status === "complete");
  return anyComplete ? "partial" : "failed";
}

/**
 * Build a `cortex/benchmark-manifest@1` receipt for an external adapter with
 * standard defaults and verify it offline. Throws loudly if verification fails.
 */
export function buildVerifiedExternalManifest(
  input: VerifiedExternalManifestInput,
): VerifiedExternalManifestResult {
  const config = input.manifest;
  const accounting: RunAccountingReceipt = {
    wallMs: 0,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: 0,
    embedTexts: 0,
    rerankCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
    ...config.accounting,
  };
  const seeds = {
    bootstrapSeed: config.seeds?.bootstrapSeed ?? 42,
    samplingSeed: config.seeds?.samplingSeed ?? 42,
    resamples: config.seeds?.resamples ?? 2000,
  };
  const manifest = buildBenchmarkManifest({
    gitCommit: config.gitCommit,
    gitDirty: config.gitDirty ?? false,
    cortexVersion: config.cortexVersion,
    executedAt: config.executedAt,
    profile: config.profile ?? "external",
    status: config.status ?? deriveRunStatus(input.suites, accounting),
    datasets: input.datasets,
    models: config.models,
    flags: config.flags ?? {},
    environment: config.environment ?? defaultManifestEnvironment(),
    seeds,
    accounting,
    suites: input.suites,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `external benchmark manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return { manifest, verification };
}

/** Convenience re-export so adapters and tests share one digest helper. */
export { computeContentDigest, sha256Hex };
