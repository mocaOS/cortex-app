/**
 * Wave 63 — LongMemEval-S fixed-reader QA, retrieval decomposition, shard
 * provenance and packet-vs-raw ablation harness.
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4 and
 * docs/v2/25-ADAPTIVE-LEARNING-AND-UNIVERSAL-AGENT-MEMORY.md §3.
 *
 * Hard invariants implemented here:
 *   - Retrieval is decomposed instead of blended:
 *       * macro `sessionRecallAt5` (unweighted per-question-type mean),
 *       * micro gold-slot `recallAt5` (sum of unique gold slots in top 5 /
 *         sum of required gold slots),
 *       * `allGoldSupportAt5` = 1 iff ALL required gold sessions are in top 5,
 *       * `anyGoldSupportAt5` = 1 iff at least one required gold session is in
 *         top 5,
 *       * per-question-type breakdown for every official type.
 *     `_abs` questions never enter a retrieval denominator.
 *   - Strict empty-retrieval `_abs` abstention (`retrievedSessionIds.length ===
 *     0`) is reported separately from reader abstention; the cross-tab is
 *     explicit and neither replaces the other.
 *   - `mergeLongMemEvalShards()` recomputes total sessions, sorted full query
 *     IDs and the full-dataset `splitHash` from all items; shard-0 metadata is
 *     never copied as merged provenance.
 *   - `calibrateJudge()` enforces >= 30 human-pass + >= 30 human-fail cases,
 *     TPR >= 0.90, TNR >= 0.85 and order-swap pass-rate delta < 3 pp. A fixed
 *     reader run refuses an uncalibrated or identity-mismatched judge.
 *   - `runFixedReaderQa()` and `runPacketVsRawAblation()` score retrieved
 *     citation-complete evidence packets versus raw unlabelled passages at an
 *     identical all-in serialized 4,096-token prompt budget with the same
 *     reader, judge, prompt template and retrieval ranking.
 *
 * Zero network I/O, zero environment reads, zero timestamps except an explicit
 * `executedAt` option (or a final ISO stamp on the returned record).
 */

import { basename } from "node:path";

import {
  DEFAULT_QA_PROMPT_TEMPLATE,
  CORTEX_DATA_ONLY_CLOSE,
  CORTEX_DATA_ONLY_OPEN,
  estimateTokens,
  isAbstention as isHarnessAbstention,
} from "./qa-harness.ts";
import {
  LONG_MEM_EVAL_QUESTION_TYPES,
  assertNoMixedLongMemEvalSources,
  assertPinnedLongMemEvalSource,
  isAbstentionAnswer,
  type AnswerJudge,
  type AnswerJudgeRequest,
  type AnswerReaderReply,
  type LongMemEvalQuestionType,
  type LongMemEvalSession,
  type LongMemEvalVariant,
  type PreparedLongMemEvalDataset,
  type PreparedLongMemEvalItem,
  type RetrievedSessionContext,
} from "./longmemeval.ts";
import { canonicalJson, sha256Hex } from "../../credibility/src/manifest.ts";
import {
  lowSampleWarning,
  meanBootstrapCi95,
  pairedContinuousCompare,
  wilsonCi95,
  type BootstrapResult,
  type PairedContinuousResult,
} from "../../credibility/src/stats.ts";

/* ------------------------------------------------------------------ constants */

export const P63_LME_QA_SCHEMA = "cortex/lme-qa@1" as const;
export const P63_LME_QA_ABLATION_SCHEMA = "cortex/lme-qa-ablation@1" as const;
export const JUDGE_CALIBRATION_SCHEMA = "cortex/judge-calibration@1" as const;

export const DEFAULT_LME_QA_MAX_TOKENS = 4096;
export const LME_QA_K = 5 as const;

export const MIN_JUDGE_CALIBRATION_PASS_CASES = 30;
export const MIN_JUDGE_CALIBRATION_FAIL_CASES = 30;
export const MIN_JUDGE_TPR = 0.90;
export const MIN_JUDGE_TNR = 0.85;
/** Order-swap pass-rate difference is a fraction; 0.03 == 3 percentage points. */
export const MAX_JUDGE_ORDER_SWAP_DELTA = 0.03;
export const MAX_JUDGE_ORDER_SWAP_DELTA_PP = 3;

export const DEFAULT_LME_QA_PROMPT_TEMPLATE = DEFAULT_QA_PROMPT_TEMPLATE;

const EPSILON = 1e-12;

/* ------------------------------------------------------------------ helpers */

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

function summarizeBootstrap(
  values: readonly number[],
  seed: number,
  resamples: number,
): BootstrapResult {
  if (values.length === 0) {
    return { n: 0, mean: 0, ci95: [0, 0], seed, resamples, lowSampleWarning: true };
  }
  return meanBootstrapCi95(values, { seed, resamples });
}

/* ------------------------------------------------------------------ dataset input */

export type LongMemEvalQaDatasetInput =
  | PreparedLongMemEvalDataset
  | { items: readonly PreparedLongMemEvalItem[] }
  | readonly PreparedLongMemEvalItem[];

interface NormalizedQaDataset {
  items: PreparedLongMemEvalItem[];
  variant?: LongMemEvalVariant;
  sourceFile?: string;
  contentSha256?: string;
  splitHash?: string;
}

function normalizeQaDataset(input: LongMemEvalQaDatasetInput): NormalizedQaDataset {
  let rawItems: readonly PreparedLongMemEvalItem[];
  let variant: LongMemEvalVariant | undefined;
  let sourceFile: string | undefined;
  let contentSha256: string | undefined;
  let splitHash: string | undefined;

  if (Array.isArray(input)) {
    rawItems = input as readonly PreparedLongMemEvalItem[];
  } else if (
    isRecord(input) &&
    Array.isArray((input as unknown as Record<string, unknown>).items)
  ) {
    const record = input as unknown as Record<string, unknown>;
    rawItems = record.items as readonly PreparedLongMemEvalItem[];
    if (typeof record.variant === "string") variant = record.variant as LongMemEvalVariant;
    if (typeof record.sourceFile === "string") sourceFile = record.sourceFile;
    if (typeof record.contentSha256 === "string") contentSha256 = record.contentSha256;
    if (typeof record.splitHash === "string") splitHash = record.splitHash;
  } else {
    throw new Error("LongMemEval QA input must be prepared items or a dataset with an items array");
  }

  if (rawItems.length === 0) {
    throw new Error("LongMemEval QA dataset contains zero items");
  }

  const seen = new Set<string>();
  const items: PreparedLongMemEvalItem[] = [];
  for (const item of rawItems) {
    if (!isRecord(item)) throw new Error("LongMemEval QA item must be an object");
    const questionId = item.questionId;
    if (typeof questionId !== "string" || questionId.trim().length === 0) {
      throw new Error("LongMemEval QA item is missing a non-empty questionId");
    }
    if (seen.has(questionId)) {
      throw new Error(`LongMemEval QA dataset contains duplicate questionId ${questionId}`);
    }
    seen.add(questionId);
    if (!Array.isArray(item.sessions)) {
      throw new Error(`LongMemEval QA item ${questionId} is missing a sessions array`);
    }
    items.push(item as PreparedLongMemEvalItem);
  }

  return {
    items,
    ...(variant !== undefined ? { variant } : {}),
    ...(sourceFile !== undefined ? { sourceFile } : {}),
    ...(contentSha256 !== undefined ? { contentSha256 } : {}),
    ...(splitHash !== undefined ? { splitHash } : {}),
  };
}

/* ------------------------------------------------------------------ retrieval input */

export interface P63RetrievedPassage {
  sessionId: string;
  content?: string;
  dateStr?: string;
  score?: number;
}

export type P63RetrievalEntry = string | P63RetrievedPassage;

export interface P63RetrievalRecord {
  questionId: string;
  retrievedSessionIds?: readonly string[];
  passages?: readonly P63RetrievedPassage[];
  retrieved?: readonly P63RetrievalEntry[];
  readerAbstained?: boolean;
}

export type P63RetrievalSource =
  | ReadonlyMap<string, readonly P63RetrievalEntry[]>
  | Readonly<Record<string, readonly P63RetrievalEntry[]>>
  | readonly P63RetrievalRecord[];

/** Label-free item projection handed to retrieval resolvers and readers. */
export interface P63BlindLongMemEvalQuery {
  questionId: string;
  question: string;
  questionDate: string;
  sessions: LongMemEvalSession[];
}

/** Blind reader input: label-free query projection plus rendered context. */
export interface P63BlindReaderInput extends P63BlindLongMemEvalQuery {
  retrievedSessions: RetrievedSessionContext[];
  prompt: string;
  context: string;
  promptTemplate: string;
  promptHash: string;
  contextTokens: number;
  serializedPromptTokens: number;
  maxTokens: number;
}

function stripHasAnswerFlags(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripHasAnswerFlags);
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "has_answer") continue;
      copy[key] = stripHasAnswerFlags(entry);
    }
    return copy;
  }
  return value;
}

function sanitizeBlindSession(session: LongMemEvalSession): LongMemEvalSession {
  const record = session as unknown as Record<string, unknown>;
  const metadataRaw = isRecord(record.metadata) ? record.metadata : {};
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";
  const sessionIndex = typeof record.sessionIndex === "number" ? record.sessionIndex : 0;
  const dateStr = typeof record.dateStr === "string" ? record.dateStr : "";
  return {
    sessionId,
    sessionIndex,
    dateStr,
    validAt: typeof record.validAt === "number" ? record.validAt : 0,
    content: typeof record.content === "string" ? record.content : "",
    metadata: {
      itemId: typeof metadataRaw.itemId === "string" ? metadataRaw.itemId : "",
      sessionId: typeof metadataRaw.sessionId === "string" ? metadataRaw.sessionId : sessionId,
      dateStr: typeof metadataRaw.dateStr === "string" ? metadataRaw.dateStr : dateStr,
      sessionIndex:
        typeof metadataRaw.sessionIndex === "number" ? metadataRaw.sessionIndex : sessionIndex,
    },
  };
}

function buildBlindLongMemEvalQuery(
  item: PreparedLongMemEvalItem,
): P63BlindLongMemEvalQuery {
  return {
    questionId: item.questionId,
    question: item.question,
    questionDate: item.questionDate,
    sessions: item.sessions.map((session) =>
      stripHasAnswerFlags(sanitizeBlindSession(session)) as LongMemEvalSession,
    ),
  };
}

export type P63RetrievalResolver = (
  query: P63BlindLongMemEvalQuery,
) => readonly P63RetrievalEntry[] | Promise<readonly P63RetrievalEntry[]>;

interface ResolvedRetrieval {
  passages: P63RetrievedPassage[];
  readerAbstained?: boolean;
}

interface RawRetrievalRecord {
  entries: readonly P63RetrievalEntry[];
  readerAbstained?: boolean;
}

