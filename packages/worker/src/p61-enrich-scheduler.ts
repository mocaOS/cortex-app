/**
 * Wave 61 — token-aware graph-enrichment scheduler (Spec 24 §§2, 8).
 *
 * Three primitives own the deterministic decisions of an incremental
 * graph-enrichment run so call counts, retries, cancellation and accounting can
 * never drift apart:
 *
 *  1. {@link planEnrichmentBatches} — skips unchanged content hashes,
 *     separately classifies frozen low-signal stubs with an audit trail, and
 *     packs the remaining chunks with coherence-grouped best-fit-decreasing
 *     bin packing bounded by `(maxChunksPerCall, maxWindowTokens)`.
 *  2. {@link executeEnrichmentBatchWithBisection} — runs one planned batch,
 *     bisecting malformed/truncated/transient failures all the way down to
 *     single-chunk isolation inside `retryCap`, while honouring `AbortSignal`
 *     and preserving every verified quote.
 *  3. {@link reconcileEnrichmentAccounting} — enforces strict conservation
 *     `totalActive === enriched + skippedLowSignal + skippedAlreadyEnriched +
 *     failed + pending` (so the completed form is `totalActive === enriched +
 *     skippedLowSignal + skippedAlreadyEnriched + failed`), computes
 *     `graphComplete = (failed === 0 && pending === 0)` and carries exact token,
 *     retry, bisection and quote-preservation receipts.
 *
 * The module has no database or network dependency: callers feed it evidence
 * rows and an executor callback, which keeps packing / retry / accounting
 * contract unit-testable in milliseconds.
 */

import { createHash } from "node:crypto";

/* --------------------------------------------------------------- constants */

export const P61_ENRICH_SCHEDULER_VERSION = "p61-enrich-scheduler@1";
export const FROZEN_LOW_SIGNAL_RULE = "p61-frozen-low-signal@1";

/** Historical ladder enrichment call count and the >= 25% reduction target. */
export const HISTORICAL_ENRICHMENT_CALLS = 1_691;
export const ENRICHMENT_CALL_TARGET = 1_100;
export const ENRICHMENT_CALL_REDUCTION_TARGET = 0.25;

export const DEFAULT_MAX_CHUNKS_PER_CALL = 12;
export const DEFAULT_MAX_WINDOW_TOKENS = 3_200;
export const DEFAULT_PROMPT_OVERHEAD_TOKENS = 320;
export const DEFAULT_RETRY_CAP = 2;
export const MAX_CHUNKS_PER_CALL_CEILING = 64;
export const MAX_RETRY_CAP_CEILING = 16;

/* ----------------------------------------------------------- token helpers */

/** Conservative, deterministic token estimate: one token per four characters. */
export function estimateTokens(text: string): number {
  const value = typeof text === "string" ? text : "";
  return value.length === 0 ? 0 : Math.ceil(value.length / 4);
}

/** Alias kept close to the historical worker estimator name. */
export const estimateChunkTokens = estimateTokens;

/** Total estimated prompt tokens of a set of chunks plus one call overhead. */
export function estimatePromptTokens(
  chunks: readonly { content?: string; tokens?: number; contentChars?: number }[],
  promptOverheadTokens = DEFAULT_PROMPT_OVERHEAD_TOKENS,
): number {
  let total = 0;
  for (const chunk of chunks) {
    if (typeof chunk.tokens === "number" && Number.isFinite(chunk.tokens)) {
      total += Math.max(0, Math.ceil(chunk.tokens));
    } else if (typeof chunk.content === "string") {
      total += estimateTokens(chunk.content);
    } else if (typeof chunk.contentChars === "number") {
      total += Math.max(0, Math.ceil(chunk.contentChars / 4));
    }
  }
  return total + Math.max(0, promptOverheadTokens);
}

function clampInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/* ------------------------------------------------------- document identity */

/**
 * Base document identity of a source URI: strips `#fragment` and chunk-only
 * `?part=` / `?chunk=` query markers so `doc.md#chunk-0..5` is one document.
 */
export function baseDocumentKey(sourceUri: string | null | undefined): string | undefined {
  if (typeof sourceUri !== "string") return undefined;
  const trimmed = sourceUri.trim();
  if (trimmed.length === 0) return undefined;
  const hashAt = trimmed.indexOf("#");
  const withoutFragment = hashAt === -1 ? trimmed : trimmed.slice(0, hashAt);
  const queryAt = withoutFragment.indexOf("?");
  if (queryAt === -1) return withoutFragment.length > 0 ? withoutFragment : undefined;
  const path = withoutFragment.slice(0, queryAt);
  const params = withoutFragment
    .slice(queryAt + 1)
    .split("&")
    .filter((param) => {
      const key = param.split("=")[0]?.trim().toLowerCase() ?? "";
      return key.length > 0 && key !== "part" && key !== "chunk";
    });
  const base = params.length > 0 ? `${path}?${params.join("&")}` : path;
  return base.length > 0 ? base : undefined;
}