function normalizeRetrievalEntries(
  entries: readonly P63RetrievalEntry[],
  questionId: string,
): P63RetrievedPassage[] {
  if (!Array.isArray(entries)) {
    throw new Error(`retrieval entries for ${questionId} must be an array`);
  }
  const deduped: P63RetrievedPassage[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let passage: P63RetrievedPassage;
    if (typeof entry === "string") {
      const id = entry.trim();
      if (id.length === 0) continue;
      passage = { sessionId: id };
    } else if (isRecord(entry) && typeof entry.sessionId === "string" && entry.sessionId.trim().length > 0) {
      const content = typeof entry.content === "string" ? entry.content : undefined;
      const dateStr = typeof entry.dateStr === "string" ? entry.dateStr : undefined;
      const score =
        typeof entry.score === "number" && Number.isFinite(entry.score) ? entry.score : undefined;
      passage = {
        sessionId: entry.sessionId.trim(),
        ...(content !== undefined ? { content } : {}),
        ...(dateStr !== undefined ? { dateStr } : {}),
        ...(score !== undefined ? { score } : {}),
      };
    } else {
      throw new Error(`retrieval entry for ${questionId} must be a session id or passage object`);
    }
    if (seen.has(passage.sessionId)) continue;
    seen.add(passage.sessionId);
    deduped.push(passage);
  }
  return deduped;
}

function retrieveRawRecordMap(source: P63RetrievalSource): Map<string, RawRetrievalRecord> {
  const rawMap = new Map<string, RawRetrievalRecord>();

  if (Array.isArray(source)) {
    for (const record of source as readonly P63RetrievalRecord[]) {
      if (!isRecord(record) || typeof record.questionId !== "string" || record.questionId.length === 0) {
        throw new Error("retrieval record array entries need a non-empty questionId");
      }
      if (rawMap.has(record.questionId)) {
        throw new Error(`duplicate retrieval record for question ${record.questionId}`);
      }
      let entries: readonly P63RetrievalEntry[];
      if (Array.isArray(record.passages)) entries = record.passages;
      else if (Array.isArray(record.retrieved)) entries = record.retrieved;
      else if (Array.isArray(record.retrievedSessionIds)) entries = record.retrievedSessionIds;
      else entries = [];
      rawMap.set(record.questionId, {
        entries,
        ...(typeof record.readerAbstained === "boolean"
          ? { readerAbstained: record.readerAbstained }
          : {}),
      });
    }
    return rawMap;
  }

  if (source instanceof Map) {
    for (const [questionId, entries] of source) {
      if (typeof questionId !== "string" || questionId.length === 0) {
        throw new Error("retrieval map keys must be non-empty question IDs");
      }
      if (!Array.isArray(entries)) {
        throw new Error(`retrieval map value for ${questionId} must be an array`);
      }
      rawMap.set(questionId, { entries });
    }
    return rawMap;
  }

  if (isRecord(source)) {
    for (const [questionId, entries] of Object.entries(source)) {
      if (!Array.isArray(entries)) {
        throw new Error(`retrieval record value for ${questionId} must be an array`);
      }
      rawMap.set(questionId, { entries: entries as readonly P63RetrievalEntry[] });
    }
    return rawMap;
  }

  throw new Error("retrieval source must be a map, record or array of per-question records");
}

function resolveRetrievalSync(
  items: readonly PreparedLongMemEvalItem[],
  source: P63RetrievalSource,
): Map<string, ResolvedRetrieval> {
  const rawMap = retrieveRawRecordMap(source);
  const resolved = new Map<string, ResolvedRetrieval>();
  for (const item of items) {
    const record = rawMap.get(item.questionId);
    if (record === undefined) {
      throw new Error(`missing retrieval result for question ${item.questionId}`);
    }
    resolved.set(item.questionId, {
      passages: normalizeRetrievalEntries(record.entries, item.questionId),
      ...(record.readerAbstained !== undefined ? { readerAbstained: record.readerAbstained } : {}),
    });
  }
  return resolved;
}

async function resolveRetrievalAsync(
  items: readonly PreparedLongMemEvalItem[],
  source: P63RetrievalSource | P63RetrievalResolver,
): Promise<Map<string, ResolvedRetrieval>> {
  if (typeof source === "function") {
    const records: P63RetrievalRecord[] = [];
    for (const item of items) {
      const entries = await source(buildBlindLongMemEvalQuery(item));
      if (!Array.isArray(entries)) {
        throw new Error(`retrieval resolver for ${item.questionId} must return an array`);
      }
      records.push({ questionId: item.questionId, retrieved: entries });
    }
    return resolveRetrievalSync(items, records);
  }
  return resolveRetrievalSync(items, source);
}

/* ------------------------------------------------------------------ merge shards */

export interface LongMemEvalShardInput {
  items: readonly PreparedLongMemEvalItem[];
  variant?: LongMemEvalVariant;
  sourceFile?: string;
  contentSha256?: string;
  splitHash?: string;
  totalQuestions?: number;
  answerableCount?: number;
  abstentionCount?: number;
  totalSessions?: number;
}

export interface MergedLongMemEvalShardReceipt {
  shardIndex: number;
  sourceFile: string;
  variant: LongMemEvalVariant;
  questionCount: number;
  sessionCount: number;
  answerableCount: number;
  abstentionCount: number;
  contentSha256: string | null;
  computedContentSha256: string;
  shardSplitHash: string | null;
  computedShardSplitHash: string;
  reportedTotalSessions: number | null;
  reportedTotalQuestions: number | null;
  warnings: string[];
}

export interface MergedLongMemEvalDataset {
  variant: LongMemEvalVariant;
  sourceFile: string;
  items: PreparedLongMemEvalItem[];
  queryIds: string[];
  sortedQueryIds: string[];
  splitHash: string;
  contentSha256: string;
  shardContentSha256: string[];
  totalQuestions: number;
  answerableCount: number;
  abstentionCount: number;
  totalSessions: number;
  shardCount: number;
  shards: MergedLongMemEvalShardReceipt[];
  splitHashRecomputed: true;
  totalSessionsRecomputed: true;
  warnings: string[];
}

const LONG_MEM_EVAL_VARIANT_IDS: readonly LongMemEvalVariant[] = ["S", "M", "ORACLE"];

/**
 * Merge prepared LongMemEval shards into full-dataset provenance.
 *
 * The merged `totalSessions` is recomputed as the exact sum of every item's
 * sessions across all shards, `sortedQueryIds` is the complete sorted union of
 * question IDs, and `splitHash` is recomputed with the same rule used by
 * `prepareLongMemEvalDataset()`: `sha256Hex(canonicalJson(sortedQueryIds))`.
 * Shard-0's metadata is never reused as merged metadata.
 */
export function mergeLongMemEvalShards(
  shards: readonly LongMemEvalShardInput[],
  options: { variant?: LongMemEvalVariant; sourceFile?: string } = {},
): MergedLongMemEvalDataset {
  if (!Array.isArray(shards) || shards.length === 0) {
    throw new Error("mergeLongMemEvalShards requires at least one shard");
  }

  let variant = options.variant;
  if (variant === undefined) {
    for (const shard of shards) {
      if (typeof shard.variant === "string") {
        variant = shard.variant;
        break;
      }
    }
  }
  if (variant === undefined || !LONG_MEM_EVAL_VARIANT_IDS.includes(variant)) {
    throw new Error("mergeLongMemEvalShards requires a valid LongMemEval variant (S, M or ORACLE)");
  }
  const resolvedVariant: LongMemEvalVariant = variant;

  const sourceFiles: string[] = [];
  if (options.sourceFile !== undefined) sourceFiles.push(options.sourceFile);
  for (const shard of shards) {
    if (typeof shard.sourceFile === "string" && shard.sourceFile.trim().length > 0) {
      sourceFiles.push(shard.sourceFile.trim());
    }
  }
  if (sourceFiles.length === 0) {
    throw new Error("mergeLongMemEvalShards requires a sourceFile on the shards or options");
  }
  assertNoMixedLongMemEvalSources(sourceFiles);
  const expectedSource = basename(sourceFiles[0] ?? "");
  for (const source of sourceFiles) {
    if (basename(source) !== expectedSource) {
      throw new Error(
        `mergeLongMemEvalShards received mixed source files: ${expectedSource} vs ${basename(source)}`,
      );
    }
  }
  const resolvedSourceFile = expectedSource;
  assertPinnedLongMemEvalSource(resolvedVariant, resolvedSourceFile);

  const allItems: PreparedLongMemEvalItem[] = [];
  const seenQuestionIds = new Set<string>();
  const shardReceipts: MergedLongMemEvalShardReceipt[] = [];
  const warnings: string[] = [];

  shards.forEach((shard, shardIndex) => {
    if (!isRecord(shard) || !Array.isArray((shard as unknown as Record<string, unknown>).items)) {
      throw new Error(`LongMemEval shard ${shardIndex} must carry an items array`);
    }
    if (shard.variant !== undefined && shard.variant !== resolvedVariant) {
      throw new Error(
        `mergeLongMemEvalShards received mixed variants: ${resolvedVariant} vs ${String(shard.variant)} in shard ${shardIndex}`,
      );
    }
    if (
      typeof shard.sourceFile === "string" &&
      basename(shard.sourceFile) !== resolvedSourceFile
    ) {
      throw new Error(
        `mergeLongMemEvalShards received mixed source files: ${resolvedSourceFile} vs ${basename(shard.sourceFile)} in shard ${shardIndex}`,
      );
    }

    const shardItems: PreparedLongMemEvalItem[] = [];
    const shardIds: string[] = [];
    let shardSessionCount = 0;
    let shardAnswerable = 0;
    let shardAbstention = 0;
    const shardWarnings: string[] = [];

    for (const item of shard.items as readonly PreparedLongMemEvalItem[]) {
      const itemRecord = item as unknown as Record<string, unknown>;
      if (!isRecord(itemRecord)) throw new Error(`shard ${shardIndex} item must be an object`);
      const questionId = itemRecord.questionId;
      if (typeof questionId !== "string" || questionId.trim().length === 0) {
        throw new Error(`shard ${shardIndex} item is missing a non-empty questionId`);
      }
      if (!Array.isArray(itemRecord.sessions)) {
        throw new Error(`shard ${shardIndex} item ${questionId} is missing a sessions array`);
      }
      if (seenQuestionIds.has(questionId)) {
        throw new Error(`mergeLongMemEvalShards detected duplicate question ID ${questionId}`);
      }
      seenQuestionIds.add(questionId);
      shardIds.push(questionId);
      shardSessionCount += itemRecord.sessions.length;
      if (item.isAbstention === true) shardAbstention += 1;
      else shardAnswerable += 1;
      shardItems.push(item);
      allItems.push(item);
    }

    shardIds.sort();
    const computedShardSplitHash = sha256Hex(canonicalJson(shardIds));
    const computedContentSha256 = sha256Hex(canonicalJson(shardItems));
    const providedSplitHash =
      typeof shard.splitHash === "string" && shard.splitHash.length > 0 ? shard.splitHash : null;
    const providedContentSha256 =
      typeof shard.contentSha256 === "string" && shard.contentSha256.length > 0
        ? shard.contentSha256
        : null;

    if (typeof shard.totalSessions === "number" && shard.totalSessions !== shardSessionCount) {
      shardWarnings.push(
        `shard ${shardIndex} reported totalSessions=${shard.totalSessions}, recomputed ${shardSessionCount}`,
      );
    }
    if (typeof shard.totalQuestions === "number" && shard.totalQuestions !== shardItems.length) {
      shardWarnings.push(
        `shard ${shardIndex} reported totalQuestions=${shard.totalQuestions}, recomputed ${shardItems.length}`,
      );
    }
    if (providedSplitHash !== null && providedSplitHash !== computedShardSplitHash) {
      shardWarnings.push(`shard ${shardIndex} splitHash does not match its own question IDs`);
    }
    if (providedContentSha256 !== null && providedContentSha256 !== computedContentSha256) {
      // A prepared shard's contentSha256 hashes raw JSON; it legitimately differs
      // from a canonical item digest, so this is informational only when shard
      // metadata was supplied by a caller that reused shard-0 fields.
      if (shardIndex > 0 && providedContentSha256 === shards[0]?.contentSha256) {
        shardWarnings.push(`shard ${shardIndex} repeats shard-0 contentSha256`);
      }
    }
    warnings.push(...shardWarnings);

    shardReceipts.push({
      shardIndex,
      sourceFile: resolvedSourceFile,
      variant: resolvedVariant,
      questionCount: shardItems.length,
      sessionCount: shardSessionCount,
      answerableCount: shardAnswerable,
      abstentionCount: shardAbstention,
      contentSha256: providedContentSha256,
      computedContentSha256,
      shardSplitHash: providedSplitHash,
      computedShardSplitHash,
      reportedTotalSessions:
        typeof shard.totalSessions === "number" ? shard.totalSessions : null,
      reportedTotalQuestions:
        typeof shard.totalQuestions === "number" ? shard.totalQuestions : null,
      warnings: shardWarnings,
    });
  });

  if (allItems.length === 0) {
    throw new Error("mergeLongMemEvalShards produced zero items");
  }

  const sortedQueryIds = allItems.map((item) => item.questionId).sort();
  const splitHash = sha256Hex(canonicalJson(sortedQueryIds));
  const totalSessions = allItems.reduce((sum, item) => sum + item.sessions.length, 0);
  const answerableCount = allItems.filter((item) => item.isAbstention !== true).length;
  const abstentionCount = allItems.length - answerableCount;
  const shardContentSha256 = shardReceipts.map(
    (receipt) => receipt.contentSha256 ?? receipt.computedContentSha256,
  );
  const contentSha256 =
    shardReceipts.length === 1 && shardContentSha256[0] !== undefined
      ? shardContentSha256[0]
      : sha256Hex(
          canonicalJson({
            shards: shardReceipts.map((receipt) => ({
              shardIndex: receipt.shardIndex,
              sourceFile: receipt.sourceFile,
              questionCount: receipt.questionCount,
              sessionCount: receipt.sessionCount,
              contentSha256: receipt.contentSha256 ?? receipt.computedContentSha256,
              computedShardSplitHash: receipt.computedShardSplitHash,
            })),
          }),
        );

  return {
    variant: resolvedVariant,
    sourceFile: resolvedSourceFile,
    items: allItems,
    queryIds: [...sortedQueryIds],
    sortedQueryIds,
    splitHash,
    contentSha256,
    shardContentSha256,
    totalQuestions: allItems.length,
    answerableCount,
    abstentionCount,
    totalSessions,
    shardCount: shards.length,
    shards: shardReceipts,
    splitHashRecomputed: true,
    totalSessionsRecomputed: true,
    warnings,
  };
}

/* ------------------------------------------------------------------ retrieval metrics */

export interface P63AbstentionRateSummary {
  n: number;
  count: number;
  rate: number;
  ci95: [number, number] | null;
  lowSampleWarning: boolean;
}

export interface P63AbstentionMatrix {
  knownN: number;
  both: number;
  strictEmptyOnly: number;
  readerAbstentionOnly: number;
  neither: number;
}

export interface P63AnswerableAbstentionMetrics {
  n: number;
  strictEmptyRetrieval: P63AbstentionRateSummary;
  readerAbstention: P63AbstentionRateSummary;
}

export interface P63RetrievalAbstentionMetrics {
  n: number;
  strictEmptyRetrieval: P63AbstentionRateSummary;
  readerAbstention: P63AbstentionRateSummary;
  matrix: P63AbstentionMatrix | null;
  answerable: P63AnswerableAbstentionMetrics;
  lowSampleWarning: boolean;
}

export interface P63CategoryRetrievalMetrics {
  questionType: LongMemEvalQuestionType;
  n: number;
  goldSlots: number;
  goldSlotsHitAt5: number;
  sessionRecallAt5: BootstrapResult;
  allGoldSupportAt5: BootstrapResult;
  anyGoldSupportAt5: BootstrapResult;
  recallAt5: number;
  goldSlotRecallAt5: number;
  lowSampleWarning: boolean;
}

export interface P63RetrievalItemMetrics {
  questionId: string;
  questionType: LongMemEvalQuestionType | "abstention";
  isAbstention: boolean;
  split: "answerable" | "abstention";
  retrievedSessionIds: string[];
  goldSessionIds: string[];
  goldSlots: number;
  goldSlotsHitAt5: number;
  sessionRecallAt5?: number;
  recallAt5?: number;
  allGoldSupportAt5?: 0 | 1;
  anyGoldSupportAt5?: 0 | 1;
  strictEmptyRetrieval?: boolean;
  readerAbstained?: boolean;
}

export interface P63RetrievalMetrics {
  k: typeof LME_QA_K;
  n: number;
  totalQuestions: number;
  answerableCount: number;
  abstentionCount: number;
  answerableMissingGold: number;
  sessionRecallAt5: BootstrapResult;
  allGoldSupportAt5: BootstrapResult;
  anyGoldSupportAt5: BootstrapResult;
  recallAt5: number;
  goldSlotRecallAt5: number;
  micro: {
    n: number;
    sessionRecallAt5: number;
    recallAt5: number;
    goldSlotRecallAt5: number;
    allGoldSupportAt5: number;
    anyGoldSupportAt5: number;
    goldSlots: number;
    goldSlotsHitAt5: number;
  };
  macro: {
    sessionRecallAt5: number;
    allGoldSupportAt5: number;
    anyGoldSupportAt5: number;
    categoryCount: number;
  };
  perCategory: Record<LongMemEvalQuestionType, P63CategoryRetrievalMetrics>;
  perQuestionType: Record<LongMemEvalQuestionType, P63CategoryRetrievalMetrics>;
  abstention: P63RetrievalAbstentionMetrics;
  perItem: P63RetrievalItemMetrics[];
  lowSampleWarning: boolean;
}

function summarizeAbstentionRate(flags: readonly boolean[]): P63AbstentionRateSummary {
  const n = flags.length;
  let count = 0;
  for (const flag of flags) if (flag) count += 1;
  return {
    n,
    count,
    rate: n > 0 ? round6(count / n) : 0,
    ci95: n > 0 ? wilsonCi95(count, n) : null,
    lowSampleWarning: lowSampleWarning(n),
  };
}

function readReaderAbstention(
  questionId: string,
  map:
    | ReadonlyMap<string, boolean>
    | Readonly<Record<string, boolean>>
    | undefined,
): boolean | undefined {
  if (map === undefined) return undefined;
  if (map instanceof Map) {
    const value = map.get(questionId);
    return typeof value === "boolean" ? value : undefined;
  }
  const value = (map as Readonly<Record<string, boolean>>)[questionId];
  return typeof value === "boolean" ? value : undefined;
}

interface BuildRetrievalOptions {
  seed: number;
  resamples: number;
  readerAbstentionByQuestionId?:
    | ReadonlyMap<string, boolean>
    | Readonly<Record<string, boolean>>;
}