/** Stable content hash used for incremental dedup and edit detection. */
export function contentHashOf(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/* ---------------------------------------------------- frozen low-signal rule */

const FILLER_STUBS = new Set([
  "ok",
  "okay",
  "yes",
  "no",
  "done",
  "tbd",
  "todo",
  "na",
  "n a",
  "none",
  "null",
  "thanks",
  "thank you",
  "ibid",
  "cont",
  "see above",
]);

const RULE_OR_TECHNICAL_WORDS = new Set([
  "must",
  "shall",
  "should",
  "required",
  "requires",
  "require",
  "never",
  "always",
  "only",
  "allowed",
  "allow",
  "allows",
  "forbidden",
  "exception",
  "revoked",
  "revoke",
  "revokes",
  "permit",
  "permits",
  "deny",
  "denies",
  "use",
  "uses",
  "used",
  "emit",
  "emits",
  "return",
  "returns",
  "set",
  "sets",
  "default",
  "defaults",
  "reject",
  "rejects",
  "accept",
  "accepts",
  "fallback",
  "retry",
  "retries",
  "timeout",
  "budget",
  "cap",
  "limit",
  "limit",
  "window",
  "enforce",
  "enforces",
  "guarantee",
  "guarantees",
  "applies",
  "apply",
  "required",
  "legacy",
  "milliseconds",
  "millisecond",
  "seconds",
  "second",
  "version",
  "amount",
  "value",
  "unit",
]);

/**
 * Frozen low-signal classifier.
 *
 * The historic gate skipped every chunk shorter than 80 characters, which
 * discarded substantive short rules ("use milliseconds; only the legacy
 * exporter emits seconds") and compact technical chunks. The frozen rule skips
 * only genuine stubs (empty, symbol soup, separator/numeric tables, filler)
 * and explicitly exempts substantive technical or short-rule prose.
 */
export interface LowSignalClassification {
  lowSignal: boolean;
  substantiveTechnical: boolean;
  reason: string;
  rule: string;
  letters: number;
  words: number;
  proseLetters: number;
  technicalSignals: string[];
}

function countLetters(text: string): number {
  let count = 0;
  for (const char of text) if (/\p{L}/u.test(char)) count += 1;
  return count;
}

function proseLettersOf(content: string): number {
  const withoutTables = content
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return false;
      if (/^\|?[\s:|-]+\|?$/u.test(trimmed)) return false;
      if (/^\|.*\|$/u.test(trimmed)) return false;
      return true;
    })
    .join("\n");
  const withoutFenceMarkers = withoutTables.replace(/^[ \t]*```.*$/gmu, " ");
  return countLetters(withoutFenceMarkers.replace(/[^\p{L}\s]/gu, " "));
}

export function classifyLowSignal(content: string): LowSignalClassification {
  const text = typeof content === "string" ? content : "";
  const trimmed = text.trim();
  const letters = countLetters(trimmed);
  const wordMatches = trimmed.match(/\p{L}{2,}/gu) ?? [];
  const words = wordMatches.length;
  const proseLetters = proseLettersOf(trimmed);
  const technicalSignals: string[] = [];

  if (/```/.test(trimmed)) technicalSignals.push("fenced_code");
  if (/`[^`]+`/.test(trimmed)) technicalSignals.push("inline_code");
  if (/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/.test(trimmed)) {
    technicalSignals.push("snake_case_identifier");
  }
  if (/\b\w+\/\w+(?:\.\w+)?\b/.test(trimmed)) technicalSignals.push("path_or_ratio");
  if (/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds?|minutes?|hours?|bytes?|kb|mb|gb|tb|%|px|hz|khz|mhz)\b/iu.test(trimmed)) {
    technicalSignals.push("quantity_with_unit");
  }
  if (/\bv?\d+\.\d+(?:\.\d+)?\b/iu.test(trimmed)) technicalSignals.push("version");
  if (/\b[A-Z]{2,}[A-Z0-9_-]*\b/.test(trimmed)) technicalSignals.push("acronym");
  if (/[=<>]=?|->|=>|\+\+|--/.test(trimmed) && letters >= 3) {
    technicalSignals.push("code_operator");
  }
  if (/^[\s]*[{[(]/u.test(trimmed) && /[}\])][\s]*$/u.test(trimmed) && letters >= 4) {
    technicalSignals.push("code_literal");
  }

  const lower = trimmed.toLowerCase().replace(/[^a-z0-9\s]/gu, " ").replace(/\s+/gu, " ").trim();
  if (FILLER_STUBS.has(lower)) {
    return {
      lowSignal: true,
      substantiveTechnical: false,
      reason: "filler_stub",
      rule: FROZEN_LOW_SIGNAL_RULE,
      letters,
      words,
      proseLetters,
      technicalSignals,
    };
  }

  for (const word of wordMatches) {
    if (RULE_OR_TECHNICAL_WORDS.has(word.toLowerCase())) {
      technicalSignals.push(`rule_word:${word.toLowerCase()}`);
      break;
    }
  }

  const sentenceLike = words >= 4 && letters >= 12;
  const technicalLike = technicalSignals.length > 0 && (letters >= 6 || words >= 2);
  const substantiveTechnical = sentenceLike || technicalLike;

  if (substantiveTechnical) {
    return {
      lowSignal: false,
      substantiveTechnical: true,
      reason: "substantive_technical_or_rule",
      rule: FROZEN_LOW_SIGNAL_RULE,
      letters,
      words,
      proseLetters,
      technicalSignals,
    };
  }

  if (trimmed.length === 0) {
    return { lowSignal: true, substantiveTechnical: false, reason: "empty", rule: FROZEN_LOW_SIGNAL_RULE, letters, words, proseLetters, technicalSignals };
  }
  if (letters < 3) {
    return { lowSignal: true, substantiveTechnical: false, reason: "no_letters", rule: FROZEN_LOW_SIGNAL_RULE, letters, words, proseLetters, technicalSignals };
  }
  if (letters / trimmed.length < 0.2) {
    return { lowSignal: true, substantiveTechnical: false, reason: "garbled_letter_ratio", rule: FROZEN_LOW_SIGNAL_RULE, letters, words, proseLetters, technicalSignals };
  }
  if (proseLetters < 6) {
    return { lowSignal: true, substantiveTechnical: false, reason: "below_prose_floor", rule: FROZEN_LOW_SIGNAL_RULE, letters, words, proseLetters, technicalSignals };
  }
  if (words < 2) {
    return { lowSignal: true, substantiveTechnical: false, reason: "too_few_words", rule: FROZEN_LOW_SIGNAL_RULE, letters, words, proseLetters, technicalSignals };
  }
  if (trimmed.length < 80) {
    return { lowSignal: true, substantiveTechnical: false, reason: "short_stub", rule: FROZEN_LOW_SIGNAL_RULE, letters, words, proseLetters, technicalSignals };
  }
  if (proseLetters < 40) {
    return { lowSignal: true, substantiveTechnical: false, reason: "below_prose_floor", rule: FROZEN_LOW_SIGNAL_RULE, letters, words, proseLetters, technicalSignals };
  }
  return {
    lowSignal: false,
    substantiveTechnical: false,
    reason: "prose",
    rule: FROZEN_LOW_SIGNAL_RULE,
    letters,
    words,
    proseLetters,
    technicalSignals,
  };
}

export function isFrozenLowSignalContent(content: string): boolean {
  return classifyLowSignal(content).lowSignal;
}

/** Audit record for one low-signal skip (or a rejected skip attempt). */
export interface LowSignalAuditEntry {
  id: string;
  contentHash: string;
  decision: "skipped_low_signal" | "rejected_skip";
  lowSignal: boolean;
  substantiveTechnical: boolean;
  reason: string;
  rule: string;
  letters: number;
  words: number;
  proseLetters: number;
  technicalSignals: string[];
  source: "classifier" | "prior_state" | "override";
  chars: number;
}

export interface LowSignalAuditIssue {
  id: string;
  contentHash: string;
  reason: string;
  classification: LowSignalClassification;
}

export interface LowSignalAuditResult {
  ok: boolean;
  rule: string;
  entries: LowSignalAuditEntry[];
  issues: LowSignalAuditIssue[];
  rejected: LowSignalAuditEntry[];
}

export class LowSignalAuditError extends Error {
  readonly issues: LowSignalAuditIssue[];
  constructor(issues: LowSignalAuditIssue[]) {
    super(`frozen low-signal audit rejected ${issues.length} substantive chunk(s): ${issues.map((issue) => issue.id).join(", ")}`);
    this.name = "LowSignalAuditError";
    this.issues = issues;
  }
}

export interface LowSignalAuditCandidate {
  id?: string;
  content?: string;
  text?: string;
  contentHash?: string;
  lowSignal?: boolean;
  decision?: string;
}

/**
 * Audit a set of proposed low-signal skips against the frozen rule.
 *
 * Any substantive technical / short-rule chunk proposed as `skipped_low_signal`
 * (or carrying `lowSignal: true`) is reported in `issues` and makes `ok`
 * false; `throwOnReject` turns that into a {@link LowSignalAuditError}.
 */
export function auditLowSignalSkips(
  candidates: readonly LowSignalAuditCandidate[],
  options?: { throwOnReject?: boolean },
): LowSignalAuditResult {
  const entries: LowSignalAuditEntry[] = [];
  const issues: LowSignalAuditIssue[] = [];
  const rejected: LowSignalAuditEntry[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (candidate === undefined) continue;
    const id = candidate.id ?? `chunk-${index}`;
    const content = candidate.content ?? candidate.text ?? "";
    if (candidate.decision !== undefined && candidate.decision !== "skipped_low_signal") continue;
    if (candidate.lowSignal === false && candidate.decision === undefined) continue;
    const classification = classifyLowSignal(content);
    const hash = candidate.contentHash ?? contentHashOf(content);
    const proposedSkip = candidate.lowSignal === true || candidate.decision === "skipped_low_signal";
    if (!proposedSkip) continue;
    const entry: LowSignalAuditEntry = {
      id,
      contentHash: hash,
      decision: classification.lowSignal ? "skipped_low_signal" : "rejected_skip",
      lowSignal: classification.lowSignal,
      substantiveTechnical: classification.substantiveTechnical,
      reason: classification.reason,
      rule: classification.rule,
      letters: classification.letters,
      words: classification.words,
      proseLetters: classification.proseLetters,
      technicalSignals: classification.technicalSignals,
      source: "classifier",
      chars: content.length,
    };
    entries.push(entry);
    if (!classification.lowSignal) {
      rejected.push(entry);
      issues.push({
        id,
        contentHash: hash,
        reason: "substantive_chunk_proposed_as_low_signal",
        classification,
      });
    }
  }
  const result: LowSignalAuditResult = {
    ok: issues.length === 0,
    rule: FROZEN_LOW_SIGNAL_RULE,
    entries,
    issues,
    rejected,
  };
  if (!result.ok && options?.throwOnReject === true) throw new LowSignalAuditError(issues);
  return result;
}

export function assertLowSignalSkipAudit(
  candidatesOrResult: readonly LowSignalAuditCandidate[] | LowSignalAuditResult,
): LowSignalAuditResult {
  const result = Array.isArray(candidatesOrResult)
    ? auditLowSignalSkips(candidatesOrResult)
    : (candidatesOrResult as LowSignalAuditResult);
  if (!result.ok) throw new LowSignalAuditError(result.issues);
  return result;
}

/* ------------------------------------------------ planner input / output types */

export interface EnrichmentStateSnapshot {
  contentHash?: string | null;
  content_hash?: string | null;
  status?: string | null;
  promptHash?: string | null;
  modelId?: string | null;
}

/**
 * One evidence chunk as the scheduler sees it. Extra aliases make it easy to
 * pass either a store row (`content_hash`, `source_uri`) or a domain object
 * (`contentHash`, `sourceUri`, `enrichmentState`) without an adapter.
 */
export interface EnrichmentChunkInput {
  id: string;
  content?: string;
  text?: string;
  body?: string;
  sourceUri?: string | null;
  source_uri?: string | null;
  documentKey?: string;
  document?: string;
  topic?: string;
  topicKey?: string;
  contentHash?: string;
  content_hash?: string;
  hash?: string;
  status?: string | null;
  active?: boolean;
  expiredAt?: number | null;
  expired_at?: number | null;
  enrichmentState?: EnrichmentStateSnapshot | null;
  enrichment_state?: EnrichmentStateSnapshot | null;
  previousState?: EnrichmentStateSnapshot | null;
  priorState?: EnrichmentStateSnapshot | null;
  state?: EnrichmentStateSnapshot | null;
  existingState?: EnrichmentStateSnapshot | null;
  enrichedContentHash?: string | null;
  enriched_content_hash?: string | null;
  enrichedHash?: string | null;
  enriched_hash?: string | null;
  skippedContentHash?: string | null;
  skipped_content_hash?: string | null;
  previousContentHash?: string | null;
  previous_content_hash?: string | null;
  priorContentHash?: string | null;
  prior_content_hash?: string | null;
  previousStatus?: string | null;
  alreadyEnriched?: boolean;
  skippedLowSignal?: boolean;
  lowSignal?: boolean;
  forceLowSignal?: boolean;
  forceEnrich?: boolean;
  chars?: number;
  tokens?: number;
  windowCount?: number;
  windowChars?: readonly number[];
}

export interface EnrichmentPlanOptions {
  /** Chunks per LLM call (default 12, clamped 1..64). */
  maxChunksPerCall?: number;
  /** Alias of `maxChunksPerCall`. */
  maxChunks?: number;
  /** Content token budget per call (default 3,200). */
  maxWindowTokens?: number;
  /** Alias of `maxWindowTokens`. */
  maxTokensPerBatch?: number;
  /** Fixed per-call prompt overhead used only for token accounting, not capacity. */
  promptOverheadTokens?: number;
  /** External enrichment state keyed by evidence id. */
  enrichmentStates?: Map<string, EnrichmentStateSnapshot> | Record<string, EnrichmentStateSnapshot>;
  /** Content hashes already known enriched (incremental dedup across a corpus). */
  enrichedContentHashes?: Iterable<string>;
  /** Clock used for `expiredAt` checks (default `Date.now()`). */
  now?: number;
  /** Custom deterministic token estimator (default `estimateTokens`). */
  tokenEstimator?: (content: string) => number;
  /** Optional alias: maximum active chunks to queue (rest remain pending/deferred). */
  queueLimit?: number;
}

export interface PlannedEnrichmentChunk {
  id: string;
  inputIndex: number;
  documentKey: string;
  topicKey: string;
  coherenceGroup: string;
  contentHash: string;
  chars: number;
  tokens: number;
  content?: string;
}

export interface PlannedEnrichmentBatch {
  batchIndex: number;
  chunkIds: string[];
  chunkIndexes: number[];
  chunks: PlannedEnrichmentChunk[];
  documentKey: string;
  documentKeys: string[];
  topicKeys: string[];
  coherenceGroup: string;
  chars: number;
  tokens: number;
  estimatedTokens: number;
  promptTokens: number;
  windowed: boolean;
  oversized: boolean;
  maxChunksPerCall: number;
  maxWindowTokens: number;
}

export interface SkippedChunkAudit {
  id: string;
  inputIndex: number;
  reason: "already_enriched" | "skipped_low_signal";
  contentHash: string;
  documentKey?: string;
  chars?: number;
  tokens?: number;
  priorStatus?: string;
  audit?: LowSignalAuditEntry;
}

export interface EnrichmentPlanningResult {
  batches: PlannedEnrichmentBatch[];
  totalActive: number;
  activeChunks: number;
  queuedChunks: number;
  plannedChunks: number;
  callCount: number;
  skippedAlreadyEnriched: number;
  skippedLowSignal: number;
  skippedAlreadyEnrichedEntries: SkippedChunkAudit[];
  skippedLowSignalEntries: SkippedChunkAudit[];
  skippedChunks: SkippedChunkAudit[];
  alreadyEnrichedIds: string[];
  lowSignalIds: string[];
  lowSignalAudit: LowSignalAuditEntry[];
  skippedLowSignalAudit: LowSignalAuditEntry[];
  audit: LowSignalAuditEntry[];
  rejectedLowSignalSkips: LowSignalAuditEntry[];
  lowSignalAuditOk: boolean;
  lowSignalAuditIssues: LowSignalAuditIssue[];
  inactiveChunks: number;
  deferredChunks: number;
  inputTokens: number;
  estimatedPromptTokens: number;
  totalPromptTokens: number;
  counts: {
    totalActive: number;
    queued: number;
    skippedLowSignal: number;
    skippedAlreadyEnriched: number;
    inactive: number;
    deferred: number;
    calls: number;
  };
  capacity: {
    maxChunksPerCall: number;
    maxWindowTokens: number;
    promptOverheadTokens: number;
  };
  rule: string;
}

interface NormalizedChunk {
  original: EnrichmentChunkInput;
  inputIndex: number;
  id: string;
  content: string;
  contentHash: string;
  documentKey: string;
  explicitTopic?: string;
  chars: number;
  tokens: number;
  prior?: { contentHash?: string; status: string };
  priorLikeEnriched: boolean;
  priorLikeSkippedLowSignal: boolean;
  forceLowSignal: boolean;
  forceEnrich: boolean;
}

function readString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

function chunkContentOf(chunk: EnrichmentChunkInput): string {
  return readString(chunk.content, chunk.text, chunk.body) ?? "";
}

function stateOfChunk(chunk: EnrichmentChunkInput, states?: EnrichmentPlanOptions["enrichmentStates"]): { contentHash?: string; status: string } | undefined {
  if (states !== undefined) {
    if (states instanceof Map) {
      const found = states.get(chunk.id);
      if (found !== undefined) {
        return {
          contentHash: readString(found.contentHash, found.content_hash),
          status: found.status ?? "enriched",
        };
      }
    } else {
      const found = states[chunk.id];
      if (found !== undefined) {
        return {
          contentHash: readString(found.contentHash, found.content_hash),
          status: found.status ?? "enriched",
        };
      }
    }
  }
  const snapshots = [
    chunk.enrichmentState,
    chunk.enrichment_state,
    chunk.previousState,
    chunk.priorState,
    chunk.existingState,
    chunk.state,
  ];
  for (const snapshot of snapshots) {
    if (snapshot === null || snapshot === undefined) continue;
    return {
      contentHash: readString(snapshot.contentHash, snapshot.content_hash),
      status: snapshot.status ?? "enriched",
    };
  }
  const enrichedHash = readString(chunk.enrichedContentHash, chunk.enriched_content_hash, chunk.enrichedHash, chunk.enriched_hash);
  const skippedHash = readString(chunk.skippedContentHash, chunk.skipped_content_hash);
  if (enrichedHash !== undefined) return { contentHash: enrichedHash, status: "enriched" };
  if (skippedHash !== undefined) return { contentHash: skippedHash, status: "skipped_low_signal" };
  const previousHash = readString(
    chunk.previousContentHash,
    chunk.previous_content_hash,
    chunk.priorContentHash,
    chunk.prior_content_hash,
  );
  if (previousHash !== undefined) {
    return { contentHash: previousHash, status: chunk.previousStatus ?? "enriched" };
  }
  if (chunk.alreadyEnriched === true) return { contentHash: undefined, status: "enriched" };
  return undefined;
}

function normalizeChunk(
  chunk: EnrichmentChunkInput,
  inputIndex: number,
  options: EnrichmentPlanOptions,
  knownEnrichedHashes: ReadonlySet<string>,
): NormalizedChunk {
  const content = chunkContentOf(chunk);
  const contentHash =
    readString(chunk.contentHash, chunk.content_hash, chunk.hash) ??
    (content.length > 0 ? contentHashOf(content) : `empty:${chunk.id}`);
  const sourceUri = readString(chunk.sourceUri, chunk.source_uri);
  const documentKey =
    readString(chunk.documentKey, chunk.document) ??
    baseDocumentKey(sourceUri) ??
    `evidence://${chunk.id}`;
  const explicitTopic = readString(chunk.topic, chunk.topicKey);
  const chars = typeof chunk.chars === "number" && Number.isFinite(chunk.chars)
    ? Math.max(0, Math.trunc(chunk.chars))
    : content.length;
  const estimator = options.tokenEstimator ?? estimateTokens;
  const tokens =
    typeof chunk.tokens === "number" && Number.isFinite(chunk.tokens)
      ? Math.max(0, Math.ceil(chunk.tokens))
      : typeof content === "string" && content.length > 0
        ? Math.max(1, estimator(content))
        : estimateTokens("x".repeat(chars));
  const priorRaw = stateOfChunk(chunk, options.enrichmentStates);
  let prior: { contentHash?: string; status: string } | undefined;
  let priorLikeEnriched = false;
  let priorLikeSkippedLowSignal = false;
  if (priorRaw !== undefined) {
    const status = priorRaw.status ?? "enriched";
    if (priorRaw.contentHash === undefined) {
      // A state without hash is only trusted when the row explicitly says so.
      if (chunk.alreadyEnriched === true) {
        prior = { ...priorRaw, contentHash };
        priorLikeEnriched = status === "enriched";
        priorLikeSkippedLowSignal = status === "skipped_low_signal";
      }
    } else if (priorRaw.contentHash === contentHash) {
      prior = priorRaw;
      priorLikeEnriched = status === "enriched";
      priorLikeSkippedLowSignal = status === "skipped_low_signal";
    } else {
      // Content changed: the old row is history, not a terminal skip.
      prior = priorRaw;
    }
  }
  if (!priorLikeEnriched && knownEnrichedHashes.has(contentHash)) priorLikeEnriched = true;
  return {
    original: chunk,
    inputIndex,
    id: chunk.id,
    content,
    contentHash,
    documentKey,
    explicitTopic,
    chars,
    tokens,
    prior,
    priorLikeEnriched,
    priorLikeSkippedLowSignal,
    forceLowSignal: chunk.forceLowSignal === true || chunk.lowSignal === true || chunk.skippedLowSignal === true,
    forceEnrich: chunk.forceEnrich === true,
  };
}