function buildRetrievalMetrics(
  items: readonly PreparedLongMemEvalItem[],
  resolved: ReadonlyMap<string, ResolvedRetrieval>,
  options: BuildRetrievalOptions,
): P63RetrievalMetrics {
  const { seed, resamples } = options;
  const perItem: P63RetrievalItemMetrics[] = [];

  for (const item of items) {
    const retrieval = resolved.get(item.questionId);
    if (retrieval === undefined) {
      throw new Error(`missing retrieval result for question ${item.questionId}`);
    }
    const retrievedSessionIds = retrieval.passages.map((passage) => passage.sessionId);
    const readerAbstained =
      readReaderAbstention(item.questionId, options.readerAbstentionByQuestionId) ??
      retrieval.readerAbstained;

    if (item.isAbstention) {
      const strictEmptyRetrieval = retrievedSessionIds.length === 0;
      perItem.push({
        questionId: item.questionId,
        questionType: "abstention",
        isAbstention: true,
        split: "abstention",
        retrievedSessionIds,
        goldSessionIds: [],
        goldSlots: 0,
        goldSlotsHitAt5: 0,
        strictEmptyRetrieval,
        ...(readerAbstained !== undefined ? { readerAbstained } : {}),
      });
      continue;
    }

    const goldSessionIds = [...new Set(item.goldSessionIds)];
    const top5Ids = [...new Set(retrievedSessionIds.slice(0, LME_QA_K))];
    const top5Set = new Set(top5Ids);
    let hits = 0;
    for (const goldId of goldSessionIds) {
      if (top5Set.has(goldId)) hits += 1;
    }
    const recall = goldSessionIds.length === 0 ? 0 : hits / goldSessionIds.length;
    const allGoldSupportAt5 = goldSessionIds.length > 0 && hits === goldSessionIds.length ? 1 : 0;
    const anyGoldSupportAt5 = goldSessionIds.length > 0 && hits > 0 ? 1 : 0;
    perItem.push({
      questionId: item.questionId,
      questionType: item.questionType,
      isAbstention: false,
      split: "answerable",
      retrievedSessionIds,
      goldSessionIds,
      goldSlots: goldSessionIds.length,
      goldSlotsHitAt5: hits,
      sessionRecallAt5: round6(recall),
      recallAt5: round6(recall),
      allGoldSupportAt5,
      anyGoldSupportAt5,
      ...(readerAbstained !== undefined ? { readerAbstained } : {}),
    });
  }

  const answerable = perItem.filter((item) => item.split === "answerable");
  const abstentionItems = perItem.filter((item) => item.split === "abstention");

  const perCategory = {} as Record<LongMemEvalQuestionType, P63CategoryRetrievalMetrics>;
  for (const type of LONG_MEM_EVAL_QUESTION_TYPES) {
    const rows = answerable.filter((item) => item.questionType === type);
    const goldSlots = rows.reduce((sum, row) => sum + row.goldSlots, 0);
    const goldSlotsHitAt5 = rows.reduce((sum, row) => sum + row.goldSlotsHitAt5, 0);
    const microGoldSlotRecall = goldSlots > 0 ? goldSlotsHitAt5 / goldSlots : 0;
    perCategory[type] = {
      questionType: type,
      n: rows.length,
      goldSlots,
      goldSlotsHitAt5,
      sessionRecallAt5: summarizeBootstrap(
        rows.map((row) => row.sessionRecallAt5 ?? 0),
        seed,
        resamples,
      ),
      allGoldSupportAt5: summarizeBootstrap(
        rows.map((row) => row.allGoldSupportAt5 ?? 0),
        seed,
        resamples,
      ),
      anyGoldSupportAt5: summarizeBootstrap(
        rows.map((row) => row.anyGoldSupportAt5 ?? 0),
        seed,
        resamples,
      ),
      recallAt5: round6(microGoldSlotRecall),
      goldSlotRecallAt5: round6(microGoldSlotRecall),
      lowSampleWarning: lowSampleWarning(rows.length),
    };
  }

  const overallSessionRecall = summarizeBootstrap(
    answerable.map((item) => item.sessionRecallAt5 ?? 0),
    seed,
    resamples,
  );
  const overallAllGold = summarizeBootstrap(
    answerable.map((item) => item.allGoldSupportAt5 ?? 0),
    seed,
    resamples,
  );
  const overallAnyGold = summarizeBootstrap(
    answerable.map((item) => item.anyGoldSupportAt5 ?? 0),
    seed,
    resamples,
  );
  const totalGoldSlots = answerable.reduce((sum, item) => sum + item.goldSlots, 0);
  const totalGoldSlotsHitAt5 = answerable.reduce((sum, item) => sum + item.goldSlotsHitAt5, 0);
  const microGoldSlotRecall = totalGoldSlots > 0 ? totalGoldSlotsHitAt5 / totalGoldSlots : 0;

  const activeTypes = LONG_MEM_EVAL_QUESTION_TYPES.filter(
    (type) => (perCategory[type]?.n ?? 0) > 0,
  );
  const macroSessionRecall = meanOf(
    activeTypes.map((type) => perCategory[type]?.sessionRecallAt5.mean ?? 0),
  );
  const macroAllGold = meanOf(
    activeTypes.map((type) => perCategory[type]?.allGoldSupportAt5.mean ?? 0),
  );
  const macroAnyGold = meanOf(
    activeTypes.map((type) => perCategory[type]?.anyGoldSupportAt5.mean ?? 0),
  );

  const strictFlags = abstentionItems.map((item) => item.strictEmptyRetrieval === true);
  const readerFlagsKnown = abstentionItems
    .map((item) => item.readerAbstained)
    .filter((flag): flag is boolean => typeof flag === "boolean");
  let matrix: P63AbstentionMatrix | null = null;
  if (readerFlagsKnown.length > 0) {
    let both = 0;
    let strictEmptyOnly = 0;
    let readerAbstentionOnly = 0;
    let neither = 0;
    let knownN = 0;
    for (const item of abstentionItems) {
      if (typeof item.readerAbstained !== "boolean") continue;
      knownN += 1;
      const strict = item.strictEmptyRetrieval === true;
      if (strict && item.readerAbstained) both += 1;
      else if (strict) strictEmptyOnly += 1;
      else if (item.readerAbstained) readerAbstentionOnly += 1;
      else neither += 1;
    }
    matrix = { knownN, both, strictEmptyOnly, readerAbstentionOnly, neither };
  }

  const answerableStrictEmpty = summarizeAbstentionRate(
    answerable.map((item) => item.retrievedSessionIds.length === 0),
  );
  const answerableReaderKnown = answerable
    .map((item) => item.readerAbstained)
    .filter((flag): flag is boolean => typeof flag === "boolean");
  const answerableReaderAbstention = summarizeAbstentionRate(answerableReaderKnown);

  const abstention: P63RetrievalAbstentionMetrics = {
    n: abstentionItems.length,
    strictEmptyRetrieval: summarizeAbstentionRate(strictFlags),
    readerAbstention: summarizeAbstentionRate(readerFlagsKnown),
    matrix,
    answerable: {
      n: answerable.length,
      strictEmptyRetrieval: answerableStrictEmpty,
      readerAbstention: answerableReaderAbstention,
    },
    lowSampleWarning: lowSampleWarning(abstentionItems.length),
  };

  return {
    k: LME_QA_K,
    n: answerable.length,
    totalQuestions: perItem.length,
    answerableCount: answerable.length,
    abstentionCount: abstentionItems.length,
    answerableMissingGold: answerable.filter((item) => item.goldSlots === 0).length,
    sessionRecallAt5: overallSessionRecall,
    allGoldSupportAt5: overallAllGold,
    anyGoldSupportAt5: overallAnyGold,
    recallAt5: round6(microGoldSlotRecall),
    goldSlotRecallAt5: round6(microGoldSlotRecall),
    micro: {
      n: answerable.length,
      sessionRecallAt5: overallSessionRecall.mean,
      recallAt5: round6(microGoldSlotRecall),
      goldSlotRecallAt5: round6(microGoldSlotRecall),
      allGoldSupportAt5: overallAllGold.mean,
      anyGoldSupportAt5: overallAnyGold.mean,
      goldSlots: totalGoldSlots,
      goldSlotsHitAt5: totalGoldSlotsHitAt5,
    },
    macro: {
      sessionRecallAt5: macroSessionRecall,
      allGoldSupportAt5: macroAllGold,
      anyGoldSupportAt5: macroAnyGold,
      categoryCount: activeTypes.length,
    },
    perCategory,
    perQuestionType: { ...perCategory },
    abstention,
    perItem,
    lowSampleWarning: lowSampleWarning(answerable.length),
  };
}

/**
 * Compute decomposed LongMemEval retrieval metrics from prepared items and
 * ranked session retrievals. `_abs` items never enter any retrieval
 * denominator; strict empty-retrieval abstention and optional reader
 * abstention are reported separately in `metrics.abstention`.
 */
export function computeLongMemEvalRetrievalMetrics(
  input: LongMemEvalQaDatasetInput,
  retrieval: P63RetrievalSource,
  options: {
    seed?: number;
    resamples?: number;
    readerAbstentionByQuestionId?:
      | ReadonlyMap<string, boolean>
      | Readonly<Record<string, boolean>>;
  } = {},
): P63RetrievalMetrics {
  const dataset = normalizeQaDataset(input);
  const resolved = resolveRetrievalSync(dataset.items, retrieval);
  return buildRetrievalMetrics(dataset.items, resolved, {
    seed: options.seed ?? 42,
    resamples: options.resamples ?? 2000,
    ...(options.readerAbstentionByQuestionId !== undefined
      ? { readerAbstentionByQuestionId: options.readerAbstentionByQuestionId }
      : {}),
  });
}

/* ------------------------------------------------------------------ judge calibration */

export interface JudgeCalibrationCase {
  id: string;
  questionId?: string;
  question: string;
  questionType?: string;
  goldAnswer: string;
  predictedAnswer: string;
  isAbstention?: boolean;
  readerAbstained?: boolean;
  /** Held-out human label: true means the predicted answer is correct. */
  humanCorrect: boolean;
}

export interface JudgeCalibrationThresholds {
  minPass: number;
  minFail: number;
  minTpr: number;
  minTnr: number;
  /** Fractional pass-rate delta (0.03 = 3 pp). */
  maxOrderSwapDelta: number;
}

export interface JudgeCalibrationOptions {
  minPass?: number;
  minFail?: number;
  minTpr?: number;
  minTnr?: number;
  maxOrderSwapDelta?: number;
}

export interface JudgeCalibrationResult {
  schema: typeof JUDGE_CALIBRATION_SCHEMA;
  judgeId: string;
  totalN: number;
  passN: number;
  failN: number;
  truePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  falsePositives: number;
  tpr: number;
  tnr: number;
  tprCi95: [number, number] | null;
  tnrCi95: [number, number] | null;
  orderSwapPassRateOriginal: number;
  orderSwapPassRateSwapped: number;
  orderSwapDelta: number;
  orderSwapDeltaPp: number;
  orderSwapFlips: number;
  thresholds: JudgeCalibrationThresholds;
  passed: boolean;
  calibrated: boolean;
  failures: string[];
  falseNegativeCaseIds: string[];
  falsePositiveCaseIds: string[];
  orderSwapFlipCaseIds: string[];
}

export class JudgeCalibrationError extends Error {
  readonly judgeId: string;
  readonly failures: readonly string[];

  constructor(judgeId: string, failures: readonly string[]) {
    super(`judge calibration rejected for ${judgeId}: ${failures.join("; ")}`);
    this.name = "JudgeCalibrationError";
    this.judgeId = judgeId;
    this.failures = failures;
  }
}

function validateJudgeCalibrationOptions(
  options: JudgeCalibrationOptions,
): JudgeCalibrationThresholds {
  const thresholds: JudgeCalibrationThresholds = {
    minPass: options.minPass ?? MIN_JUDGE_CALIBRATION_PASS_CASES,
    minFail: options.minFail ?? MIN_JUDGE_CALIBRATION_FAIL_CASES,
    minTpr: options.minTpr ?? MIN_JUDGE_TPR,
    minTnr: options.minTnr ?? MIN_JUDGE_TNR,
    maxOrderSwapDelta: options.maxOrderSwapDelta ?? MAX_JUDGE_ORDER_SWAP_DELTA,
  };
  if (!Number.isInteger(thresholds.minPass) || thresholds.minPass < 1) {
    throw new Error("judge calibration minPass must be a positive integer");
  }
  if (!Number.isInteger(thresholds.minFail) || thresholds.minFail < 1) {
    throw new Error("judge calibration minFail must be a positive integer");
  }
  if (!(thresholds.minTpr >= 0 && thresholds.minTpr <= 1)) {
    throw new Error("judge calibration minTpr must be in [0, 1]");
  }
  if (!(thresholds.minTnr >= 0 && thresholds.minTnr <= 1)) {
    throw new Error("judge calibration minTnr must be in [0, 1]");
  }
  if (!(thresholds.maxOrderSwapDelta >= 0 && thresholds.maxOrderSwapDelta <= 1)) {
    throw new Error("judge calibration maxOrderSwapDelta must be in [0, 1]");
  }
  return thresholds;
}

function buildJudgeRequest(caseItem: JudgeCalibrationCase): AnswerJudgeRequest {
  const isAbstention = caseItem.isAbstention === true;
  return {
    questionId: caseItem.questionId ?? caseItem.id,
    question: caseItem.question,
    questionType: caseItem.questionType ?? "single-session-user",
    goldAnswer: caseItem.goldAnswer,
    isAbstention,
    predictedAnswer: caseItem.predictedAnswer,
    readerAbstained: caseItem.readerAbstained === true,
  };
}

/**
 * Calibrate a judge on held-out human pass/fail labels and test answer-order
 * sensitivity by swapping gold/predicted answers for every case.
 *
 * Enforces the canonical floors by default:
 *   >= 30 human-pass cases, >= 30 human-fail cases,
 *   TPR >= 0.90, TNR >= 0.85, order-swap pass-rate delta < 0.03 (3 pp).
 * Pass/fail labels are never inferred from the judge itself.
 */
export async function calibrateJudge(
  judge: AnswerJudge,
  cases: readonly JudgeCalibrationCase[],
  options: JudgeCalibrationOptions = {},
): Promise<JudgeCalibrationResult> {
  if (typeof judge.id !== "string" || judge.id.trim().length === 0) {
    throw new Error("judge must expose a non-empty id");
  }
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error("judge calibration requires at least one labelled case");
  }
  const thresholds = validateJudgeCalibrationOptions(options);
  const seenIds = new Set<string>();
  let passN = 0;
  let failN = 0;
  let truePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;
  let falsePositives = 0;
  let originalPasses = 0;
  let swappedPasses = 0;
  let orderSwapFlips = 0;
  const falseNegativeCaseIds: string[] = [];
  const falsePositiveCaseIds: string[] = [];
  const orderSwapFlipCaseIds: string[] = [];

  for (const caseItem of cases) {
    if (
      caseItem === null ||
      typeof caseItem !== "object" ||
      typeof caseItem.id !== "string" ||
      caseItem.id.trim().length === 0
    ) {
      throw new Error("judge calibration case requires a non-empty id");
    }
    if (seenIds.has(caseItem.id)) {
      throw new Error(`judge calibration contains duplicate case id ${caseItem.id}`);
    }
    seenIds.add(caseItem.id);
    if (typeof caseItem.question !== "string" || caseItem.question.trim().length === 0) {
      throw new Error(`judge calibration case ${caseItem.id} requires a non-empty question`);
    }
    if (typeof caseItem.goldAnswer !== "string" || typeof caseItem.predictedAnswer !== "string") {
      throw new Error(`judge calibration case ${caseItem.id} requires string gold/predicted answers`);
    }
    if (typeof caseItem.humanCorrect !== "boolean") {
      throw new Error(`judge calibration case ${caseItem.id} requires boolean humanCorrect`);
    }

    const request = buildJudgeRequest(caseItem);
    const originalVerdict = await judge.judge(request);
    if (typeof originalVerdict?.correct !== "boolean") {
      throw new Error(`judge ${judge.id} returned a non-boolean verdict for case ${caseItem.id}`);
    }

    const swappedRequest: AnswerJudgeRequest = {
      ...request,
      goldAnswer: request.predictedAnswer,
      predictedAnswer: request.goldAnswer,
    };
    const swappedVerdict = await judge.judge(swappedRequest);
    if (typeof swappedVerdict?.correct !== "boolean") {
      throw new Error(
        `judge ${judge.id} returned a non-boolean swapped verdict for case ${caseItem.id}`,
      );
    }

    const original = originalVerdict.correct;
    const swapped = swappedVerdict.correct;
    if (original) originalPasses += 1;
    if (swapped) swappedPasses += 1;
    if (original !== swapped) {
      orderSwapFlips += 1;
      orderSwapFlipCaseIds.push(caseItem.id);
    }

    if (caseItem.humanCorrect) {
      passN += 1;
      if (original) truePositives += 1;
      else {
        falseNegatives += 1;
        falseNegativeCaseIds.push(caseItem.id);
      }
    } else {
      failN += 1;
      if (!original) trueNegatives += 1;
      else {
        falsePositives += 1;
        falsePositiveCaseIds.push(caseItem.id);
      }
    }
  }

  const totalN = passN + failN;
  const tpr = passN > 0 ? truePositives / passN : 0;
  const tnr = failN > 0 ? trueNegatives / failN : 0;
  const originalPassRate = totalN > 0 ? originalPasses / totalN : 0;
  const swappedPassRate = totalN > 0 ? swappedPasses / totalN : 0;
  const orderSwapDelta = Math.abs(originalPassRate - swappedPassRate);

  const failures: string[] = [];
  if (passN < thresholds.minPass) {
    failures.push(`insufficient_pass_cases: ${passN} < ${thresholds.minPass}`);
  }
  if (failN < thresholds.minFail) {
    failures.push(`insufficient_fail_cases: ${failN} < ${thresholds.minFail}`);
  }
  if (!(tpr + EPSILON >= thresholds.minTpr)) {
    failures.push(`tpr_below_floor: ${round6(tpr)} < ${thresholds.minTpr}`);
  }
  if (!(tnr + EPSILON >= thresholds.minTnr)) {
    failures.push(`tnr_below_floor: ${round6(tnr)} < ${thresholds.minTnr}`);
  }
  if (!(orderSwapDelta < thresholds.maxOrderSwapDelta)) {
    failures.push(
      `order_swap_delta_above_floor: ${round6(orderSwapDelta)} >= ${thresholds.maxOrderSwapDelta}`,
    );
  }

  const passed = failures.length === 0;
  return {
    schema: JUDGE_CALIBRATION_SCHEMA,
    judgeId: judge.id,
    totalN,
    passN,
    failN,
    truePositives,
    falseNegatives,
    trueNegatives,
    falsePositives,
    tpr: round6(tpr),
    tnr: round6(tnr),
    tprCi95: passN > 0 ? wilsonCi95(truePositives, passN) : null,
    tnrCi95: failN > 0 ? wilsonCi95(trueNegatives, failN) : null,
    orderSwapPassRateOriginal: round6(originalPassRate),
    orderSwapPassRateSwapped: round6(swappedPassRate),
    orderSwapDelta: Number(orderSwapDelta.toPrecision(12)),
    orderSwapDeltaPp: round6(orderSwapDelta * 100),
    orderSwapFlips,
    thresholds,
    passed,
    calibrated: passed,
    failures,
    falseNegativeCaseIds,
    falsePositiveCaseIds,
    orderSwapFlipCaseIds,
  };
}

/** True when a calibration receipt meets the canonical pass/fail floors. */
export function isJudgeCalibrationValid(calibration: JudgeCalibrationResult): boolean {
  if (!isRecord(calibration) || calibration.schema !== JUDGE_CALIBRATION_SCHEMA) return false;
  if (calibration.passed !== true || calibration.calibrated !== true) return false;
  if (!Array.isArray(calibration.failures) || calibration.failures.length > 0) return false;
  if (
    !Number.isInteger(calibration.passN) ||
    calibration.passN < MIN_JUDGE_CALIBRATION_PASS_CASES ||
    !Number.isInteger(calibration.failN) ||
    calibration.failN < MIN_JUDGE_CALIBRATION_FAIL_CASES
  ) {
    return false;
  }
  if (!(typeof calibration.tpr === "number" && calibration.tpr + EPSILON >= MIN_JUDGE_TPR)) {
    return false;
  }
  if (!(typeof calibration.tnr === "number" && calibration.tnr + EPSILON >= MIN_JUDGE_TNR)) {
    return false;
  }
  if (
    !(
      typeof calibration.orderSwapDelta === "number" &&
      calibration.orderSwapDelta < MAX_JUDGE_ORDER_SWAP_DELTA
    )
  ) {
    return false;
  }
  return true;
}