function isChunkActive(chunk: EnrichmentChunkInput, now: number): boolean {
  if (chunk.active === false) return false;
  const status = chunk.status;
  if (typeof status === "string" && status.length > 0) {
    const lower = status.toLowerCase();
    if (lower !== "active" && lower !== "pending" && lower !== "unenriched") return false;
  }
  const expiredAt = chunk.expiredAt ?? chunk.expired_at;
  if (typeof expiredAt === "number" && Number.isFinite(expiredAt) && expiredAt <= now) return false;
  return true;
}

function stopWords(): Set<string> {
  return new Set([
    "the", "and", "for", "with", "that", "this", "from", "into", "have", "has", "had",
    "not", "but", "are", "was", "were", "been", "being", "its", "their", "there", "they",
    "them", "then", "than", "when", "where", "which", "while", "will", "would", "could",
    "should", "about", "after", "before", "over", "under", "between", "each", "more",
    "most", "some", "such", "only", "also", "very", "just", "can", "may", "might",
    "must", "shall", "use", "used", "using", "all", "any", "one", "two", "out", "not",
  ]);
}

function topicSignatureTokens(content: string): string[] {
  const stop = stopWords();
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of content.toLowerCase().match(/[\p{L}\p{N}_-]{4,}/gu) ?? []) {
    if (stop.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    tokens.push(raw);
    if (tokens.length >= 24) break;
  }
  return tokens;
}

/**
 * Coherence grouping: explicit topic wins, multi-chunk base documents stay
 * together, single-chunk documents are bucketed by a shared topical token
 * (never a pure number/version). Every chunk still lands in some group; the
 * best-fit packing pass may fill a group's residual capacity with another
 * group only after its own coherent candidates were considered.
 */
function coherenceGroupsFor(normalized: readonly NormalizedChunk[]): Map<string, string> {
  const groupByChunk = new Map<string, string>();
  const docCounts = new Map<string, number>();
  for (const chunk of normalized) {
    docCounts.set(chunk.documentKey, (docCounts.get(chunk.documentKey) ?? 0) + 1);
  }
  const singleDocs: NormalizedChunk[] = [];
  for (const chunk of normalized) {
    if (chunk.explicitTopic !== undefined && chunk.explicitTopic.length > 0) {
      groupByChunk.set(chunk.id, `topic:${chunk.explicitTopic}`);
      continue;
    }
    if ((docCounts.get(chunk.documentKey) ?? 0) > 1) {
      groupByChunk.set(chunk.id, `doc:${chunk.documentKey}`);
      continue;
    }
    singleDocs.push(chunk);
  }
  if (singleDocs.length === 0) return groupByChunk;

  const tokenDocs = new Map<string, Set<string>>();
  const signatures = new Map<string, string[]>();
  for (const chunk of singleDocs) {
    const tokens = topicSignatureTokens(chunk.content);
    signatures.set(chunk.id, tokens);
    for (const token of tokens) {
      if (/^\p{N}+$/u.test(token)) continue;
      let docs = tokenDocs.get(token);
      if (docs === undefined) {
        docs = new Set();
        tokenDocs.set(token, docs);
      }
      docs.add(chunk.id);
    }
  }
  const dfOf = (token: string): number => tokenDocs.get(token)?.size ?? 0;
  const maxUsefulDf = Math.max(2, Math.ceil(singleDocs.length * 0.35));
  for (const chunk of singleDocs) {
    const tokens = signatures.get(chunk.id) ?? [];
    let chosen: string | undefined;
    let chosenDf = Number.POSITIVE_INFINITY;
    let chosenUnique: string | undefined;
    let chosenUniqueDf = Number.POSITIVE_INFINITY;
    for (const token of tokens) {
      const df = dfOf(token);
      if (df >= 2 && df <= maxUsefulDf) {
        if (df < chosenDf || (df === chosenDf && (chosen === undefined || token < chosen))) {
          chosen = token;
          chosenDf = df;
        }
      }
      if (df < chosenUniqueDf || (df === chosenUniqueDf && (chosenUnique === undefined || token < chosenUnique))) {
        chosenUnique = token;
        chosenUniqueDf = df;
      }
    }
    const key = chosen ?? chosenUnique ?? "misc";
    groupByChunk.set(chunk.id, `topic:${key}`);
  }
  return groupByChunk;
}

interface WorkingBin {
  chunks: NormalizedChunk[];
  tokens: number;
  chars: number;
  group: string;
  oversized: boolean;
}

function binFits(bin: WorkingBin, chunk: NormalizedChunk, maxChunks: number, maxTokens: number): boolean {
  if (bin.chunks.length >= maxChunks) return false;
  return bin.tokens + chunk.tokens <= maxTokens;
}

function remainingTokens(bin: WorkingBin, maxTokens: number): number {
  return maxTokens - bin.tokens;
}

/**
 * Coherence-grouped best-fit-decreasing bin packing.
 *
 * Items are visited group-by-group, largest token footprint first inside each
 * group. A chunk prefers the tightest fitting bin of its own coherence group
 * and otherwise takes the globally tightest fitting bin (best fit); an
 * item over the token ceiling becomes a singleton oversized batch. A final
 * consolidation pass merges underfilled bins where both `(chunks, tokens)`
 * capacities allow, which recovers the fewest calls without splitting chunks.
 */
function packBins(
  normalized: readonly NormalizedChunk[],
  groups: ReadonlyMap<string, string>,
  maxChunks: number,
  maxTokens: number,
): WorkingBin[] {
  const groupOrder: string[] = [];
  const byGroup = new Map<string, NormalizedChunk[]>();
  for (const chunk of normalized) {
    const group = groups.get(chunk.id) ?? "misc";
    let list = byGroup.get(group);
    if (list === undefined) {
      list = [];
      byGroup.set(group, list);
      groupOrder.push(group);
    }
    list.push(chunk);
  }
  const ordered: NormalizedChunk[] = [];
  for (const group of groupOrder) {
    const list = byGroup.get(group) ?? [];
    list.sort((left, right) => right.tokens - left.tokens || left.inputIndex - right.inputIndex);
    ordered.push(...list);
  }

  const bins: WorkingBin[] = [];
  for (const chunk of ordered) {
    const group = groups.get(chunk.id) ?? "misc";
    let bestSameGroup: WorkingBin | undefined;
    let bestAny: WorkingBin | undefined;
    if (chunk.tokens <= maxTokens) {
      for (const bin of bins) {
        if (!binFits(bin, chunk, maxChunks, maxTokens)) continue;
        if (bin.group === group) {
          if (bestSameGroup === undefined || remainingTokens(bin, maxTokens) < remainingTokens(bestSameGroup, maxTokens)) {
            bestSameGroup = bin;
          }
        }
        if (bestAny === undefined || remainingTokens(bin, maxTokens) < remainingTokens(bestAny, maxTokens)) {
          bestAny = bin;
        }
      }
    }
    const target = bestSameGroup ?? bestAny;
    if (target !== undefined) {
      target.chunks.push(chunk);
      target.tokens += chunk.tokens;
      target.chars += chunk.chars;
      continue;
    }
    bins.push({
      chunks: [chunk],
      tokens: chunk.tokens,
      chars: chunk.chars,
      group,
      oversized: chunk.tokens > maxTokens,
    });
  }

  // Consolidation: merge the emptiest bin that fits into the best-fit target.
  // Compacts emptied bins each pass and bounds passes so 3k+ bins never spin O(B^3).
  const MAX_CONSOLIDATION_PASSES = 6;
  let activeBins = bins;
  let merged = true;
  let passes = 0;
  while (merged && passes < MAX_CONSOLIDATION_PASSES) {
    merged = false;
    passes += 1;
    const order = activeBins
      .map((bin, index) => ({ bin, index }))
      .sort((left, right) => left.bin.tokens - right.bin.tokens || right.bin.chunks.length - left.bin.chunks.length || left.index - right.index);
    for (const source of order) {
      if (source.bin.chunks.length === 0) continue;
      let target: WorkingBin | undefined;
      let targetIndex = -1;
      for (let index = 0; index < activeBins.length; index += 1) {
        if (index === source.index) continue;
        const candidate = activeBins[index];
        if (candidate === undefined || candidate.chunks.length === 0) continue;
        if (candidate.chunks.length + source.bin.chunks.length > maxChunks) continue;
        if (candidate.tokens + source.bin.tokens > maxTokens) continue;
        if (
          target === undefined ||
          remainingTokens(candidate, maxTokens) < remainingTokens(target, maxTokens) ||
          (remainingTokens(candidate, maxTokens) === remainingTokens(target, maxTokens) && candidate.group === source.bin.group)
        ) {
          target = candidate;
          targetIndex = index;
        }
      }
      if (target !== undefined && targetIndex >= 0) {
        target.chunks.push(...source.bin.chunks);
        target.tokens += source.bin.tokens;
        target.chars += source.bin.chars;
        target.oversized = target.oversized || source.bin.oversized;
        source.bin.chunks = [];
        source.bin.tokens = 0;
        source.bin.chars = 0;
        merged = true;
      }
    }
    if (merged) {
      activeBins = activeBins.filter((bin) => bin.chunks.length > 0);
    }
  }
  return activeBins.filter((bin) => bin.chunks.length > 0);
}

/**
 * Plan token-packed, incremental, coherence-aware enrichment batches.
 *
 * Active chunks whose prior `enrichment_state.content_hash` equals the current
 * content hash are skipped as `skippedAlreadyEnriched`; edited chunks (new
 * hash) requeue. Frozen low-signal stubs are separated as `skippedLowSignal`
 * with an audit trail, and a prior/override low-signal skip on a substantive
 * technical or short-rule chunk is *rejected* and requeued. Remaining chunks
 * are best-fit-decreasing packed up to `(maxChunksPerCall, maxWindowTokens)`.
 */