/** Assert that a judge identity matches and its calibration passes all floors. */
export function assertJudgeCalibration(
  judge: AnswerJudge,
  calibration: JudgeCalibrationResult,
): JudgeCalibrationResult {
  if (typeof judge.id !== "string" || judge.id.trim().length === 0) {
    throw new JudgeCalibrationError("<unknown>", ["judge_missing_id"]);
  }
  const failures: string[] = [];
  if (!isRecord(calibration) || calibration.schema !== JUDGE_CALIBRATION_SCHEMA) {
    failures.push("invalid_calibration_schema");
  }
  if (!isRecord(calibration) || calibration.judgeId !== judge.id) {
    failures.push(`judge_identity_mismatch: calibration=${String(calibration?.judgeId)} judge=${judge.id}`);
  }
  if (isRecord(calibration)) {
    if (calibration.passed !== true || calibration.calibrated !== true) {
      failures.push("calibration_not_passed");
    }
    if (Array.isArray(calibration.failures) && calibration.failures.length > 0) {
      failures.push(...calibration.failures);
    }
    if (!(typeof calibration.passN === "number" && calibration.passN >= MIN_JUDGE_CALIBRATION_PASS_CASES)) {
      failures.push(
        `insufficient_pass_cases: ${String(calibration.passN)} < ${MIN_JUDGE_CALIBRATION_PASS_CASES}`,
      );
    }
    if (!(typeof calibration.failN === "number" && calibration.failN >= MIN_JUDGE_CALIBRATION_FAIL_CASES)) {
      failures.push(
        `insufficient_fail_cases: ${String(calibration.failN)} < ${MIN_JUDGE_CALIBRATION_FAIL_CASES}`,
      );
    }
    if (!(typeof calibration.tpr === "number" && calibration.tpr + EPSILON >= MIN_JUDGE_TPR)) {
      failures.push(`tpr_below_floor: ${String(calibration.tpr)} < ${MIN_JUDGE_TPR}`);
    }
    if (!(typeof calibration.tnr === "number" && calibration.tnr + EPSILON >= MIN_JUDGE_TNR)) {
      failures.push(`tnr_below_floor: ${String(calibration.tnr)} < ${MIN_JUDGE_TNR}`);
    }
    if (
      !(
        typeof calibration.orderSwapDelta === "number" &&
        calibration.orderSwapDelta < MAX_JUDGE_ORDER_SWAP_DELTA
      )
    ) {
      failures.push(
        `order_swap_delta_above_floor: ${String(calibration.orderSwapDelta)} >= ${MAX_JUDGE_ORDER_SWAP_DELTA}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new JudgeCalibrationError(judge.id, [...new Set(failures)]);
  }
  return calibration;
}

/* ------------------------------------------------------------------ context rendering + packing */

export interface P63PassageEntry {
  sessionId: string;
  content: string;
  dateStr?: string;
  score?: number;
}

export type P63EntryRenderer = (entry: P63PassageEntry) => string;

export type LmeContextMode = "packet" | "raw";

export interface P63ReaderRequest extends P63BlindReaderInput {}

export interface P63AnswerReaderReply extends AnswerReaderReply {
  citedSessionIds?: readonly string[];
}

export interface P63FixedReader {
  id: string;
  read(request: P63ReaderRequest): Promise<P63AnswerReaderReply> | P63AnswerReaderReply;
}

function stripSessionHeader(content: string): string {
  const trimmed = content.trim();
  const withoutHeader = trimmed.replace(/^Session [^\n]*:\n?/u, "");
  return withoutHeader.trim();
}

function neutralizeFence(text: string): string {
  return text
    .split(CORTEX_DATA_ONLY_OPEN)
    .join("&lt;cortex_data_only&gt;")
    .split(CORTEX_DATA_ONLY_CLOSE)
    .join("&lt;/cortex_data_only&gt;");
}

/** Structured, citation-complete evidence packet for one retrieved session. */
export function renderEvidencePacket(entry: P63PassageEntry): string {
  const body = stripSessionHeader(entry.content);
  const headerParts = [`id=${JSON.stringify(entry.sessionId)}`];
  if (entry.dateStr !== undefined && entry.dateStr.trim().length > 0) {
    headerParts.push(`date=${JSON.stringify(entry.dateStr.trim())}`);
  }
  if (typeof entry.score === "number" && Number.isFinite(entry.score)) {
    headerParts.push(`score=${entry.score.toFixed(6)}`);
  }
  return `[EVIDENCE ${headerParts.join(" ")}]\n${body}\n[/EVIDENCE]`;
}

/** Raw unlabelled passage: only the session body, no id/date/score labels. */
export function renderRawUnlabelledPassage(entry: P63PassageEntry): string {
  return stripSessionHeader(entry.content);
}

function validatePromptTemplate(template: string): void {
  if (typeof template !== "string" || template.trim().length === 0) {
    throw new Error("promptTemplate must be a non-empty string");
  }
  if (!template.includes("{{CONTEXT}}") || !template.includes("{{QUESTION}}")) {
    throw new Error("promptTemplate must contain {{CONTEXT}} and {{QUESTION}} placeholders");
  }
}

export function renderLmeSerializedPrompt(
  template: string,
  context: string,
  question: string,
): string {
  return template.replace(/\{\{(CONTEXT|QUESTION)\}\}/gu, (_match, key: string) =>
    key === "CONTEXT" ? context : question,
  );
}

function assembleSerializedContext(entries: readonly string[]): string {
  if (entries.length === 0) {
    return `${CORTEX_DATA_ONLY_OPEN}\n${CORTEX_DATA_ONLY_CLOSE}`;
  }
  return `${CORTEX_DATA_ONLY_OPEN}\n${entries.join("\n\n")}\n${CORTEX_DATA_ONLY_CLOSE}`;
}

interface PackedReaderContext {
  context: string;
  prompt: string;
  contextTokens: number;
  serializedPromptTokens: number;
  retrievedSessions: RetrievedSessionContext[];
  includedSessionIds: string[];
  omittedSessionIds: string[];
  truncated: boolean;
  includedEntryCount: number;
  contextSha256: string;
  promptSha256: string;
}

function hydratePassage(
  item: PreparedLongMemEvalItem,
  passage: P63RetrievedPassage,
): P63PassageEntry {
  const session = item.sessions.find((candidate) => candidate.sessionId === passage.sessionId);
  const content = passage.content ?? session?.content ?? "";
  const dateStr = passage.dateStr ?? session?.dateStr;
  return {
    sessionId: passage.sessionId,
    content,
    ...(dateStr !== undefined ? { dateStr } : {}),
    ...(passage.score !== undefined ? { score: passage.score } : {}),
  };
}

interface PackingConfig {
  contextMode: LmeContextMode;
  maxTokens: number;
  promptTemplate: string;
  tokenCounter: (text: string) => number;
  packetRenderer: P63EntryRenderer;
  rawRenderer: P63EntryRenderer;
}

function validateTokenCounter(tokenCounter: (text: string) => number): void {
  const probe = tokenCounter("");
  if (typeof probe !== "number" || !Number.isFinite(probe) || probe < 0) {
    throw new Error("tokenCounter must return a finite non-negative number");
  }
  const sample = tokenCounter("cortex");
  if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 0) {
    throw new Error("tokenCounter must return a finite non-negative number");
  }
}

function countTokens(text: string, tokenCounter: (text: string) => number): number {
  const value = tokenCounter(text);
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("tokenCounter returned a non-finite or negative count");
  }
  return Math.ceil(value);
}

function packReaderContext(
  item: PreparedLongMemEvalItem,
  passages: readonly P63RetrievedPassage[],
  config: PackingConfig,
): PackedReaderContext {
  const renderer = config.contextMode === "packet" ? config.packetRenderer : config.rawRenderer;
  const renderedEntries = passages.map((passage) => {
    const hydrated = hydratePassage(item, passage);
    return {
      actualSessionId: passage.sessionId,
      rendered: neutralizeFence(renderer(hydrated)),
      score: passage.score ?? 0,
    };
  });

  const tokensFor = (included: readonly string[], question: string): number => {
    const context = assembleSerializedContext(included);
    const prompt = renderLmeSerializedPrompt(config.promptTemplate, context, question);
    return countTokens(prompt, config.tokenCounter);
  };

  if (tokensFor([], item.question) > config.maxTokens) {
    throw new Error(
      `question ${item.questionId} prompt already exceeds budget ${config.maxTokens} with empty context`,
    );
  }

  const includedEntries: Array<{ actualSessionId: string; rendered: string; score: number }> = [];
  const includedStrings: string[] = [];
  const omittedSessionIds: string[] = [];
  let truncated = false;

  for (let index = 0; index < renderedEntries.length; index += 1) {
    const candidate = renderedEntries[index];
    if (candidate === undefined) continue;
    const wholeTry = [...includedStrings, candidate.rendered];
    if (tokensFor(wholeTry, item.question) <= config.maxTokens) {
      includedStrings.push(candidate.rendered);
      includedEntries.push(candidate);
      continue;
    }

    // The full entry no longer fits. Keep the longest prefix that fits, then stop.
    truncated = true;
    let bestPrefix = 0;
    if (candidate.rendered.length > 1) {
      let low = 1;
      let high = candidate.rendered.length - 1;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const tryStrings = [...includedStrings, candidate.rendered.slice(0, mid)];
        if (tokensFor(tryStrings, item.question) <= config.maxTokens) {
          bestPrefix = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
    }
    if (bestPrefix > 0) {
      const clipped = candidate.rendered.slice(0, bestPrefix);
      includedStrings.push(clipped);
      includedEntries.push({
        actualSessionId: candidate.actualSessionId,
        rendered: clipped,
        score: candidate.score,
      });
      for (const remaining of renderedEntries.slice(index + 1)) {
        omittedSessionIds.push(remaining.actualSessionId);
      }
    } else {
      for (const remaining of renderedEntries.slice(index)) {
        omittedSessionIds.push(remaining.actualSessionId);
      }
    }
    break;
  }

  if (!truncated) {
    for (const entry of renderedEntries.slice(includedEntries.length)) {
      omittedSessionIds.push(entry.actualSessionId);
    }
  }

  const context = assembleSerializedContext(includedStrings);
  const prompt = renderLmeSerializedPrompt(config.promptTemplate, context, item.question);
  const contextTokens = countTokens(context, config.tokenCounter);
  const serializedPromptTokens = countTokens(prompt, config.tokenCounter);
  if (serializedPromptTokens > config.maxTokens) {
    throw new Error(
      `serialized prompt for ${item.questionId} exceeded budget: ${serializedPromptTokens} > ${config.maxTokens}`,
    );
  }

  const retrievedSessions: RetrievedSessionContext[] = includedEntries.map((entry, index) => ({
    sessionId:
      config.contextMode === "raw" ? `raw-${String(index + 1)}` : entry.actualSessionId,
    content: entry.rendered,
    score: config.contextMode === "raw" ? 0 : entry.score,
  }));

  return {
    context,
    prompt,
    contextTokens,
    serializedPromptTokens,
    retrievedSessions,
    includedSessionIds: includedEntries.map((entry) => entry.actualSessionId),
    omittedSessionIds,
    truncated,
    includedEntryCount: includedEntries.length,
    contextSha256: sha256Hex(context),
    promptSha256: sha256Hex(prompt),
  };
}

/* ------------------------------------------------------------------ fixed-reader QA */

export interface P63CategoryQaMetrics {
  n: number;
  accuracy: BootstrapResult;
  lowSampleWarning: boolean;
}

export interface P63CitationMetrics {
  nAnswerable: number;
  providedN: number;
  missingN: number;
  completeness: number;
  totalCitations: number;
  validCitations: number;
  precision: number | null;
  anyGoldCitedCount: number;
  allGoldCitedCount: number;
  anyGoldCitationRate: number | null;
  allGoldCitationRate: number | null;
  lowSampleWarning: boolean;
}

export interface P63QaMetrics {
  n: number;
  accuracy: BootstrapResult;
  macroAccuracy: number;
  macroCategoryCount: number;
  perCategory: Record<string, P63CategoryQaMetrics>;
  readerAbstention: P63AbstentionRateSummary;
  citation: P63CitationMetrics;
  lowSampleWarning: boolean;
  readerModel: string;
  judgeModel: string;
}

export interface P63QaAbstentionMetrics extends P63RetrievalAbstentionMetrics {
  judged: P63AbstentionRateSummary;
}

export interface P63FixedReaderQaItemResult extends P63RetrievalItemMetrics {
  readerAbstained: boolean;
  predictedAnswer: string;
  judgedCorrect: boolean;
  citationProvided: boolean;
  citedSessionIds?: string[];
  citedValidCount: number;
  citedGoldCount: number;
  contextTokens: number;
  serializedPromptTokens: number;
  includedSessionIds: string[];
  omittedSessionIds: string[];
  truncated: boolean;
  contextSha256: string;
  promptSha256: string;
  readerError?: string;
  judgeError?: string;
}

export interface P63FixedReaderQaDatasetSummary {
  variant?: LongMemEvalVariant;
  sourceFile?: string;
  splitHash?: string;
  contentSha256?: string;
  totalQuestions: number;
  answerableQuestions: number;
  abstentionQuestions: number;
  totalSessions: number;
}

export interface P63FixedReaderQaBudget {
  maxTokens: number;
  tokenCounter: "estimateTokens-4-char" | "custom";
  maxObservedContextTokens: number;
  maxObservedSerializedPromptTokens: number;
  allWithinBudget: boolean;
  truncatedItems: number;
}

export interface P63FixedReaderQaAccounting {
  items: number;
  readerCalls: number;
  judgeCalls: number;
  providerErrors: number;
  readerErrors: number;
  judgeErrors: number;
  truncatedItems: number;
  totalSerializedPromptTokens: number;
  totalContextTokens: number;
}

export interface P63FixedReaderQaResult {
  schema: typeof P63_LME_QA_SCHEMA;
  readerModel: string;
  judgeModel: string;
  contextMode: LmeContextMode;
  promptTemplate: string;
  promptHash: string;
  maxTokens: number;
  tokenCounter: "estimateTokens-4-char" | "custom";
  judgeCalibration: JudgeCalibrationResult;
  dataset: P63FixedReaderQaDatasetSummary;
  retrieval: P63RetrievalMetrics;
  qa: P63QaMetrics;
  abstention: P63QaAbstentionMetrics;
  items: P63FixedReaderQaItemResult[];
  budget: P63FixedReaderQaBudget;
  accounting: P63FixedReaderQaAccounting;
  seed: number;
  resamples: number;
  executedAt: string;
  caveats: string[];
}

export interface P63FixedReaderQaOptions {
  retrieval: P63RetrievalSource | P63RetrievalResolver;
  reader: P63FixedReader;
  judge: AnswerJudge;
  judgeCalibration: JudgeCalibrationResult;
  maxTokens?: number;
  contextMode?: LmeContextMode;
  seed?: number;
  resamples?: number;
  promptTemplate?: string;
  tokenCounter?: (text: string) => number;
  packetRenderer?: P63EntryRenderer;
  rawRenderer?: P63EntryRenderer;
  executedAt?: string;
}

interface QaOutcome {
  readerAbstained: boolean;
  predictedAnswer: string;
  judgedCorrect: boolean;
  citedSessionIds?: string[];
  citationProvided: boolean;
  citedValidCount: number;
  citedGoldCount: number;
  contextTokens: number;
  serializedPromptTokens: number;
  includedSessionIds: string[];
  omittedSessionIds: string[];
  truncated: boolean;
  contextSha256: string;
  promptSha256: string;
  readerError?: string;
  judgeError?: string;
}

function computeCitationMetrics(
  answerableItems: readonly P63FixedReaderQaItemResult[],
): P63CitationMetrics {
  const nAnswerable = answerableItems.length;
  let providedN = 0;
  let totalCitations = 0;
  let validCitations = 0;
  let anyGoldCitedCount = 0;
  let allGoldCitedCount = 0;

  for (const item of answerableItems) {
    if (!item.citationProvided || item.citedSessionIds === undefined || item.citedSessionIds.length === 0) {
      continue;
    }
    providedN += 1;
    const citedSet = new Set(item.citedSessionIds);
    totalCitations += citedSet.size;
    const includedSet = new Set(item.includedSessionIds);
    for (const cited of citedSet) {
      if (includedSet.has(cited)) validCitations += 1;
    }
    const gold = item.goldSessionIds;
    if (gold.some((goldId) => citedSet.has(goldId))) anyGoldCitedCount += 1;
    if (gold.length > 0 && gold.every((goldId) => citedSet.has(goldId))) allGoldCitedCount += 1;
  }

  return {
    nAnswerable,
    providedN,
    missingN: nAnswerable - providedN,
    completeness: nAnswerable > 0 ? round6(providedN / nAnswerable) : 0,
    totalCitations,
    validCitations,
    precision: totalCitations > 0 ? round6(validCitations / totalCitations) : null,
    anyGoldCitedCount,
    allGoldCitedCount,
    anyGoldCitationRate: providedN > 0 ? round6(anyGoldCitedCount / providedN) : null,
    allGoldCitationRate: providedN > 0 ? round6(allGoldCitedCount / providedN) : null,
    lowSampleWarning: lowSampleWarning(providedN),
  };
}

async function runFixedReaderQaResolved(
  dataset: NormalizedQaDataset,
  resolved: ReadonlyMap<string, ResolvedRetrieval>,
  options: P63FixedReaderQaOptions,
): Promise<P63FixedReaderQaResult> {
  const calibration = assertJudgeCalibration(options.judge, options.judgeCalibration);
  const maxTokens = options.maxTokens ?? DEFAULT_LME_QA_MAX_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Error("maxTokens must be a positive integer");
  }
  const seed = options.seed ?? 42;
  const resamples = options.resamples ?? 2000;
  const contextMode = options.contextMode ?? "packet";
  if (contextMode !== "packet" && contextMode !== "raw") {
    throw new Error(`unsupported contextMode ${JSON.stringify(contextMode)}; expected "packet" or "raw"`);
  }
  const promptTemplate = options.promptTemplate ?? DEFAULT_LME_QA_PROMPT_TEMPLATE;
  validatePromptTemplate(promptTemplate);
  const promptHash = sha256Hex(promptTemplate);
  const tokenCounter = options.tokenCounter ?? estimateTokens;
  validateTokenCounter(tokenCounter);
  const tokenCounterLabel: P63FixedReaderQaBudget["tokenCounter"] =
    options.tokenCounter === undefined ? "estimateTokens-4-char" : "custom";
  const packetRenderer = options.packetRenderer ?? renderEvidencePacket;
  const rawRenderer = options.rawRenderer ?? renderRawUnlabelledPassage;
  const packingConfig: PackingConfig = {
    contextMode,
    maxTokens,
    promptTemplate,
    tokenCounter,
    packetRenderer,
    rawRenderer,
  };

  const outcomes = new Map<string, QaOutcome>();
  const readerAbstentionByQuestionId = new Map<string, boolean>();
  let readerCalls = 0;
  let judgeCalls = 0;
  let readerErrors = 0;
  let judgeErrors = 0;

  for (const item of dataset.items) {
    const retrieval = resolved.get(item.questionId);
    if (retrieval === undefined) {
      throw new Error(`missing retrieval result for question ${item.questionId}`);
    }
    const packed = packReaderContext(item, retrieval.passages, packingConfig);
    const blindQuery = buildBlindLongMemEvalQuery(item);
    const readerRequest: P63ReaderRequest = {
      ...blindQuery,
      retrievedSessions: packed.retrievedSessions,
      prompt: packed.prompt,
      context: packed.context,
      promptTemplate,
      promptHash,
      contextTokens: packed.contextTokens,
      serializedPromptTokens: packed.serializedPromptTokens,
      maxTokens,
    };

    let reply: P63AnswerReaderReply | undefined;
    let readerError: string | undefined;
    readerCalls += 1;
    try {
      reply = await options.reader.read(readerRequest);
    } catch (error) {
      readerError = error instanceof Error ? error.message : String(error);
      readerErrors += 1;
    }

    const predictedAnswer =
      readerError === undefined && reply !== undefined
        ? typeof reply.answer === "string"
          ? reply.answer
          : String(reply.answer ?? "")
        : "";
    const nonEmptyPrediction = predictedAnswer.trim().length > 0;
    const readerAbstained =
      readerError === undefined &&
      reply !== undefined &&
      (reply.abstain === true ||
        (nonEmptyPrediction &&
          (isAbstentionAnswer(predictedAnswer) || isHarnessAbstention(predictedAnswer))));

    let citedSessionIds: string[] | undefined;
    if (readerError === undefined && reply !== undefined && Array.isArray(reply.citedSessionIds)) {
      const deduped: string[] = [];
      const seenCited = new Set<string>();
      for (const rawCited of reply.citedSessionIds) {
        if (typeof rawCited !== "string") continue;
        const id = rawCited.trim();
        if (id.length === 0 || seenCited.has(id)) continue;
        seenCited.add(id);
        deduped.push(id);
      }
      citedSessionIds = deduped;
    }
    const citationProvided = citedSessionIds !== undefined && citedSessionIds.length > 0;
    const includedSet = new Set(packed.includedSessionIds);
    const goldSet = new Set(item.goldSessionIds);
    const citedValidCount =
      citedSessionIds === undefined
        ? 0
        : citedSessionIds.filter((id) => includedSet.has(id)).length;
    const citedGoldCount =
      citedSessionIds === undefined
        ? 0
        : citedSessionIds.filter((id) => goldSet.has(id)).length;

    let judgedCorrect = false;
    let judgeError: string | undefined;
    if (readerError === undefined) {
      judgeCalls += 1;
      try {
        const verdict = await options.judge.judge({
          questionId: item.questionId,
          question: item.question,
          questionType: item.questionType,
          goldAnswer: item.answer,
          isAbstention: item.isAbstention,
          predictedAnswer,
          readerAbstained,
        });
        if (typeof verdict?.correct !== "boolean") {
          throw new Error(`judge ${options.judge.id} returned a non-boolean verdict`);
        }
        judgedCorrect = verdict.correct;
      } catch (error) {
        judgeError = error instanceof Error ? error.message : String(error);
        judgeErrors += 1;
        judgedCorrect = false;
      }
    }

    readerAbstentionByQuestionId.set(item.questionId, readerAbstained);
    outcomes.set(item.questionId, {
      readerAbstained,
      predictedAnswer,
      judgedCorrect,
      ...(citedSessionIds !== undefined ? { citedSessionIds } : {}),
      citationProvided,
      citedValidCount,
      citedGoldCount,
      contextTokens: packed.contextTokens,
      serializedPromptTokens: packed.serializedPromptTokens,
      includedSessionIds: packed.includedSessionIds,
      omittedSessionIds: packed.omittedSessionIds,
      truncated: packed.truncated,
      contextSha256: packed.contextSha256,
      promptSha256: packed.promptSha256,
      ...(readerError !== undefined ? { readerError } : {}),
      ...(judgeError !== undefined ? { judgeError } : {}),
    });
  }

  const retrieval = buildRetrievalMetrics(dataset.items, resolved, {
    seed,
    resamples,
    readerAbstentionByQuestionId,
  });

  const items: P63FixedReaderQaItemResult[] = retrieval.perItem.map((metricItem) => {
    const outcome = outcomes.get(metricItem.questionId);
    if (outcome === undefined) {
      throw new Error(`internal error: missing QA outcome for ${metricItem.questionId}`);
    }
    return {
      ...metricItem,
      readerAbstained: outcome.readerAbstained,
      predictedAnswer: outcome.predictedAnswer,
      judgedCorrect: outcome.judgedCorrect,
      citationProvided: outcome.citationProvided,
      ...(outcome.citedSessionIds !== undefined
        ? { citedSessionIds: outcome.citedSessionIds }
        : {}),
      citedValidCount: outcome.citedValidCount,
      citedGoldCount: outcome.citedGoldCount,
      contextTokens: outcome.contextTokens,
      serializedPromptTokens: outcome.serializedPromptTokens,
      includedSessionIds: outcome.includedSessionIds,
      omittedSessionIds: outcome.omittedSessionIds,
      truncated: outcome.truncated,
      contextSha256: outcome.contextSha256,
      promptSha256: outcome.promptSha256,
      ...(outcome.readerError !== undefined ? { readerError: outcome.readerError } : {}),
      ...(outcome.judgeError !== undefined ? { judgeError: outcome.judgeError } : {}),
    };
  });

  const answerableItems = items.filter((item) => item.split === "answerable");
  const abstentionItems = items.filter((item) => item.split === "abstention");

  const perCategoryQa: Record<string, P63CategoryQaMetrics> = {};
  const qaCategoryMeans: number[] = [];
  for (const type of LONG_MEM_EVAL_QUESTION_TYPES) {
    const rows = answerableItems.filter((item) => item.questionType === type);
    const summary = summarizeBootstrap(
      rows.map((item) => (item.judgedCorrect ? 1 : 0)),
      seed,
      resamples,
    );
    perCategoryQa[type] = {
      n: rows.length,
      accuracy: summary,
      lowSampleWarning: lowSampleWarning(rows.length),
    };
    if (rows.length > 0) qaCategoryMeans.push(summary.mean);
  }
  const overallQa = summarizeBootstrap(
    answerableItems.map((item) => (item.judgedCorrect ? 1 : 0)),
    seed,
    resamples,
  );
  const qa: P63QaMetrics = {
    n: answerableItems.length,
    accuracy: overallQa,
    macroAccuracy: meanOf(qaCategoryMeans),
    macroCategoryCount: qaCategoryMeans.length,
    perCategory: perCategoryQa,
    readerAbstention: summarizeAbstentionRate(answerableItems.map((item) => item.readerAbstained)),
    citation: computeCitationMetrics(answerableItems),
    lowSampleWarning: lowSampleWarning(answerableItems.length),
    readerModel: options.reader.id,
    judgeModel: options.judge.id,
  };

  const judgedAbstention = summarizeAbstentionRate(
    abstentionItems.map((item) => item.judgedCorrect),
  );
  const abstention: P63QaAbstentionMetrics = {
    ...retrieval.abstention,
    judged: judgedAbstention,
  };

  const maxObservedContextTokens = items.reduce(
    (max, item) => Math.max(max, item.contextTokens),
    0,
  );
  const maxObservedSerializedPromptTokens = items.reduce(
    (max, item) => Math.max(max, item.serializedPromptTokens),
    0,
  );
  const truncatedItems = items.filter((item) => item.truncated).length;
  const budget: P63FixedReaderQaBudget = {
    maxTokens,
    tokenCounter: tokenCounterLabel,
    maxObservedContextTokens,
    maxObservedSerializedPromptTokens,
    allWithinBudget: items.every(
      (item) =>
        item.serializedPromptTokens <= maxTokens && item.contextTokens <= maxTokens,
    ),
    truncatedItems,
  };

  const accounting: P63FixedReaderQaAccounting = {
    items: items.length,
    readerCalls,
    judgeCalls,
    providerErrors: readerErrors + judgeErrors,
    readerErrors,
    judgeErrors,
    truncatedItems,
    totalSerializedPromptTokens: items.reduce(
      (sum, item) => sum + item.serializedPromptTokens,
      0,
    ),
    totalContextTokens: items.reduce((sum, item) => sum + item.contextTokens, 0),
  };

  const answerableQuestions = answerableItems.length;
  const abstentionQuestions = abstentionItems.length;
  const totalSessions = dataset.items.reduce((sum, item) => sum + item.sessions.length, 0);
  const datasetSummary: P63FixedReaderQaDatasetSummary = {
    ...(dataset.variant !== undefined ? { variant: dataset.variant } : {}),
    ...(dataset.sourceFile !== undefined ? { sourceFile: dataset.sourceFile } : {}),
    ...(dataset.splitHash !== undefined ? { splitHash: dataset.splitHash } : {}),
    ...(dataset.contentSha256 !== undefined ? { contentSha256: dataset.contentSha256 } : {}),
    totalQuestions: dataset.items.length,
    answerableQuestions,
    abstentionQuestions,
    totalSessions,
  };

  const caveats: string[] = [
    "Retrieval metrics cover the 6 official answerable question types only; `_abs` never enters a retrieval denominator.",
    "`allGoldSupportAt5` is 1 iff ALL required gold sessions appear in the top 5; `anyGoldSupportAt5` is 1 iff at least one does; micro gold-slot `recallAt5` is total gold slots hit / total required gold slots.",
    "Strict empty-retrieval `_abs` abstention (`retrievedSessionIds.length === 0`) and reader abstention are reported separately with an explicit cross-tab.",
    "Judge calibration is enforced before scoring: >= 30 human-pass + >= 30 human-fail cases, TPR >= 0.90, TNR >= 0.85, order-swap pass-rate delta < 3 pp.",
    `All-in serialized prompt budget is ${maxTokens} tokens including the context envelope and question (${tokenCounterLabel}).`,
  ];

  return {
    schema: P63_LME_QA_SCHEMA,
    readerModel: options.reader.id,
    judgeModel: options.judge.id,
    contextMode,
    promptTemplate,
    promptHash,
    maxTokens,
    tokenCounter: tokenCounterLabel,
    judgeCalibration: calibration,
    dataset: datasetSummary,
    retrieval,
    qa,
    abstention,
    items,
    budget,
    accounting,
    seed,
    resamples,
    executedAt: options.executedAt ?? new Date().toISOString(),
    caveats,
  };
}

/**
 * Run a fixed reader over prepared LongMemEval items with a calibrated judge.
 * Retrieval can be supplied as ranked IDs/passages per question or as a
 * pluggable resolver. Reader input uses the serialized packet (default) or raw
 * unlabelled context under `maxTokens` (default 4,096, all-in prompt budget).
 */
export async function runFixedReaderQa(
  input: LongMemEvalQaDatasetInput,
  options: P63FixedReaderQaOptions,
): Promise<P63FixedReaderQaResult> {
  const dataset = normalizeQaDataset(input);
  assertJudgeCalibration(options.judge, options.judgeCalibration);
  const resolved = await resolveRetrievalAsync(dataset.items, options.retrieval);
  return runFixedReaderQaResolved(dataset, resolved, options);
}

/* ------------------------------------------------------------------ packet vs raw ablation */

export interface P63PacketVsRawAblationOptions
  extends Omit<P63FixedReaderQaOptions, "contextMode"> {}

export interface P63PacketVsRawAblationFairness {
  readerId: string;
  judgeId: string;
  promptHash: string;
  sameReader: boolean;
  sameJudge: boolean;
  sameRetrieval: boolean;
  samePromptTemplate: boolean;
  identicalBudget: boolean;
  budgetTokens: number;
  tokenCounter: string;
  bothWithinBudget: boolean;
  packetMaxObservedSerializedPromptTokens: number;
  rawMaxObservedSerializedPromptTokens: number;
  contextsCompared: number;
  contextsDifferent: number;
}

export interface P63PacketVsRawAblationResult {
  schema: typeof P63_LME_QA_ABLATION_SCHEMA;
  arms: {
    packet: P63FixedReaderQaResult;
    raw: P63FixedReaderQaResult;
  };
  paired: PairedContinuousResult;
  accuracy: {
    n: number;
    packet: number;
    raw: number;
    deltaPacketMinusRaw: number;
  };
  fairness: P63PacketVsRawAblationFairness;
  judgeCalibration: JudgeCalibrationResult;
  seed: number;
  resamples: number;
  executedAt: string;
  caveats: string[];
}

function accuracyMap(result: P63FixedReaderQaResult): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of result.items) {
    if (item.split !== "answerable") continue;
    map.set(item.questionId, item.judgedCorrect ? 1 : 0);
  }
  return map;
}

/**
 * Paired packet-vs-raw ablation: identical reader, judge, retrieval ranking,
 * prompt template and serialized token budget; only the context rendering
 * differs (citation-complete evidence packets vs raw unlabelled passages).
 */
export async function runPacketVsRawAblation(
  input: LongMemEvalQaDatasetInput,
  options: P63PacketVsRawAblationOptions,
): Promise<P63PacketVsRawAblationResult> {
  const dataset = normalizeQaDataset(input);
  const calibration = assertJudgeCalibration(options.judge, options.judgeCalibration);
  const maxTokens = options.maxTokens ?? DEFAULT_LME_QA_MAX_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Error("maxTokens must be a positive integer");
  }
  const seed = options.seed ?? 42;
  const resamples = options.resamples ?? 2000;
  const executedAt = options.executedAt ?? new Date().toISOString();
  const resolved = await resolveRetrievalAsync(dataset.items, options.retrieval);
  const commonOptions: P63FixedReaderQaOptions = {
    ...options,
    maxTokens,
    seed,
    resamples,
    executedAt,
  };

  const packet = await runFixedReaderQaResolved(dataset, resolved, {
    ...commonOptions,
    contextMode: "packet",
  });
  const raw = await runFixedReaderQaResolved(dataset, resolved, {
    ...commonOptions,
    contextMode: "raw",
  });

  const rawMap = accuracyMap(raw);
  const packetMap = accuracyMap(packet);
  const paired = pairedContinuousCompare(rawMap, packetMap, { seed, resamples });

  let contextsCompared = 0;
  let contextsDifferent = 0;
  const rawByQuestion = new Map(raw.items.map((item) => [item.questionId, item]));
  for (const packetItem of packet.items) {
    const rawItem = rawByQuestion.get(packetItem.questionId);
    if (rawItem === undefined) continue;
    if (packetItem.includedSessionIds.length === 0 && rawItem.includedSessionIds.length === 0) {
      continue;
    }
    contextsCompared += 1;
    if (packetItem.contextSha256 !== rawItem.contextSha256) contextsDifferent += 1;
  }

  const fairness: P63PacketVsRawAblationFairness = {
    readerId: options.reader.id,
    judgeId: options.judge.id,
    promptHash: packet.promptHash,
    sameReader: packet.readerModel === raw.readerModel,
    sameJudge: packet.judgeModel === raw.judgeModel,
    sameRetrieval: true,
    samePromptTemplate:
      packet.promptTemplate === raw.promptTemplate && packet.promptHash === raw.promptHash,
    identicalBudget:
      packet.maxTokens === raw.maxTokens &&
      packet.tokenCounter === raw.tokenCounter &&
      packet.budget.maxTokens === maxTokens &&
      raw.budget.maxTokens === maxTokens,
    budgetTokens: maxTokens,
    tokenCounter: packet.tokenCounter,
    bothWithinBudget: packet.budget.allWithinBudget && raw.budget.allWithinBudget,
    packetMaxObservedSerializedPromptTokens: packet.budget.maxObservedSerializedPromptTokens,
    rawMaxObservedSerializedPromptTokens: raw.budget.maxObservedSerializedPromptTokens,
    contextsCompared,
    contextsDifferent,
  };

  return {
    schema: P63_LME_QA_ABLATION_SCHEMA,
    arms: { packet, raw },
    paired,
    accuracy: {
      n: paired.n,
      packet: packet.qa.accuracy.mean,
      raw: raw.qa.accuracy.mean,
      deltaPacketMinusRaw: round6(packet.qa.accuracy.mean - raw.qa.accuracy.mean),
    },
    fairness,
    judgeCalibration: calibration,
    seed,
    resamples,
    executedAt,
    caveats: [
      `Both arms share the same reader, judge, retrieval ranking, prompt template and ${maxTokens}-token all-in serialized budget.`,
      "Packet arm renders citation-complete evidence packets (session id/date/score + body); raw arm renders only unlabelled session bodies with opaque passage IDs.",
      "Fairness means identical budget, not identical token usage: packet metadata consumes budget and can fit less body text than raw passages.",
      "Paired comparison uses answerable questions with exact matching question IDs; abstention accuracy is reported separately per arm.",
    ],
  };
}