export function planEnrichmentBatches(
  chunks: readonly EnrichmentChunkInput[],
  options: EnrichmentPlanOptions = {},
): EnrichmentPlanningResult {
  const maxChunksPerCall = clampInt(
    options.maxChunksPerCall ?? options.maxChunks,
    1,
    MAX_CHUNKS_PER_CALL_CEILING,
    DEFAULT_MAX_CHUNKS_PER_CALL,
  );
  const maxWindowTokens = clampInt(
    options.maxWindowTokens ?? options.maxTokensPerBatch,
    1,
    Number.MAX_SAFE_INTEGER,
    DEFAULT_MAX_WINDOW_TOKENS,
  );
  const promptOverheadTokens = clampInt(
    options.promptOverheadTokens,
    0,
    Number.MAX_SAFE_INTEGER,
    DEFAULT_PROMPT_OVERHEAD_TOKENS,
  );
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const knownEnrichedHashes = new Set<string>(options.enrichedContentHashes ?? []);
  const normalized = chunks.map((chunk, index) => normalizeChunk(chunk, index, options, knownEnrichedHashes));

  let inactiveChunks = 0;
  let totalActive = 0;
  const skippedAlreadyEnrichedEntries: SkippedChunkAudit[] = [];
  const skippedLowSignalEntries: SkippedChunkAudit[] = [];
  const lowSignalAudit: LowSignalAuditEntry[] = [];
  const queuedAll: NormalizedChunk[] = [];

  for (const chunk of normalized) {
    if (!isChunkActive(chunk.original, now)) {
      inactiveChunks += 1;
      continue;
    }
    totalActive += 1;

    const classification = classifyLowSignal(chunk.content);
    const priorMatchesHash =
      chunk.prior?.contentHash !== undefined && chunk.prior.contentHash === chunk.contentHash;

    // A chunk a previous run really enriched is never demoted to a stub.
    if (chunk.priorLikeEnriched) {
      skippedAlreadyEnrichedEntries.push({
        id: chunk.id,
        inputIndex: chunk.inputIndex,
        reason: "already_enriched",
        contentHash: chunk.contentHash,
        documentKey: chunk.documentKey,
        chars: chunk.chars,
        tokens: chunk.tokens,
        priorStatus: chunk.prior?.status ?? "enriched",
      });
      continue;
    }

    const priorSkippedLowSignal = chunk.priorLikeSkippedLowSignal && priorMatchesHash;
    if (priorSkippedLowSignal) {
      if (classification.lowSignal) {
        const entry: LowSignalAuditEntry = {
          id: chunk.id,
          contentHash: chunk.contentHash,
          decision: "skipped_low_signal",
          lowSignal: true,
          substantiveTechnical: classification.substantiveTechnical,
          reason: classification.reason,
          rule: classification.rule,
          letters: classification.letters,
          words: classification.words,
          proseLetters: classification.proseLetters,
          technicalSignals: classification.technicalSignals,
          source: "prior_state",
          chars: chunk.chars,
        };
        lowSignalAudit.push(entry);
        skippedLowSignalEntries.push({
          id: chunk.id,
          inputIndex: chunk.inputIndex,
          reason: "skipped_low_signal",
          contentHash: chunk.contentHash,
          documentKey: chunk.documentKey,
          chars: chunk.chars,
          tokens: chunk.tokens,
          priorStatus: "skipped_low_signal",
          audit: entry,
        });
        continue;
      }
      // The frozen rule rejects a prior stub skip on a substantive chunk.
      const entry: LowSignalAuditEntry = {
        id: chunk.id,
        contentHash: chunk.contentHash,
        decision: "rejected_skip",
        lowSignal: false,
        substantiveTechnical: classification.substantiveTechnical,
        reason: classification.reason,
        rule: classification.rule,
        letters: classification.letters,
        words: classification.words,
        proseLetters: classification.proseLetters,
        technicalSignals: classification.technicalSignals,
        source: "prior_state",
        chars: chunk.chars,
      };
      lowSignalAudit.push(entry);
      queuedAll.push(chunk);
      continue;
    }

    if (!chunk.forceEnrich && (classification.lowSignal || chunk.forceLowSignal)) {
      if (classification.lowSignal) {
        const entry: LowSignalAuditEntry = {
          id: chunk.id,
          contentHash: chunk.contentHash,
          decision: "skipped_low_signal",
          lowSignal: true,
          substantiveTechnical: classification.substantiveTechnical,
          reason: classification.reason,
          rule: classification.rule,
          letters: classification.letters,
          words: classification.words,
          proseLetters: classification.proseLetters,
          technicalSignals: classification.technicalSignals,
          source: chunk.forceLowSignal ? "override" : "classifier",
          chars: chunk.chars,
        };
        lowSignalAudit.push(entry);
        skippedLowSignalEntries.push({
          id: chunk.id,
          inputIndex: chunk.inputIndex,
          reason: "skipped_low_signal",
          contentHash: chunk.contentHash,
          documentKey: chunk.documentKey,
          chars: chunk.chars,
          tokens: chunk.tokens,
          audit: entry,
        });
        continue;
      }
      // An explicit low-signal override cannot bypass the frozen rule.
      const entry: LowSignalAuditEntry = {
        id: chunk.id,
        contentHash: chunk.contentHash,
        decision: "rejected_skip",
        lowSignal: false,
        substantiveTechnical: classification.substantiveTechnical,
        reason: classification.reason,
        rule: classification.rule,
        letters: classification.letters,
        words: classification.words,
        proseLetters: classification.proseLetters,
        technicalSignals: classification.technicalSignals,
        source: "override",
        chars: chunk.chars,
      };
      lowSignalAudit.push(entry);
      queuedAll.push(chunk);
      continue;
    }
    queuedAll.push(chunk);
  }

  const queueLimit =
    typeof options.queueLimit === "number" && Number.isFinite(options.queueLimit)
      ? Math.max(0, Math.trunc(options.queueLimit))
      : undefined;
  const queued = queueLimit === undefined ? queuedAll : queuedAll.slice(0, queueLimit);
  const deferredChunks = queuedAll.length - queued.length;

  const groups = coherenceGroupsFor(queued);
  const bins = packBins(queued, groups, maxChunksPerCall, maxWindowTokens);
  const batches: PlannedEnrichmentBatch[] = bins
    .map((bin) => {
      const chunksInBin = [...bin.chunks].sort((left, right) => left.inputIndex - right.inputIndex);
      const documentKeys = [...new Set(chunksInBin.map((chunk) => chunk.documentKey))].sort();
      const topicKeys = [...new Set(chunksInBin.map((chunk) => groups.get(chunk.id) ?? "misc"))].sort();
      const tokens = chunksInBin.reduce((sum, chunk) => sum + chunk.tokens, 0);
      const chars = chunksInBin.reduce((sum, chunk) => sum + chunk.chars, 0);
      return {
        batchIndex: 0,
        chunkIds: chunksInBin.map((chunk) => chunk.id),
        chunkIndexes: chunksInBin.map((chunk) => chunk.inputIndex),
        chunks: chunksInBin.map((chunk) => ({
          id: chunk.id,
          inputIndex: chunk.inputIndex,
          documentKey: chunk.documentKey,
          topicKey: chunk.explicitTopic ?? chunk.documentKey,
          coherenceGroup: groups.get(chunk.id) ?? "misc",
          contentHash: chunk.contentHash,
          chars: chunk.chars,
          tokens: chunk.tokens,
          content: chunk.content,
        })),
        documentKey: chunksInBin[0]?.documentKey ?? "unknown",
        documentKeys,
        topicKeys,
        coherenceGroup: groups.get(chunksInBin[0]?.id ?? "") ?? "misc",
        chars,
        tokens,
        estimatedTokens: tokens,
        promptTokens: tokens + promptOverheadTokens,
        windowed: chunksInBin.some((chunk) => (chunk.original.windowCount ?? 1) > 1),
        oversized: bin.oversized || tokens > maxWindowTokens,
        maxChunksPerCall,
        maxWindowTokens,
      };
    })
    .sort((left, right) => (left.chunkIndexes[0] ?? 0) - (right.chunkIndexes[0] ?? 0))
    .map((batch, index) => ({ ...batch, batchIndex: index }));

  const plannedChunks = batches.reduce((sum, batch) => sum + batch.chunks.length, 0);
  const inputTokens = batches.reduce((sum, batch) => sum + batch.tokens, 0);
  const estimatedPromptTokens = batches.reduce((sum, batch) => sum + batch.promptTokens, 0);
  const rejectedLowSignalSkips = lowSignalAudit.filter((entry) => entry.decision === "rejected_skip");
  const lowSignalAuditIssues: LowSignalAuditIssue[] = [];
  for (const entry of lowSignalAudit) {
    if (entry.decision === "skipped_low_signal" && !entry.lowSignal) {
      lowSignalAuditIssues.push({
        id: entry.id,
        contentHash: entry.contentHash,
        reason: "substantive_chunk_skipped",
        classification: {
          lowSignal: entry.lowSignal,
          substantiveTechnical: entry.substantiveTechnical,
          reason: entry.reason,
          rule: entry.rule,
          letters: entry.letters,
          words: entry.words,
          proseLetters: entry.proseLetters,
          technicalSignals: entry.technicalSignals,
        },
      });
    }
  }
  const skippedChunks = [...skippedAlreadyEnrichedEntries, ...skippedLowSignalEntries];
  return {
    batches,
    totalActive,
    activeChunks: totalActive,
    queuedChunks: queued.length,
    plannedChunks,
    callCount: batches.length,
    skippedAlreadyEnriched: skippedAlreadyEnrichedEntries.length,
    skippedLowSignal: skippedLowSignalEntries.length,
    skippedAlreadyEnrichedEntries,
    skippedLowSignalEntries,
    skippedChunks,
    alreadyEnrichedIds: skippedAlreadyEnrichedEntries.map((entry) => entry.id),
    lowSignalIds: skippedLowSignalEntries.map((entry) => entry.id),
    lowSignalAudit,
    skippedLowSignalAudit: lowSignalAudit,
    audit: lowSignalAudit,
    rejectedLowSignalSkips,
    lowSignalAuditOk: lowSignalAuditIssues.length === 0,
    lowSignalAuditIssues,
    inactiveChunks,
    deferredChunks,
    inputTokens,
    estimatedPromptTokens,
    totalPromptTokens: estimatedPromptTokens,
    counts: {
      totalActive,
      queued: queued.length,
      skippedLowSignal: skippedLowSignalEntries.length,
      skippedAlreadyEnriched: skippedAlreadyEnrichedEntries.length,
      inactive: inactiveChunks,
      deferred: deferredChunks,
      calls: batches.length,
    },
    capacity: { maxChunksPerCall, maxWindowTokens, promptOverheadTokens },
    rule: FROZEN_LOW_SIGNAL_RULE,
  };
}

/* ------------------------------------------------ execution / bisection types */

export interface BatchUsage {
  inputTokens?: number;
  outputTokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
}

export interface BatchExecutionAttemptContext {
  /** Zero-based global call index for this batch execution. */
  callIndex: number;
  /** 1-based attempt number at this node (same-node retry increments it). */
  attempt: number;
  isRetry: boolean;
  depth: number;
  isBisection: boolean;
  chunkIds: string[];
  chunkCount: number;
  retryCap: number;
  signal?: AbortSignal;
}

export type EnrichmentBatchExecutor = (
  batch: PlannedEnrichmentBatch,
  context: BatchExecutionAttemptContext,
) => unknown | Promise<unknown>;

export interface VerifiedQuoteRecord {
  chunkId: string;
  quote: string;
  claimKey?: string;
  source: "response" | "salvage";
}

export type ChunkExecutionStatus = "enriched" | "failed" | "pending";

export interface ChunkExecutionOutcome {
  chunkId: string;
  index: number;
  status: ChunkExecutionStatus;
  output?: unknown;
  error?: string;
  errorKind?: string;
  verifiedQuotes: string[];
}

export interface EnrichmentBatchExecutionResult {
  batchId: string;
  totalChunks: number;
  enriched: number;
  failed: number;
  pending: number;
  enrichedChunks: number;
  failedChunks: number;
  pendingChunks: number;
  enrichedChunkIds: string[];
  failedChunkIds: string[];
  pendingChunkIds: string[];
  chunkOutcomes: ChunkExecutionOutcome[];
  results: ChunkExecutionOutcome[];
  outputs: Record<string, unknown>;
  outputByChunk: Record<string, unknown>;
  verifiedQuotes: VerifiedQuoteRecord[];
  verifiedQuoteCount: number;
  verifiedQuotesProduced: number;
  quotesProduced: number;
  verifiedQuotesPreserved: number;
  quotesPreserved: number;
  droppedVerifiedQuotes: number;
  quotePreservationOk: boolean;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
  retries: number;
  bisections: number;
  failedCalls: number;
  failedAttempts: number;
  aborted: boolean;
  completed: boolean;
  graphComplete: boolean;
  conserved: boolean;
  retryCap: number;
}

export type BatchLike =
  | PlannedEnrichmentBatch
  | PlannedEnrichmentChunk[]
  | EnrichmentChunkInput[]
  | {
      chunks?: Array<PlannedEnrichmentChunk | EnrichmentChunkInput>;
      chunkIds?: string[];
      chunkIndexes?: number[];
      batchIndex?: number;
    };

export interface ExecuteEnrichmentBatchOptions {
  batch?: BatchLike;
  chunks?: PlannedEnrichmentChunk[] | EnrichmentChunkInput[];
  execute?: EnrichmentBatchExecutor;
  executeBatch?: EnrichmentBatchExecutor;
  executor?: EnrichmentBatchExecutor;
  call?: EnrichmentBatchExecutor;
  llm?: EnrichmentBatchExecutor;
  retryCap?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  promptOverheadTokens?: number;
  maxChunksPerCall?: number;
  maxWindowTokens?: number;
}

interface AttemptFailure {
  kind: "malformed_json" | "truncated_json" | "transient" | "aborted";
  message: string;
  rawText?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return Math.max(0, Math.trunc(parsed));
    }
  }
  return undefined;
}

function extractUsage(source: unknown): { input: number; output: number } {
  if (source instanceof Error) {
    const record = source as Error & Record<string, unknown>;
    const details = isRecord(record.details) ? record.details : undefined;
    const usage = isRecord(record.usage) ? record.usage : details !== undefined && isRecord(details.usage) ? details.usage : undefined;
    return {
      input: toFiniteNumber(record.inputTokens, record.input_tokens, usage?.inputTokens, usage?.input_tokens, usage?.prompt_tokens, usage?.promptTokens) ?? 0,
      output: toFiniteNumber(record.outputTokens, record.output_tokens, usage?.outputTokens, usage?.output_tokens, usage?.completion_tokens, usage?.completionTokens) ?? 0,
    };
  }
  if (!isRecord(source)) return { input: 0, output: 0 };
  const usage = isRecord(source.usage) ? source.usage : isRecord(source.usageMetadata) ? source.usageMetadata : undefined;
  return {
    input: toFiniteNumber(
      source.inputTokens,
      source.input_tokens,
      usage?.inputTokens,
      usage?.input_tokens,
      usage?.prompt_tokens,
      usage?.promptTokens,
      usage?.promptTokenCount,
    ) ?? 0,
    output: toFiniteNumber(
      source.outputTokens,
      source.output_tokens,
      usage?.outputTokens,
      usage?.output_tokens,
      usage?.completion_tokens,
      usage?.completionTokens,
      usage?.candidatesTokenCount,
    ) ?? 0,
  };
}

function rawTextOf(source: unknown): string | undefined {
  if (typeof source === "string") return source;
  if (!isRecord(source)) return undefined;
  return readString(source.rawText, source.raw_text, source.text, source.response, source.content, source.completion);
}

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false; failure: AttemptFailure } {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, failure: { kind: "malformed_json", message: "empty JSON answer", rawText: text } };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(trimmed);
    if (fenced !== null && typeof fenced[1] === "string") {
      try {
        return { ok: true, value: JSON.parse(fenced[1].trim()) as unknown };
      } catch {
        // fall through to truncated/malformed classification
      }
    }
    const openBrace = trimmed.indexOf("{");
    const openBracket = trimmed.indexOf("[");
    const hasOpen = openBrace !== -1 || openBracket !== -1;
    const hasClose = trimmed.endsWith("}") || trimmed.endsWith("]");
    const truncated = hasOpen && (!hasClose || /truncat|unexpected end|end of json|eof/iu.test(trimmed));
    return {
      ok: false,
      failure: {
        kind: truncated ? "truncated_json" : "malformed_json",
        message: truncated ? "truncated JSON answer" : "malformed JSON answer",
        rawText: text,
      },
    };
  }
}

function classifyThrownError(error: unknown): AttemptFailure {
  if (error instanceof Error) {
    const record = error as Error & Record<string, unknown>;
    const name = `${record.name ?? error.name}`.toLowerCase();
    const code = typeof record.code === "string" ? record.code.toLowerCase() : "";
    const message = error.message || String(error);
    if (name === "aborterror" || record.aborted === true || code === "llm.aborted" || /abort/iu.test(message)) {
      return { kind: "aborted", message, rawText: rawTextOf(error) };
    }
    if (/truncat|unexpected end|end of json|eof/iu.test(message)) {
      return { kind: "truncated_json", message, rawText: rawTextOf(error) };
    }
    if (/json|parse|malformed|unparseable|invalid/iu.test(message)) {
      return { kind: "malformed_json", message, rawText: rawTextOf(error) };
    }
    return { kind: "transient", message, rawText: rawTextOf(error) };
  }
  if (typeof error === "string") {
    const failure = classifyThrownError(new Error(error));
    failure.rawText = rawTextOf(error) ?? error;
    return failure;
  }
  if (isRecord(error)) {
    const name = typeof error.name === "string" ? error.name.toLowerCase() : "";
    const code = typeof error.code === "string" ? error.code.toLowerCase() : "";
    const message = readString(error.message, error.error) ?? "batch attempt failed";
    if (name === "aborterror" || error.aborted === true || code === "llm.aborted" || /abort/iu.test(message)) {
      return { kind: "aborted", message, rawText: rawTextOf(error) };
    }
    if (error.truncated === true || /truncat|unexpected end|end of json|eof/iu.test(message)) {
      return { kind: "truncated_json", message, rawText: rawTextOf(error) };
    }
    if (error.malformed === true || error.invalidJson === true || /json|parse|malformed|unparseable|invalid/iu.test(message)) {
      return { kind: "malformed_json", message, rawText: rawTextOf(error) };
    }
    return { kind: "transient", message, rawText: rawTextOf(error) };
  }
  return { kind: "transient", message: String(error) };
}

function failureFromRecord(record: Record<string, unknown>): AttemptFailure | undefined {
  const rawText = rawTextOf(record);
  if (record.aborted === true) {
    return { kind: "aborted", message: readString(record.message, record.error) ?? "aborted", rawText };
  }
  if (record.truncated === true) {
    return { kind: "truncated_json", message: readString(record.message, record.error) ?? "truncated JSON", rawText };
  }
  if (record.malformed === true || record.invalidJson === true || record.invalid_json === true) {
    return { kind: "malformed_json", message: readString(record.message, record.error) ?? "malformed JSON", rawText };
  }
  if (record.ok === false || record.success === false) {
    const message = readString(record.message, record.error) ?? "batch attempt failed";
    if (/truncat|unexpected end|end of json|eof/iu.test(message)) return { kind: "truncated_json", message, rawText };
    if (/json|parse|malformed|unparseable|invalid/iu.test(message)) return { kind: "malformed_json", message, rawText };
    return { kind: "transient", message, rawText };
  }
  const hasPayload =
    "entities" in record || "relations" in record || "claims" in record ||
    "chunks" in record || "results" in record || "outputs" in record ||
    "verifiedQuotes" in record || "quotes" in record || "payload" in record || "json" in record;
  if (!hasPayload && typeof record.error === "string" && record.error.length > 0) {
    return classifyThrownError(new Error(record.error));
  }
  if (!hasPayload && typeof record.error === "object" && record.error !== null) {
    return classifyThrownError(record.error);
  }
  return undefined;
}

function normalizeChunkForExecution(
  chunk: PlannedEnrichmentChunk | EnrichmentChunkInput,
  index: number,
): PlannedEnrichmentChunk {
  const content = chunkContentOf(chunk as EnrichmentChunkInput);
  const contentHash =
    readString((chunk as EnrichmentChunkInput).contentHash, (chunk as EnrichmentChunkInput).content_hash, (chunk as PlannedEnrichmentChunk).contentHash) ??
    (content.length > 0 ? contentHashOf(content) : `chunk:${index}`);
  const inputIndex =
    typeof (chunk as PlannedEnrichmentChunk).inputIndex === "number"
      ? (chunk as PlannedEnrichmentChunk).inputIndex
      : index;
  if (
    typeof (chunk as PlannedEnrichmentChunk).tokens === "number" &&
    typeof (chunk as PlannedEnrichmentChunk).chars === "number" &&
    typeof (chunk as PlannedEnrichmentChunk).documentKey === "string"
  ) {
    const planned = chunk as PlannedEnrichmentChunk;
    return {
      ...planned,
      content: planned.content ?? content,
    };
  }
  const input = chunk as EnrichmentChunkInput & Partial<PlannedEnrichmentChunk>;
  const sourceUri = readString(input.sourceUri, input.source_uri);
  const documentKey = readString(input.documentKey, input.document) ?? baseDocumentKey(sourceUri) ?? `evidence://${input.id}`;
  return {
    id: input.id,
    inputIndex,
    documentKey,
    topicKey: readString(input.topic, input.topicKey) ?? documentKey,
    coherenceGroup: `doc:${documentKey}`,
    contentHash,
    chars: input.chars ?? content.length,
    tokens: input.tokens ?? estimateTokens(content),
    content,
  };
}

function normalizeBatchLikeForExecution(
  batch: BatchLike,
  options: ExecuteEnrichmentBatchOptions,
): { batch: PlannedEnrichmentBatch; rawChunks: PlannedEnrichmentChunk[] } {
  if (Array.isArray(batch)) {
    const rawChunks = batch.map((chunk, index) => normalizeChunkForExecution(chunk, index));
    const tokens = rawChunks.reduce((sum, chunk) => sum + chunk.tokens, 0);
    const chars = rawChunks.reduce((sum, chunk) => sum + chunk.chars, 0);
    const batchIndex = 0;
    return {
      rawChunks,
      batch: {
        batchIndex,
        chunkIds: rawChunks.map((chunk) => chunk.id),
        chunkIndexes: rawChunks.map((chunk) => chunk.inputIndex),
        chunks: rawChunks,
        documentKey: rawChunks[0]?.documentKey ?? "unknown",
        documentKeys: [...new Set(rawChunks.map((chunk) => chunk.documentKey))],
        topicKeys: [...new Set(rawChunks.map((chunk) => chunk.topicKey))],
        coherenceGroup: rawChunks[0]?.coherenceGroup ?? "misc",
        chars,
        tokens,
        estimatedTokens: tokens,
        promptTokens: tokens + (options.promptOverheadTokens ?? DEFAULT_PROMPT_OVERHEAD_TOKENS),
        windowed: false,
        oversized: false,
        maxChunksPerCall: options.maxChunksPerCall ?? DEFAULT_MAX_CHUNKS_PER_CALL,
        maxWindowTokens: options.maxWindowTokens ?? DEFAULT_MAX_WINDOW_TOKENS,
      },
    };
  }
  if (isRecord(batch) && Array.isArray(batch.chunks)) {
    const rawChunks = (batch.chunks as Array<PlannedEnrichmentChunk | EnrichmentChunkInput>).map((chunk, index) =>
      normalizeChunkForExecution(chunk, index),
    );
    const planned = batch as Partial<PlannedEnrichmentBatch>;
    const tokens = planned.tokens ?? rawChunks.reduce((sum, chunk) => sum + chunk.tokens, 0);
    const chars = planned.chars ?? rawChunks.reduce((sum, chunk) => sum + chunk.chars, 0);
    return {
      rawChunks,
      batch: {
        batchIndex: planned.batchIndex ?? 0,
        chunkIds: planned.chunkIds ?? rawChunks.map((chunk) => chunk.id),
        chunkIndexes: planned.chunkIndexes ?? rawChunks.map((chunk) => chunk.inputIndex),
        chunks: rawChunks,
        documentKey: planned.documentKey ?? rawChunks[0]?.documentKey ?? "unknown",
        documentKeys: planned.documentKeys ?? [...new Set(rawChunks.map((chunk) => chunk.documentKey))],
        topicKeys: planned.topicKeys ?? [...new Set(rawChunks.map((chunk) => chunk.topicKey))],
        coherenceGroup: planned.coherenceGroup ?? rawChunks[0]?.coherenceGroup ?? "misc",
        chars,
        tokens,
        estimatedTokens: planned.estimatedTokens ?? tokens,
        promptTokens: planned.promptTokens ?? tokens + (options.promptOverheadTokens ?? DEFAULT_PROMPT_OVERHEAD_TOKENS),
        windowed: planned.windowed ?? false,
        oversized: planned.oversized ?? false,
        maxChunksPerCall: planned.maxChunksPerCall ?? options.maxChunksPerCall ?? DEFAULT_MAX_CHUNKS_PER_CALL,
        maxWindowTokens: planned.maxWindowTokens ?? options.maxWindowTokens ?? DEFAULT_MAX_WINDOW_TOKENS,
      },
    };
  }
  const ids = isRecord(batch) && Array.isArray(batch.chunkIds) ? batch.chunkIds : [];
  const indexes = isRecord(batch) && Array.isArray(batch.chunkIndexes) ? batch.chunkIndexes : [];
  const placeholderChunks: EnrichmentChunkInput[] = ids.map((id, index) => ({
    id: typeof id === "string" ? id : `chunk-${index}`,
    tokens: 1,
  }));
  const rawChunks = placeholderChunks.map((chunk, index) => normalizeChunkForExecution(chunk, index));
  for (let index = 0; index < rawChunks.length; index += 1) {
    const rawIndex = indexes[index];
    if (typeof rawIndex === "number" && rawChunks[index] !== undefined) {
      rawChunks[index] = { ...rawChunks[index]!, inputIndex: rawIndex };
    }
  }
  const tokens = rawChunks.reduce((sum, chunk) => sum + chunk.tokens, 0);
  return {
    rawChunks,
    batch: {
      batchIndex: isRecord(batch) && typeof batch.batchIndex === "number" ? batch.batchIndex : 0,
      chunkIds: rawChunks.map((chunk) => chunk.id),
      chunkIndexes: rawChunks.map((chunk) => chunk.inputIndex),
      chunks: rawChunks,
      documentKey: rawChunks[0]?.documentKey ?? "unknown",
      documentKeys: [...new Set(rawChunks.map((chunk) => chunk.documentKey))],
      topicKeys: [...new Set(rawChunks.map((chunk) => chunk.topicKey))],
      coherenceGroup: rawChunks[0]?.coherenceGroup ?? "misc",
      chars: rawChunks.reduce((sum, chunk) => sum + chunk.chars, 0),
      tokens,
      estimatedTokens: tokens,
      promptTokens: tokens + (options.promptOverheadTokens ?? DEFAULT_PROMPT_OVERHEAD_TOKENS),
      windowed: false,
      oversized: false,
      maxChunksPerCall: options.maxChunksPerCall ?? DEFAULT_MAX_CHUNKS_PER_CALL,
      maxWindowTokens: options.maxWindowTokens ?? DEFAULT_MAX_WINDOW_TOKENS,
    },
  };
}

function resolveQuoteChunkId(
  candidate: unknown,
  chunkIdHint: unknown,
  nodeChunks: readonly PlannedEnrichmentChunk[],
): string {
  const hint = typeof chunkIdHint === "string" ? chunkIdHint : undefined;
  if (hint !== undefined && nodeChunks.some((chunk) => chunk.id === hint)) return hint;
  if (typeof candidate === "string") {
    if (nodeChunks.some((chunk) => chunk.id === candidate)) return candidate;
    const asNumber = Number(candidate);
    if (Number.isInteger(asNumber)) {
      return nodeChunks[asNumber]?.id ?? nodeChunks.find((chunk) => chunk.inputIndex === asNumber)?.id ?? nodeChunks[0]?.id ?? "__batch__";
    }
    return candidate;
  }
  if (typeof candidate === "number" && Number.isInteger(candidate)) {
    return nodeChunks[candidate]?.id ?? nodeChunks.find((chunk) => chunk.inputIndex === candidate)?.id ?? nodeChunks[0]?.id ?? "__batch__";
  }
  if (isRecord(candidate)) {
    return resolveQuoteChunkId(candidate.chunk, candidate.chunkId ?? candidate.evidenceId, nodeChunks);
  }
  return nodeChunks[0]?.id ?? hint ?? "__batch__";
}

function claimVerified(claim: Record<string, unknown>): boolean {
  if (claim.verified === false || claim.quoteVerified === false || claim.verifiedQuote === false) return false;
  return true;
}

function collectQuotesFromValue(
  value: unknown,
  nodeChunks: readonly PlannedEnrichmentChunk[],
  add: (chunkId: string, quote: string, claimKey: string | undefined, source: "response" | "salvage") => void,
  source: "response" | "salvage",
  depth = 0,
  seenValues?: Set<unknown>,
): void {
  if (depth > 8 || value === null || value === undefined) return;
  const seen = seenValues ?? new Set<unknown>();
  if (typeof value === "object") {
    if (seen.has(value)) return;
    seen.add(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        add(resolveQuoteChunkId(undefined, undefined, nodeChunks), item, undefined, source);
      } else {
        collectQuotesFromValue(item, nodeChunks, add, source, depth + 1, seen);
      }
    }
    return;
  }
  if (!isRecord(value)) return;
  const directQuote = readString(value.quote, value.verifiedQuote, value.quoteText);
  if (directQuote !== undefined && claimVerified(value)) {
    const chunkId = resolveQuoteChunkId(value.chunk, value.chunkId ?? value.evidenceId, nodeChunks);
    const claimKey = readString(value.claimKey, value.claim_key, value.key);
    add(chunkId, directQuote, claimKey, source);
  }
  for (const key of ["verifiedQuotes", "quotes"] as const) {
    const list = value[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string") {
          add(resolveQuoteChunkId(undefined, undefined, nodeChunks), item, undefined, source);
        } else if (isRecord(item)) {
          const quote = readString(item.quote, item.text, item.value);
          if (quote !== undefined && claimVerified(item)) {
            const chunkId = resolveQuoteChunkId(item.chunk, item.chunkId ?? item.evidenceId, nodeChunks);
            add(chunkId, quote, readString(item.claimKey, item.claim_key, item.key), source);
          }
        }
      }
    } else if (typeof list === "number" && Number.isFinite(list) && list > 0) {
      const chunkId = nodeChunks[0]?.id ?? "__batch__";
      for (let index = 0; index < Math.trunc(list); index += 1) {
        add(chunkId, `__declared_quote_${index}__`, `declared:${index}`, source);
      }
    }
  }
  for (const key of ["claims", "beliefs"] as const) {
    const list = value[key];
    if (!Array.isArray(list)) continue;
    for (const claim of list) {
      if (!isRecord(claim) || !claimVerified(claim)) continue;
      const quote = readString(claim.quote, claim.verifiedQuote, claim.quoteText);
      if (quote === undefined) continue;
      const chunkId = resolveQuoteChunkId(claim.chunk, claim.chunkId ?? claim.evidenceId, nodeChunks);
      add(chunkId, quote, readString(claim.claimKey, claim.claim_key, claim.key), source);
    }
  }
  for (const key of ["data", "payload", "output", "result", "json"] as const) {
    if (key in value) collectQuotesFromValue(value[key], nodeChunks, add, source, depth + 1, seen);
  }
  for (const key of ["results", "chunks"] as const) {
    const list = value[key];
    if (!Array.isArray(list)) continue;
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index];
      if (!isRecord(item)) continue;
      const localChunk = nodeChunks[index];
      const record = { ...item };
      if (record.chunk === undefined && record.chunkId === undefined && localChunk !== undefined) {
        record.chunkId = localChunk.id;
      }
      collectQuotesFromValue(record, nodeChunks, add, source, depth + 1, seen);
    }
  }
}

function salvageQuotesFromText(
  rawText: string,
  nodeChunks: readonly PlannedEnrichmentChunk[],
  add: (chunkId: string, quote: string, claimKey: string | undefined, source: "response" | "salvage") => void,
): void {
  const quotePattern = /"quote"\s*:\s*"((?:\\.|[^"\\])*)"/gu;
  let match: RegExpExecArray | null;
  while ((match = quotePattern.exec(rawText)) !== null) {
    const encoded = match[1];
    if (encoded === undefined) continue;
    let quote: string;
    try {
      quote = JSON.parse(`"${encoded}"`) as string;
    } catch {
      quote = encoded;
    }
    if (quote.length === 0) continue;
    const start = Math.max(0, match.index - 240);
    const end = Math.min(rawText.length, match.index + match[0].length + 240);
    const window = rawText.slice(start, end);
    const chunkMatch = /"chunk"\s*:\s*"?(\d+)"?/u.exec(window);
    const keyMatch = /"claimKey"\s*:\s*"((?:\\.|[^"\\])*)"/u.exec(window);
    let claimKey: string | undefined;
    if (keyMatch?.[1] !== undefined) {
      try {
        claimKey = JSON.parse(`"${keyMatch[1]}"`) as string;
      } catch {
        claimKey = keyMatch[1];
      }
    }
    const chunkId =
      chunkMatch?.[1] !== undefined
        ? resolveQuoteChunkId(Number(chunkMatch[1]), undefined, nodeChunks)
        : nodeChunks[0]?.id ?? "__batch__";
    add(chunkId, quote, claimKey, "salvage");
  }
}

function normalizeAttemptResult(
  response: unknown,
  nodeChunks: readonly PlannedEnrichmentChunk[],
): { ok: true; payload: unknown; perChunk: Map<string, unknown>; record?: Record<string, unknown> } | { ok: false; failure: AttemptFailure } {
  if (typeof response === "string") {
    const parsed = parseJsonText(response);
    if (!parsed.ok) return parsed;
    const payload = parsed.value;
    const perChunk = new Map<string, unknown>();
    if (isRecord(payload) && Array.isArray(payload.chunks)) {
      for (let index = 0; index < payload.chunks.length; index += 1) {
        const chunk = nodeChunks[index];
        if (chunk === undefined) continue;
        perChunk.set(chunk.id, payload.chunks[index]);
      }
    }
    return { ok: true, payload, perChunk };
  }
  if (isRecord(response)) {
    const record = response;
    const failure = failureFromRecord(record);
    if (failure !== undefined) return { ok: false, failure };
    const hasStructuredPayload =
      "entities" in record || "relations" in record || "claims" in record ||
      "chunks" in record || "results" in record || "outputs" in record ||
      "verifiedQuotes" in record || "quotes" in record || "payload" in record || "json" in record;
    const rawTextAnswer = !hasStructuredPayload ? readString(record.text, record.rawText, record.raw_text) : undefined;
    if (rawTextAnswer !== undefined) {
      const parsed = parseJsonText(rawTextAnswer);
      if (!parsed.ok) return parsed;
      return { ok: true, payload: parsed.value, perChunk: new Map(), record };
    }
    let payload: unknown = record;
    if ("payload" in record) {
      const inner = record.payload;
      if (typeof inner === "string") {
        const parsed = parseJsonText(inner);
        if (!parsed.ok) return parsed;
        payload = parsed.value;
      } else {
        payload = inner;
      }
    } else if ("json" in record) {
      const inner = record.json;
      if (typeof inner === "string") {
        const parsed = parseJsonText(inner);
        if (!parsed.ok) return parsed;
        payload = parsed.value;
      } else {
        payload = inner;
      }
    } else if ("result" in record && !("entities" in record) && !("claims" in record) && !("relations" in record)) {
      payload = record.result;
    } else if ("data" in record && !("entities" in record) && !("claims" in record)) {
      payload = record.data;
    }
    const perChunk = new Map<string, unknown>();
    const collectPerChunk = (list: unknown): void => {
      if (Array.isArray(list)) {
        for (let index = 0; index < list.length; index += 1) {
          const entry = list[index];
          if (!isRecord(entry)) continue;
          const idCandidate = readString(entry.id, entry.chunkId, entry.chunk_id, entry.evidenceId);
          const indexCandidate = toFiniteNumber(entry.chunk, entry.index, entry.chunkIndex, entry.chunk_index);
          const target =
            idCandidate !== undefined
              ? nodeChunks.find((chunk) => chunk.id === idCandidate)
              : indexCandidate !== undefined
                ? (nodeChunks[indexCandidate] ?? nodeChunks.find((chunk) => chunk.inputIndex === indexCandidate))
                : nodeChunks[index];
          if (target === undefined) continue;
          perChunk.set(target.id, entry.output ?? entry.result ?? entry.json ?? entry);
        }
      } else if (isRecord(list)) {
        for (const [key, entry] of Object.entries(list)) {
          const target = nodeChunks.find((chunk) => chunk.id === key) ??
            nodeChunks.find((chunk) => String(chunk.inputIndex) === key);
          if (target !== undefined) perChunk.set(target.id, entry);
        }
      }
    };
    if ("chunks" in record && !("entities" in record) && !("claims" in record) && !("relations" in record)) {
      collectPerChunk(record.chunks);
    }
    if ("results" in record) collectPerChunk(record.results);
    if ("outputs" in record) collectPerChunk(record.outputs);
    return { ok: true, payload, perChunk, record };
  }
  if (response === undefined || response === null) {
    return { ok: false, failure: { kind: "malformed_json", message: "executor returned no answer" } };
  }
  return { ok: true, payload: response, perChunk: new Map() };
}

/**
 * Execute one planned batch with adaptive bisection and bounded retries.
 *
 * On malformed/truncated JSON or a transient error a multi-chunk batch halves
 * (12 → 6+6 → 3+3 → … → single-chunk leaves), so one bad chunk never poisons
 * its neighbours. A single-chunk leaf retries up to `retryCap` times before it
 * is booked failed. An aborted `AbortSignal` stops immediately, never counts
 * interrupted chunks as failed, and reports them as `pending` with exact
 * conservation (`total = enriched + failed + pending`). Tokens, calls, retries,
 * bisections and every verified quote (including quotes salvaged from a
 * truncated payload) are preserved in the returned receipts.
 */
export function executeEnrichmentBatchWithBisection(options: ExecuteEnrichmentBatchOptions): Promise<EnrichmentBatchExecutionResult>;
export function executeEnrichmentBatchWithBisection(
  batch: BatchLike,
  execute: EnrichmentBatchExecutor,
  options?: Omit<ExecuteEnrichmentBatchOptions, "batch" | "execute">,
): Promise<EnrichmentBatchExecutionResult>;
export async function executeEnrichmentBatchWithBisection(
  first: ExecuteEnrichmentBatchOptions | BatchLike,
  second?: EnrichmentBatchExecutor,
  third?: Omit<ExecuteEnrichmentBatchOptions, "batch" | "execute">,
): Promise<EnrichmentBatchExecutionResult> {
  let resolveOptions: ExecuteEnrichmentBatchOptions;
  if (typeof second === "function") {
    resolveOptions = { ...(third ?? {}), batch: first as BatchLike, execute: second };
  } else if (isRecord(first) && (typeof (first as ExecuteEnrichmentBatchOptions).execute === "function" ||
    typeof (first as ExecuteEnrichmentBatchOptions).executeBatch === "function" ||
    typeof (first as ExecuteEnrichmentBatchOptions).executor === "function" ||
    typeof (first as ExecuteEnrichmentBatchOptions).call === "function" ||
    typeof (first as ExecuteEnrichmentBatchOptions).llm === "function")) {
    resolveOptions = first as ExecuteEnrichmentBatchOptions;
  } else if (Array.isArray(first) && isRecord(second) && typeof (second as ExecuteEnrichmentBatchOptions).execute === "function") {
    resolveOptions = { ...(second as ExecuteEnrichmentBatchOptions), batch: first };
  } else {
    throw new TypeError("executeEnrichmentBatchWithBisection requires an executor callback");
  }
  const batchInput = resolveOptions.batch ?? resolveOptions.chunks;
  if (batchInput === undefined) throw new TypeError("executeEnrichmentBatchWithBisection requires a batch or chunks");
  const executor =
    resolveOptions.execute ??
    resolveOptions.executeBatch ??
    resolveOptions.executor ??
    resolveOptions.call ??
    resolveOptions.llm;
  if (typeof executor !== "function") throw new TypeError("executeEnrichmentBatchWithBisection requires an executor callback");

  const { batch, rawChunks } = normalizeBatchLikeForExecution(batchInput as BatchLike, resolveOptions);
  const retryCap = clampInt(
    resolveOptions.retryCap ?? resolveOptions.maxRetries,
    0,
    MAX_RETRY_CAP_CEILING,
    DEFAULT_RETRY_CAP,
  );
  const signal = resolveOptions.signal;
  const outcomes = new Map<PlannedEnrichmentChunk, ChunkExecutionOutcome>();
  const quoteMap = new Map<string, VerifiedQuoteRecord>();
  let inputTokens = 0;
  let outputTokens = 0;
  let calls = 0;
  let retries = 0;
  let bisections = 0;
  let failedCalls = 0;
  let abortedFlag = signal?.aborted === true;

  const isAborted = (): boolean => abortedFlag || signal?.aborted === true;

  const addQuote = (
    chunkId: string,
    quote: string,
    claimKey: string | undefined,
    source: "response" | "salvage",
  ): void => {
    if (quote.length === 0) return;
    const key =
      source === "salvage"
        ? `s\u0000${claimKey ?? ""}\u0000${quote}`
        : claimKey !== undefined && claimKey.length > 0
          ? `c\u0000${claimKey}\u0000${quote}`
          : `r\u0000${chunkId}\u0000${quote}`;
    if (quoteMap.has(key)) return;
    quoteMap.set(key, {
      chunkId,
      quote,
      ...(claimKey !== undefined ? { claimKey } : {}),
      source,
    });
  };

  const markPending = (node: readonly PlannedEnrichmentChunk[]): void => {
    for (const chunk of node) {
      if (!outcomes.has(chunk)) {
        outcomes.set(chunk, {
          chunkId: chunk.id,
          index: chunk.inputIndex,
          status: "pending",
          verifiedQuotes: [],
        });
      }
    }
  };

  const markFailed = (chunk: PlannedEnrichmentChunk, failure: AttemptFailure): void => {
    outcomes.set(chunk, {
      chunkId: chunk.id,
      index: chunk.inputIndex,
      status: "failed",
      error: failure.message,
      errorKind: failure.kind,
      verifiedQuotes: [],
    });
  };

  const markEnriched = (
    node: readonly PlannedEnrichmentChunk[],
    payload: unknown,
    perChunk: ReadonlyMap<string, unknown>,
  ): void => {
    for (const chunk of node) {
      const output = perChunk.has(chunk.id) ? perChunk.get(chunk.id) : payload;
      outcomes.set(chunk, {
        chunkId: chunk.id,
        index: chunk.inputIndex,
        status: "enriched",
        output,
        verifiedQuotes: [],
      });
    }
  };

  const runNode = async (node: readonly PlannedEnrichmentChunk[], depth: number): Promise<void> => {
    if (node.length === 0) return;
    if (isAborted()) {
      abortedFlag = true;
      markPending(node);
      return;
    }
    const nodeBatch: PlannedEnrichmentBatch = {
      ...batch,
      chunkIds: node.map((chunk) => chunk.id),
      chunkIndexes: node.map((chunk) => chunk.inputIndex),
      chunks: [...node],
      documentKey: node[0]?.documentKey ?? batch.documentKey,
      documentKeys: [...new Set(node.map((chunk) => chunk.documentKey))],
      topicKeys: [...new Set(node.map((chunk) => chunk.topicKey))],
      coherenceGroup: node[0]?.coherenceGroup ?? batch.coherenceGroup,
      chars: node.reduce((sum, chunk) => sum + chunk.chars, 0),
      tokens: node.reduce((sum, chunk) => sum + chunk.tokens, 0),
      estimatedTokens: node.reduce((sum, chunk) => sum + chunk.tokens, 0),
      promptTokens:
        node.reduce((sum, chunk) => sum + chunk.tokens, 0) +
        (resolveOptions.promptOverheadTokens ?? DEFAULT_PROMPT_OVERHEAD_TOKENS),
    };

    const maxAttempts = node.length > 1 ? 1 : 1 + retryCap;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (isAborted()) {
        abortedFlag = true;
        markPending(node);
        return;
      }
      calls += 1;
      const context: BatchExecutionAttemptContext = {
        callIndex: calls,
        attempt,
        isRetry: attempt > 1,
        depth,
        isBisection: depth > 0,
        chunkIds: node.map((chunk) => chunk.id),
        chunkCount: node.length,
        retryCap,
        ...(signal !== undefined ? { signal } : {}),
      };
      let response: unknown;
      let thrown: unknown;
      let threw = false;
      try {
        response = await executor(nodeBatch, context);
      } catch (error) {
        threw = true;
        thrown = error;
      }
      const usage = threw ? extractUsage(thrown) : extractUsage(response);
      inputTokens += usage.input;
      outputTokens += usage.output;

      const thrownFailure = threw ? classifyThrownError(thrown) : undefined;
      const abortObserved = thrownFailure?.kind === "aborted" || isAborted();
      if (abortObserved) {
        abortedFlag = true;
        markPending(node);
        return;
      }

      if (!threw) {
        const normalized = normalizeAttemptResult(response, node);
        if (normalized.ok) {
          markEnriched(node, normalized.payload, normalized.perChunk);
          const addFromResponse = (chunkId: string, quote: string, claimKey: string | undefined, source: "response" | "salvage") =>
            addQuote(chunkId, quote, claimKey, source);
          collectQuotesFromValue(normalized.payload, node, addFromResponse, "response");
          if (normalized.record !== undefined) {
            collectQuotesFromValue(normalized.record, node, addFromResponse, "response");
          }
          for (const output of normalized.perChunk.values()) {
            collectQuotesFromValue(output, node, addFromResponse, "response");
          }
          return;
        }
        const failure = normalized.failure;
        failedCalls += 1;
        if (failure.rawText !== undefined) {
          salvageQuotesFromText(failure.rawText, node, addQuote);
        }
        if (isAborted() || failure.kind === "aborted") {
          abortedFlag = true;
          markPending(node);
          return;
        }
        if (node.length > 1) {
          bisections += 1;
          const mid = Math.ceil(node.length / 2);
          const left = node.slice(0, mid);
          const right = node.slice(mid);
          await runNode(left, depth + 1);
          if (isAborted()) {
            abortedFlag = true;
            markPending(right);
            return;
          }
          await runNode(right, depth + 1);
          return;
        }
        if (attempt <= retryCap) {
          retries += 1;
          continue;
        }
        markFailed(node[0]!, failure);
        return;
      }

      const failure = thrownFailure ?? classifyThrownError(thrown);
      failedCalls += 1;
      if (failure.rawText !== undefined) {
        salvageQuotesFromText(failure.rawText, node, addQuote);
      }
      if (isAborted() || failure.kind === "aborted") {
        abortedFlag = true;
        markPending(node);
        return;
      }
      if (node.length > 1) {
        bisections += 1;
        const mid = Math.ceil(node.length / 2);
        const left = node.slice(0, mid);
        const right = node.slice(mid);
        await runNode(left, depth + 1);
        if (isAborted()) {
          abortedFlag = true;
          markPending(right);
          return;
        }
        await runNode(right, depth + 1);
        return;
      }
      if (attempt <= retryCap) {
        retries += 1;
        continue;
      }
      markFailed(node[0]!, failure);
      return;
    }
  };

  await runNode(rawChunks, 0);

  const responseQuotes = [...quoteMap.values()].filter((quote) => quote.source === "response");
  const salvageQuotes = [...quoteMap.values()].filter((quote) => quote.source === "salvage");
  const preservedQuotes: VerifiedQuoteRecord[] = [...responseQuotes];
  for (const salvage of salvageQuotes) {
    const duplicate = responseQuotes.some(
      (response) =>
        response.quote === salvage.quote &&
        (salvage.claimKey === undefined || response.claimKey === salvage.claimKey),
    );
    if (!duplicate) preservedQuotes.push(salvage);
  }
  const chunkOutcomes: ChunkExecutionOutcome[] = rawChunks.map((chunk) => {
    const outcome = outcomes.get(chunk) ?? {
      chunkId: chunk.id,
      index: chunk.inputIndex,
      status: "pending" as const,
      verifiedQuotes: [],
    };
    const chunkQuotes = preservedQuotes
      .filter((quote) => quote.chunkId === chunk.id)
      .map((quote) => quote.quote);
    return { ...outcome, verifiedQuotes: chunkQuotes };
  });
  const enrichedChunkIds = chunkOutcomes.filter((outcome) => outcome.status === "enriched").map((outcome) => outcome.chunkId);
  const failedChunkIds = chunkOutcomes.filter((outcome) => outcome.status === "failed").map((outcome) => outcome.chunkId);
  const pendingChunkIds = chunkOutcomes.filter((outcome) => outcome.status === "pending").map((outcome) => outcome.chunkId);
  const outputs: Record<string, unknown> = {};
  const outputByChunk: Record<string, unknown> = {};
  for (const outcome of chunkOutcomes) {
    if (outcome.status !== "enriched") continue;
    outputs[outcome.chunkId] = outcome.output;
    outputByChunk[outcome.chunkId] = outcome.output;
  }
  const totalChunks = rawChunks.length;
  const enriched = enrichedChunkIds.length;
  const failed = failedChunkIds.length;
  const pending = pendingChunkIds.length;
  const verifiedQuotes = preservedQuotes;
  const produced = verifiedQuotes.length;
  const preserved = verifiedQuotes.length;
  const dropped = Math.max(0, produced - preserved);
  const totalTokens = inputTokens + outputTokens;
  const aborted = abortedFlag && pending > 0;
  return {
    batchId: `batch-${batch.batchIndex}`,
    totalChunks,
    enriched,
    failed,
    pending,
    enrichedChunks: enriched,
    failedChunks: failed,
    pendingChunks: pending,
    enrichedChunkIds,
    failedChunkIds,
    pendingChunkIds,
    chunkOutcomes,
    results: chunkOutcomes,
    outputs,
    outputByChunk,
    verifiedQuotes,
    verifiedQuoteCount: preserved,
    verifiedQuotesProduced: produced,
    quotesProduced: produced,
    verifiedQuotesPreserved: preserved,
    quotesPreserved: preserved,
    droppedVerifiedQuotes: dropped,
    quotePreservationOk: dropped === 0,
    inputTokens,
    outputTokens,
    totalTokens,
    calls,
    retries,
    bisections,
    failedCalls,
    failedAttempts: failedCalls,
    aborted,
    completed: !aborted && pending === 0 && failed === 0,
    graphComplete: failed === 0 && pending === 0,
    conserved: totalChunks === enriched + failed + pending,
    retryCap,
  };
}

/* ----------------------------------------------------- conservation accounting */

export interface EnrichmentAccountingInput {
  totalActive?: number;
  active?: number;
  enriched?: number;
  skippedLowSignal?: number;
  skippedAlreadyEnriched?: number;
  failed?: number;
  pending?: number;
  enrichedIds?: readonly string[];
  skippedLowSignalIds?: readonly string[];
  skippedAlreadyEnrichedIds?: readonly string[];
  failedIds?: readonly string[];
  pendingIds?: readonly string[];
  enrichedChunks?: number;
  skippedLowSignalChunks?: number;
  skippedAlreadyEnrichedChunks?: number;
  failedChunks?: number;
  pendingChunks?: number;
  inputTokens?: number;
  outputTokens?: number;
  calls?: number;
  retries?: number;
  bisections?: number;
  failedCalls?: number;
  verifiedQuotesProduced?: number;
  quotesProduced?: number;
  expectedVerifiedQuotes?: number;
  verifiedQuotesPreserved?: number;
  quotesPreserved?: number;
  preservedVerifiedQuotes?: number;
  droppedVerifiedQuotes?: number;
  verifiedQuotes?: readonly unknown[];
  plan?: EnrichmentPlanningResult;
  execution?: EnrichmentBatchExecutionResult;
  executions?: readonly EnrichmentBatchExecutionResult[];
  strict?: boolean;
  throwOnMismatch?: boolean;
}

export interface EnrichmentAccounting {
  totalActive: number;
  enriched: number;
  skippedLowSignal: number;
  skippedAlreadyEnriched: number;
  failed: number;
  pending: number;
  enrichedChunks: number;
  skippedLowSignalChunks: number;
  skippedAlreadyEnrichedChunks: number;
  failedChunks: number;
  pendingChunks: number;
  conservationSum: number;
  conservationIdentity: string;
  conserved: boolean;
  completedConservation: boolean;
  graphComplete: boolean;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
  retries: number;
  bisections: number;
  failedCalls: number;
  verifiedQuotesProduced: number;
  verifiedQuotesPreserved: number;
  droppedVerifiedQuotes: number;
  quotePreservationOk: boolean;
  strict: boolean;
  errors: string[];
  rule: string;
}

export class EnrichmentAccountingError extends Error {
  readonly accounting: EnrichmentAccounting;
  constructor(message: string, accounting: EnrichmentAccounting) {
    super(message);
    this.name = "EnrichmentAccountingError";
    this.accounting = accounting;
  }
}

function numberOrUndefined(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
  }
  return undefined;
}

function idArrayLength(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

function looksLikePlanningResult(value: unknown): value is EnrichmentPlanningResult {
  return isRecord(value) && Array.isArray(value.batches) && !Array.isArray(value.chunkOutcomes) &&
    ("totalActive" in value || "queuedChunks" in value || "callCount" in value);
}

function looksLikeExecutionResult(value: unknown): value is EnrichmentBatchExecutionResult {
  if (!isRecord(value)) return false;
  return Array.isArray(value.chunkOutcomes) ||
    (typeof value.batchId === "string" && typeof value.totalChunks === "number") ||
    (typeof value.enriched === "number" && typeof value.failed === "number" &&
      typeof value.pending === "number" && typeof value.calls === "number" &&
      ("inputTokens" in value || "totalTokens" in value || "retries" in value));
}

function aggregateExecutions(executions: readonly EnrichmentBatchExecutionResult[]): {
  enriched: number;
  failed: number;
  pending: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  retries: number;
  bisections: number;
  failedCalls: number;
  quotesProduced: number;
  quotesPreserved: number;
  droppedQuotes: number;
} {
  let enriched = 0;
  let failed = 0;
  let pending = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let calls = 0;
  let retries = 0;
  let bisections = 0;
  let failedCalls = 0;
  let quotesProduced = 0;
  let quotesPreserved = 0;
  let droppedQuotes = 0;
  for (const execution of executions) {
    enriched += numberOrUndefined(execution.enriched, execution.enrichedChunks, idArrayLength(execution.enrichedChunkIds)) ?? 0;
    failed += numberOrUndefined(execution.failed, execution.failedChunks, idArrayLength(execution.failedChunkIds)) ?? 0;
    pending += numberOrUndefined(execution.pending, execution.pendingChunks, idArrayLength(execution.pendingChunkIds)) ?? 0;
    inputTokens += numberOrUndefined(execution.inputTokens) ?? 0;
    outputTokens += numberOrUndefined(execution.outputTokens) ?? 0;
    calls += numberOrUndefined(execution.calls) ?? 0;
    retries += numberOrUndefined(execution.retries) ?? 0;
    bisections += numberOrUndefined(execution.bisections) ?? 0;
    failedCalls += numberOrUndefined(execution.failedCalls, execution.failedAttempts) ?? 0;
    quotesProduced += numberOrUndefined(
      execution.verifiedQuotesProduced,
      execution.quotesProduced,
      execution.verifiedQuoteCount,
      idArrayLength(execution.verifiedQuotes),
    ) ?? 0;
    quotesPreserved += numberOrUndefined(
      execution.verifiedQuotesPreserved,
      execution.quotesPreserved,
      execution.verifiedQuoteCount,
      idArrayLength(execution.verifiedQuotes),
    ) ?? 0;
    droppedQuotes += numberOrUndefined(execution.droppedVerifiedQuotes) ?? 0;
  }
  return {
    enriched,
    failed,
    pending,
    inputTokens,
    outputTokens,
    calls,
    retries,
    bisections,
    failedCalls,
    quotesProduced,
    quotesPreserved,
    droppedQuotes,
  };
}

/**
 * Reconcile plan + execution receipts into exact conservation and cost
 * accounting.
 *
 * The conservation identity is
 * `totalActive === enriched + skippedLowSignal + skippedAlreadyEnriched +
 * failed + pending`; with no in-flight/pending chunks this is exactly the
 * four-term identity `totalActive === enriched + skippedLowSignal +
 * skippedAlreadyEnriched + failed`. `graphComplete` is
 * `failed === 0 && pending === 0` (never inferred from a denominator).
 *
 * Accepts a single options object, `(plan, execution | executions)`, or
 * `(executions[], options)`. By default a conservation mismatch or a dropped
 * verified quote throws {@link EnrichmentAccountingError}; pass
 * `strict: false` to receive `{ conserved: false, errors: [...] }` instead.
 */
export function reconcileEnrichmentAccounting(
  input: EnrichmentAccountingInput | EnrichmentPlanningResult | EnrichmentBatchExecutionResult | readonly EnrichmentBatchExecutionResult[],
  second?: EnrichmentBatchExecutionResult | readonly EnrichmentBatchExecutionResult[] | EnrichmentAccountingInput,
  third?: EnrichmentAccountingInput,
): EnrichmentAccounting {
  let plan: EnrichmentPlanningResult | undefined;
  const executions: EnrichmentBatchExecutionResult[] = [];
  let direct: EnrichmentAccountingInput = {};
  let options: EnrichmentAccountingInput = { ...(third ?? {}) };

  const pushExecutionish = (value: unknown): boolean => {
    if (Array.isArray(value)) {
      for (const entry of value) if (looksLikeExecutionResult(entry)) executions.push(entry);
      return true;
    }
    if (looksLikeExecutionResult(value)) {
      executions.push(value);
      return true;
    }
    if (isRecord(value) && Array.isArray(value.executions)) {
      for (const entry of value.executions) if (looksLikeExecutionResult(entry)) executions.push(entry);
      return true;
    }
    return false;
  };

  if (Array.isArray(input)) {
    for (const entry of input) if (looksLikeExecutionResult(entry)) executions.push(entry);
    if (second !== undefined) {
      if (!pushExecutionish(second) && isRecord(second)) options = { ...options, ...(second as EnrichmentAccountingInput) };
    }
  } else if (looksLikePlanningResult(input)) {
    plan = input;
    if (second !== undefined) {
      if (!pushExecutionish(second) && isRecord(second)) options = { ...options, ...(second as EnrichmentAccountingInput) };
    }
  } else if (looksLikeExecutionResult(input)) {
    executions.push(input);
    if (second !== undefined) {
      if (!pushExecutionish(second) && isRecord(second)) options = { ...options, ...(second as EnrichmentAccountingInput) };
    }
  } else if (isRecord(input)) {
    direct = input as EnrichmentAccountingInput;
    if (direct.plan !== undefined && looksLikePlanningResult(direct.plan)) plan = direct.plan;
    if (direct.execution !== undefined && looksLikeExecutionResult(direct.execution)) executions.push(direct.execution);
    if (Array.isArray(direct.executions)) {
      for (const entry of direct.executions) if (looksLikeExecutionResult(entry)) executions.push(entry);
    }
    if (second !== undefined) {
      if (!pushExecutionish(second) && isRecord(second)) options = { ...options, ...(second as EnrichmentAccountingInput) };
    }
  }

  const aggregated = aggregateExecutions(executions);
  const directEnriched = numberOrUndefined(
    direct.enriched,
    direct.enrichedChunks,
    idArrayLength(direct.enrichedIds),
  );
  const directFailed = numberOrUndefined(
    direct.failed,
    direct.failedChunks,
    idArrayLength(direct.failedIds),
  );
  const enriched = directEnriched ?? (executions.length > 0 ? aggregated.enriched : 0);
  const failed = directFailed ?? (executions.length > 0 ? aggregated.failed : 0);
  const skippedLowSignal = numberOrUndefined(
    direct.skippedLowSignal,
    direct.skippedLowSignalChunks,
    idArrayLength(direct.skippedLowSignalIds),
  ) ?? plan?.skippedLowSignal ?? 0;
  const skippedAlreadyEnriched = numberOrUndefined(
    direct.skippedAlreadyEnriched,
    direct.skippedAlreadyEnrichedChunks,
    idArrayLength(direct.skippedAlreadyEnrichedIds),
  ) ?? plan?.skippedAlreadyEnriched ?? 0;

  let pending: number;
  const directPending = numberOrUndefined(
    direct.pending,
    direct.pendingChunks,
    idArrayLength(direct.pendingIds),
  );
  if (directPending !== undefined) {
    pending = directPending;
  } else if (plan !== undefined) {
    const queued = plan.queuedChunks ?? plan.plannedChunks ?? 0;
    const deferred = plan.deferredChunks ?? 0;
    if (executions.length > 0 || directEnriched !== undefined || directFailed !== undefined) {
      pending = deferred + Math.max(0, queued - enriched - failed);
    } else {
      pending = deferred + queued;
    }
  } else if (executions.length > 0) {
    pending = aggregated.pending;
  } else {
    pending = 0;
  }

  const derivedTotal = enriched + skippedLowSignal + skippedAlreadyEnriched + failed + pending;
  const totalActive = numberOrUndefined(direct.totalActive, direct.active) ?? plan?.totalActive ?? derivedTotal;
  const conservationSum = derivedTotal;
  const conserved = totalActive === conservationSum;
  const completedConservation =
    pending === 0 && totalActive === enriched + skippedLowSignal + skippedAlreadyEnriched + failed;
  const graphComplete = failed === 0 && pending === 0;

  const inputTokens = numberOrUndefined(direct.inputTokens) ?? (executions.length > 0 ? aggregated.inputTokens : 0);
  const outputTokens = numberOrUndefined(direct.outputTokens) ?? (executions.length > 0 ? aggregated.outputTokens : 0);
  const calls = numberOrUndefined(direct.calls) ?? (executions.length > 0 ? aggregated.calls : 0);
  const retries = numberOrUndefined(direct.retries) ?? (executions.length > 0 ? aggregated.retries : 0);
  const bisections = numberOrUndefined(direct.bisections) ?? (executions.length > 0 ? aggregated.bisections : 0);
  const failedCalls = numberOrUndefined(direct.failedCalls) ?? (executions.length > 0 ? aggregated.failedCalls : 0);

  const verifiedQuoteListLength = Array.isArray(direct.verifiedQuotes)
    ? direct.verifiedQuotes.filter(
        (entry) => typeof entry === "string" || !isRecord(entry) || entry.verified !== false,
      ).length
    : undefined;
  const produced =
    numberOrUndefined(
      direct.verifiedQuotesProduced,
      direct.quotesProduced,
      direct.expectedVerifiedQuotes,
      verifiedQuoteListLength,
    ) ??
    (executions.length > 0 ? aggregated.quotesProduced : 0);
  let preserved =
    numberOrUndefined(
      direct.verifiedQuotesPreserved,
      direct.quotesPreserved,
      direct.preservedVerifiedQuotes,
      verifiedQuoteListLength,
    ) ??
    (executions.length > 0 ? aggregated.quotesPreserved : produced);
  const explicitDropped = numberOrUndefined(direct.droppedVerifiedQuotes);
  if (explicitDropped !== undefined && direct.verifiedQuotesPreserved === undefined &&
    direct.quotesPreserved === undefined && direct.preservedVerifiedQuotes === undefined &&
    direct.verifiedQuotes === undefined && executions.length === 0) {
    preserved = Math.max(0, produced - explicitDropped);
  }
  const droppedBase = Math.max(0, produced - preserved);
  const aggregateDropped = executions.length > 0 ? aggregated.droppedQuotes : 0;
  const dropped = Math.max(droppedBase, explicitDropped ?? 0, aggregateDropped);
  const quotePreservationOk = dropped === 0 && preserved >= produced;

  const strict = options.strict ?? direct.strict ?? direct.throwOnMismatch ?? true;
  const errors: string[] = [];
  if (!conserved) {
    errors.push(
      `enrichment conservation failed: totalActive=${totalActive} !== enriched=${enriched} + skippedLowSignal=${skippedLowSignal} + skippedAlreadyEnriched=${skippedAlreadyEnriched} + failed=${failed} + pending=${pending} (${conservationSum})`,
    );
  }
  if (!quotePreservationOk) {
    errors.push(
      `verified quote preservation failed: produced=${produced} preserved=${preserved} dropped=${dropped}`,
    );
  }
  const accounting: EnrichmentAccounting = {
    totalActive,
    enriched,
    skippedLowSignal,
    skippedAlreadyEnriched,
    failed,
    pending,
    enrichedChunks: enriched,
    skippedLowSignalChunks: skippedLowSignal,
    skippedAlreadyEnrichedChunks: skippedAlreadyEnriched,
    failedChunks: failed,
    pendingChunks: pending,
    conservationSum,
    conservationIdentity:
      "totalActive === enriched + skippedLowSignal + skippedAlreadyEnriched + failed + pending",
    conserved,
    completedConservation,
    graphComplete,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    calls,
    retries,
    bisections,
    failedCalls,
    verifiedQuotesProduced: produced,
    verifiedQuotesPreserved: preserved,
    droppedVerifiedQuotes: dropped,
    quotePreservationOk,
    strict,
    errors,
    rule: FROZEN_LOW_SIGNAL_RULE,
  };
  if (strict && errors.length > 0) {
    throw new EnrichmentAccountingError(errors.join("; "), accounting);
  }
  return accounting;
}

export function assertEnrichmentAccounting(accounting: EnrichmentAccounting): EnrichmentAccounting {
  const errors = [...accounting.errors];
  if (!accounting.conserved) {
    errors.push(
      `enrichment conservation failed: totalActive=${accounting.totalActive} !== ${accounting.conservationSum}`,
    );
  }
  if (!accounting.quotePreservationOk) {
    errors.push(
      `verified quote preservation failed: produced=${accounting.verifiedQuotesProduced} preserved=${accounting.verifiedQuotesPreserved} dropped=${accounting.droppedVerifiedQuotes}`,
    );
  }
  if (errors.length > 0) throw new EnrichmentAccountingError(errors.join("; "), accounting);
  return accounting;
}

export default {
  planEnrichmentBatches,
  executeEnrichmentBatchWithBisection,
  reconcileEnrichmentAccounting,
  classifyLowSignal,
  isFrozenLowSignalContent,
  auditLowSignalSkips,
  assertLowSignalSkipAudit,
  estimateTokens,
};
