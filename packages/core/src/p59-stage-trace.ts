/**
 * Wave 59 (Spec 24 §§3.1, 6) — content-free retrieval stage telemetry and
 * loss-stage attribution (`cortex/retrieval-stage-trace@1`).
 *
 * One recall emits an ordered trace across the canonical pipeline stages:
 * candidate generation (`candidate_lexical`, `candidate_dense`,
 * `candidate_graph`), fusion, reranking, top-k selection, packing/serialization
 * and the final sufficiency gate. Each stage snapshot records only:
 *
 *  - pseudonymous salted SHA-256 evidence/scope ids (never raw ids/text),
 *  - counts, score distribution (min/median/max), elapsed ms and token usage,
 *  - the active embedder/reranker mode from a finite safe enum,
 *  - finite safe enum reason codes for drops/withholds.
 *
 * Privacy invariants:
 *  - raw query strings, content, excerpts and unknown keys are never stored;
 *    `sanitizeStageTrace()` rebuilds a whitelisted copy, so even a legacy or
 *    malicious trace object cannot smuggle raw text through;
 *  - items from unauthorized scopes never contribute ids, counts, scores,
 *    scope attribution or reason counts (no existence signals);
 *  - `sanitizeStageTrace()` re-filters scope attribution when an authorization
 *    allowlist is supplied and recomputes counts from surviving items.
 *
 * Evaluation-only (never on the product read path): `classifyFirstLossStage()`
 * hashes required authorized evidence ids with the trace salt and returns the
 * exact earliest pipeline stage where any required id disappeared.
 *
 * Pure: no I/O, database, model, network or ambient clock unless the caller
 * supplies a pure `now` seam. Zero `process.env` reads.
 */

import { randomBytes } from "node:crypto";

import { sha256Hex } from "./crypto.ts";

export const STAGE_TRACE_SCHEMA =
  "cortex/retrieval-stage-trace@1" as const;
/** Alias kept explicit for callers importing the schema name. */
export const RETRIEVAL_STAGE_TRACE_SCHEMA = STAGE_TRACE_SCHEMA;

export const TRACE_STAGES = [
  "candidate_lexical",
  "candidate_dense",
  "candidate_graph",
  "fused",
  "reranked",
  "selected_topk",
  "packed_serialized",
  "sufficiency_gate",
] as const;
export type TraceStage = (typeof TRACE_STAGES)[number];

export const STAGE_REASON_CODES = [
  "not_retrieved",
  "ranked_below_k",
  "dropped_at_rerank",
  "clipped_at_packing",
  "withheld_by_sufficiency",
  "filtered_by_clock_or_scope",
] as const;
export type StageReasonCode = (typeof STAGE_REASON_CODES)[number];

export const EMBEDDER_MODES = [
  "none",
  "lexical",
  "dense",
  "deterministic",
  "onnx",
  "remote",
  "calibrated_dense",
  "other",
] as const;
export type EmbedderMode = (typeof EMBEDDER_MODES)[number];

export const RERANKER_MODES = [
  "none",
  "cpu",
  "lexical",
  "gpu",
  "onnx",
  "neural",
  "remote",
  "other",
] as const;
export type RerankerMode = (typeof RERANKER_MODES)[number];

export const LOSS_STAGES = [
  "candidate_miss",
  "fusion_drop",
  "rerank_drop",
  "topk_cutoff",
  "packing_clip",
  "sufficiency_refusal",
  "survived",
] as const;
export type LossStage = (typeof LOSS_STAGES)[number];

export interface StageScoreRange {
  min: number;
  median: number;
  max: number;
}

export interface StageScopeCount {
  /** Salted SHA-256 pseudonym of an authorized scope id. */
  scopeHash: string;
  count: number;
}

/**
 * One ordered stage snapshot. Every field is content-free; ids are full
 * 64-hex salted SHA-256 pseudonyms sorted lexicographically for determinism.
 */
export interface StageSnapshot {
  stage: TraceStage;
  /** Number of authorized items present at this stage (after the stage's cut). */
  count: number;
  /** Whether `count` came from enumerated ids or an aggregate-only caller count. */
  countBasis: "ids" | "aggregate";
  /** Pseudonymous sorted ids of authorized items present at this stage. */
  ids: string[];
  /** Finite score distribution of present items, or null when unscored. */
  scores: StageScoreRange | null;
  /** Stage wall time in milliseconds rounded to two decimals. */
  elapsedMs: number;
  /** Cumulative token budget consumed through this stage. */
  tokensUsed: number;
  embedderMode: EmbedderMode;
  rerankerMode: RerankerMode;
  /** Safe enum reason codes observed at this stage (canonical order). */
  reasons: StageReasonCode[];
  /** Positive counts per observed reason code (canonical key order). */
  reasonCounts: Partial<Record<StageReasonCode, number>>;
  /** Authorized per-scope counts only; unauthorized scopes never appear. */
  scopeCounts: StageScopeCount[];
  /** Optional id→scopeHash map for items recorded with a scope (filterable). */
  itemScopes?: Record<string, string>;
}

export interface RetrievalStageTrace {
  schema: typeof STAGE_TRACE_SCHEMA;
  /** Deterministic salted pseudonym for this trace. */
  traceId: string;
  /** Per-trace effective salt (64-hex, already derived from caller salt). */
  salt: string;
  contentFree: true;
  embedderMode: EmbedderMode;
  rerankerMode: RerankerMode;
  tokenBudget: {
    maxTokens: number;
    consumedTokens: number;
  };
  elapsedMs: number;
  /** Salted hash of the raw query when supplied; raw query never stored. */
  queryHash?: string;
  /** Salted pseudonyms of authorized scopes searched. */
  authorizedScopes: string[];
  stages: StageSnapshot[];
}

const STAGE_INDEX: Readonly<Record<TraceStage, number>> = Object.freeze({
  candidate_lexical: 0,
  candidate_dense: 1,
  candidate_graph: 2,
  fused: 3,
  reranked: 4,
  selected_topk: 5,
  packed_serialized: 6,
  sufficiency_gate: 7,
});

const REASON_INDEX: Readonly<Record<StageReasonCode, number>> = Object.freeze({
  not_retrieved: 0,
  ranked_below_k: 1,
  dropped_at_rerank: 2,
  clipped_at_packing: 3,
  withheld_by_sufficiency: 4,
  filtered_by_clock_or_scope: 5,
});

const LOSS_RANK: Readonly<Record<LossStage, number>> = Object.freeze({
  candidate_miss: 0,
  fusion_drop: 1,
  rerank_drop: 2,
  topk_cutoff: 3,
  packing_clip: 4,
  sufficiency_refusal: 5,
  survived: 6,
});

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundScore(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function nonNegativeCount(value: unknown): number {
  if (!isFiniteNumber(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function nonNegativeMs(value: unknown): number {
  if (!isFiniteNumber(value) || value <= 0) return 0;
  return round2(value);
}

function validStage(value: unknown): TraceStage | undefined {
  return typeof value === "string" &&
    (TRACE_STAGES as readonly string[]).includes(value)
    ? (value as TraceStage)
    : undefined;
}

function validReason(value: unknown): StageReasonCode | undefined {
  return typeof value === "string" &&
    (STAGE_REASON_CODES as readonly string[]).includes(value)
    ? (value as StageReasonCode)
    : undefined;
}

// ---------------------------------------------------------------------------
// Mode canonicalization (finite safe enums; raw model URLs never leak)
// ---------------------------------------------------------------------------

export function normalizeEmbedderMode(value: unknown): EmbedderMode {
  if (value === undefined || value === null) return "none";
  if (typeof value !== "string") return "other";
  const mode = value.trim().toLowerCase();
  if (mode.length === 0) return "none";
  if ((EMBEDDER_MODES as readonly string[]).includes(mode)) {
    return mode as EmbedderMode;
  }
  if (mode === "off" || mode === "disabled") return "none";
  if (mode.includes("calibrated")) return "calibrated_dense";
  if (mode.includes("lexical") || mode.includes("bm25") || mode.includes("fts")) {
    return "lexical";
  }
  if (mode.includes("deterministic") || mode.includes("multilingual") || mode.includes("hash")) {
    return "deterministic";
  }
  if (mode.includes("onnx") || mode.includes("local") || mode.includes("transformers")) {
    return "onnx";
  }
  if (
    mode.includes("remote") ||
    mode.includes("http") ||
    mode.includes("openai") ||
    mode.includes("neural") ||
    mode.includes("api")
  ) {
    return "remote";
  }
  if (mode.includes("dense") || mode.includes("embed")) return "dense";
  return "other";
}

export function normalizeRerankerMode(value: unknown): RerankerMode {
  if (value === undefined || value === null) return "none";
  if (typeof value !== "string") return "other";
  const mode = value.trim().toLowerCase();
  if (mode.length === 0) return "none";
  if ((RERANKER_MODES as readonly string[]).includes(mode)) {
    return mode as RerankerMode;
  }
  if (mode === "off" || mode === "disabled") return "none";
  if (mode.includes("lexical") || mode.includes("cross_encoder") || mode.includes("cross-encoder")) {
    return "lexical";
  }
  if (mode.includes("remote") || mode.includes("http") || mode.includes("api")) {
    return "remote";
  }
  if (mode.includes("neural")) return "neural";
  if (mode.includes("onnx")) return "onnx";
  if (mode.includes("gpu")) return "gpu";
  if (mode.includes("cpu")) return "cpu";
  return "other";
}

// ---------------------------------------------------------------------------
// Pseudonymous ids
// ---------------------------------------------------------------------------

function deriveSalt(rawSalt: string): string {
  return sha256Hex(`${STAGE_TRACE_SCHEMA}:salt:${rawSalt}`);
}

function normalizeSaltForSanitize(raw: unknown): string {
  if (isSha256Hex(raw)) return raw;
  if (typeof raw === "string" && raw.length > 0) return deriveSalt(raw);
  return deriveSalt("");
}

/** Salted pseudonym for an evidence id within one trace. */
export function pseudonymizeEvidenceId(salt: string, rawId: string): string {
  return sha256Hex(`${salt}:item:${rawId.trim()}`);
}

/** Salted pseudonym for an authorized scope id within one trace. */
export function pseudonymizeScopeId(salt: string, rawScopeId: string): string {
  return sha256Hex(`${salt}:scope:${rawScopeId.trim()}`);
}

function normalizeStoredId(salt: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  return isSha256Hex(trimmed) ? trimmed : pseudonymizeEvidenceId(salt, trimmed);
}

function normalizeStoredScope(salt: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  return isSha256Hex(trimmed) ? trimmed : pseudonymizeScopeId(salt, trimmed);
}

function queryHashFor(salt: string, rawQuery: unknown): string | undefined {
  if (typeof rawQuery !== "string") return undefined;
  return sha256Hex(`${salt}:query:${rawQuery}`);
}

function computeScoreRange(scores: readonly number[]): StageScoreRange | null {
  const finite = scores.filter((score) => Number.isFinite(score)).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const min = finite[0]!;
  const max = finite[finite.length - 1]!;
  const mid =
    finite.length % 2 === 1
      ? finite[(finite.length - 1) / 2]!
      : (finite[finite.length / 2 - 1]! + finite[finite.length / 2]!) / 2;
  return {
    min: roundScore(min),
    median: roundScore(mid),
    max: roundScore(max),
  };
}

function sanitizeScoreRange(raw: unknown): StageScoreRange | null {
  if (!isRecord(raw)) return null;
  if (
    !isFiniteNumber(raw.min) ||
    !isFiniteNumber(raw.median) ||
    !isFiniteNumber(raw.max)
  ) {
    return null;
  }
  const min = roundScore(raw.min);
  const median = roundScore(raw.median);
  const max = roundScore(raw.max);
  return {
    min: Math.min(min, median, max),
    median,
    max: Math.max(min, median, max),
  };
}

// ---------------------------------------------------------------------------
// Item/reason normalization (shared by recorder and sanitizer)
// ---------------------------------------------------------------------------

interface NormalizedItem {
  id: string;
  score?: number;
  reason?: StageReasonCode;
  scopeHash?: string;
}

interface NormalizedStage {
  ids: string[];
  scores: number[];
  scopeCounts: Map<string, number>;
  itemScopes: Map<string, string>;
  reasonCounts: Map<StageReasonCode, number>;
  hadItemScores: boolean;
}

function addReasonCount(
  counts: Map<StageReasonCode, number>,
  code: StageReasonCode,
  amount: number,
): void {
  if (!isFiniteNumber(amount) || amount <= 0) return;
  counts.set(code, (counts.get(code) ?? 0) + Math.trunc(amount));
}

function readReasonCounts(raw: unknown): Map<StageReasonCode, number> {
  const counts = new Map<StageReasonCode, number>();
  if (raw === undefined || raw === null) return counts;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === "string") {
        const code = validReason(entry);
        if (code !== undefined) addReasonCount(counts, code, 1);
        continue;
      }
      if (!isRecord(entry)) continue;
      const code = validReason(entry.code);
      if (code === undefined) continue;
      addReasonCount(counts, code, entry.count === undefined ? 1 : nonNegativeCount(entry.count));
    }
    return counts;
  }
  if (isRecord(raw)) {
    for (const code of STAGE_REASON_CODES) {
      addReasonCount(counts, code, nonNegativeCount(raw[code]));
    }
  }
  return counts;
}

function admittedByScope(
  scope: string | undefined,
  explicitAuthorized: unknown,
  authScopes: ReadonlySet<string> | undefined,
): boolean {
  if (explicitAuthorized === false) return false;
  if (scope === undefined || scope.length === 0) return true;
  if (authScopes !== undefined) return authScopes.has(scope);
  // No allowlist supplied: a scoped item must explicitly attest authorization.
  return explicitAuthorized === true;
}

function rawItemId(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (!isRecord(raw)) return "";
  if (typeof raw.evidenceId === "string" && raw.evidenceId.trim().length > 0) {
    return raw.evidenceId.trim();
  }
  if (typeof raw.id === "string") return raw.id.trim();
  return "";
}

function rawItemScope(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.scopeId !== "string") return undefined;
  const scope = raw.scopeId.trim();
  return scope.length > 0 ? scope : undefined;
}

function normalizeItemList(
  raw: unknown,
  salt: string,
  authScopes: ReadonlySet<string> | undefined,
  cache?: Map<string, string>,
): NormalizedItem[] {
  if (!Array.isArray(raw)) return [];
  const items: NormalizedItem[] = [];
  for (const entry of raw) {
    const rawId = rawItemId(entry);
    if (rawId.length === 0) continue;
    const scope = rawItemScope(entry);
    const explicitAuthorized = isRecord(entry) ? entry.authorized : undefined;
    if (!admittedByScope(scope, explicitAuthorized, authScopes)) continue;
    let hashedId = cache?.get(rawId);
    if (hashedId === undefined) {
      hashedId = normalizeStoredId(salt, rawId);
      cache?.set(rawId, hashedId);
    }
    const normalized: NormalizedItem = {
      id: hashedId,
    };
    if (scope !== undefined) {
      normalized.scopeHash = pseudonymizeScopeId(salt, scope);
    }
    if (isRecord(entry)) {
      if (isFiniteNumber(entry.score)) normalized.score = entry.score;
      const reason = validReason(entry.reason);
      if (reason !== undefined) normalized.reason = reason;
    }
    items.push(normalized);
  }
  return items;
}

function normalizeDroppedList(
  raw: unknown,
  salt: string,
  authScopes: ReadonlySet<string> | undefined,
): NormalizedItem[] {
  if (!Array.isArray(raw)) return [];
  const items: NormalizedItem[] = [];
  for (const entry of raw) {
    const reason = isRecord(entry) ? validReason(entry.reason) : undefined;
    if (reason === undefined) continue;
    const rawId = rawItemId(entry);
    const scope = rawItemScope(entry);
    const explicitAuthorized = isRecord(entry) ? entry.authorized : undefined;
    if (!admittedByScope(scope, explicitAuthorized, authScopes)) continue;
    items.push({
      id: rawId.length > 0 ? normalizeStoredId(salt, rawId) : "",
      reason,
    });
  }
  return items;
}

function readScopeCountInput(raw: unknown): Array<{ scopeId: string; count: number }> {
  const out: Array<{ scopeId: string; count: number }> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const scopeId =
        typeof entry.scopeId === "string"
          ? entry.scopeId
          : typeof entry.scope === "string"
            ? entry.scope
            : "";
      if (scopeId.trim().length === 0) continue;
      const count = nonNegativeCount(entry.count);
      if (count <= 0) continue;
      out.push({ scopeId: scopeId.trim(), count });
    }
    return out;
  }
  if (isRecord(raw)) {
    for (const [scopeId, countRaw] of Object.entries(raw)) {
      if (scopeId.trim().length === 0) continue;
      const count = nonNegativeCount(countRaw);
      if (count <= 0) continue;
      out.push({ scopeId: scopeId.trim(), count });
    }
  }
  return out;
}

function buildNormalizedStage(
  normalizedItems: readonly NormalizedItem[],
  explicitReasons: Map<StageReasonCode, number>,
  dropped: readonly NormalizedItem[],
  deriveScopesFromItems: boolean,
): NormalizedStage {
  const byId = new Map<string, number | undefined>();
  const scopeCounts = new Map<string, number>();
  const itemScopes = new Map<string, string>();
  const reasonCounts = new Map<StageReasonCode, number>();
  const scores: number[] = [];
  let hadItemScores = false;

  for (const item of normalizedItems) {
    if (item.id.length > 0) {
      const existing = byId.get(item.id);
      if (!byId.has(item.id)) {
        byId.set(item.id, item.score);
      } else if (item.score !== undefined && (existing === undefined || item.score > existing)) {
        byId.set(item.id, item.score);
      }
      if (item.scopeHash !== undefined && !itemScopes.has(item.id)) {
        itemScopes.set(item.id, item.scopeHash);
      }
    }
    if (item.score !== undefined && isFiniteNumber(item.score)) hadItemScores = true;
    if (deriveScopesFromItems && item.scopeHash !== undefined) {
      scopeCounts.set(item.scopeHash, (scopeCounts.get(item.scopeHash) ?? 0) + 1);
    }
    if (item.reason !== undefined) addReasonCount(reasonCounts, item.reason, 1);
  }

  const ids = [...byId.keys()].sort();
  for (const id of ids) {
    const score = byId.get(id);
    if (score !== undefined && isFiniteNumber(score)) scores.push(score);
  }
  for (const [code, count] of explicitReasons) addReasonCount(reasonCounts, code, count);
  for (const drop of dropped) {
    if (drop.reason !== undefined) addReasonCount(reasonCounts, drop.reason, 1);
  }
  return { ids, scores, scopeCounts, itemScopes, reasonCounts, hadItemScores };
}

function sortedReasons(
  counts: Map<StageReasonCode, number>,
): { reasons: StageReasonCode[]; reasonCounts: Partial<Record<StageReasonCode, number>> } {
  const present = [...counts.entries()]
    .filter(([code, count]) => count > 0 && validReason(code) !== undefined)
    .sort((a, b) => REASON_INDEX[a[0]] - REASON_INDEX[b[0]]);
  const reasons: StageReasonCode[] = [];
  const reasonCounts: Partial<Record<StageReasonCode, number>> = {};
  for (const [code, count] of present) {
    reasons.push(code);
    reasonCounts[code] = count;
  }
  return { reasons, reasonCounts };
}

function sortedScopeCounts(
  counts: Map<string, number>,
): StageScopeCount[] {
  return [...counts.entries()]
    .filter(([scopeHash, count]) => scopeHash.length > 0 && count > 0)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([scopeHash, count]) => ({ scopeHash, count }));
}

// ---------------------------------------------------------------------------
// StageTraceRecorder
// ---------------------------------------------------------------------------

export interface StageItemInput {
  /** Raw evidence id; hashed before storage. */
  id?: string;
  /** Alias for `id`. */
  evidenceId?: string;
  /** Raw scope id; used only for authorization filtering and hashed attribution. */
  scopeId?: string;
  /** Explicit authorization attestation (absence is fail-closed for scoped items). */
  authorized?: boolean;
  score?: number;
  /** Safe reason code observed for this item at this stage. */
  reason?: StageReasonCode;
  /** Accepted raw text fields; NEVER serialized. */
  content?: string;
  text?: string;
  query?: string;
}

export interface StageDropInput {
  id?: string;
  evidenceId?: string;
  scopeId?: string;
  authorized?: boolean;
  reason: StageReasonCode;
  /** Accepted raw text fields; NEVER serialized. */
  content?: string;
  text?: string;
}

export interface StageRecordInput {
  /** Items present at this stage, in any order (snapshots are sorted). */
  items?: readonly (StageItemInput | string)[];
  /** Convenience for id-only present items. */
  ids?: readonly string[];
  /** Items dropped with safe reason codes; unauthorized drops count nowhere. */
  dropped?: readonly (StageDropInput | string)[];
  /** Aggregate count when present items were not enumerated (authorized only). */
  count?: number;
  /** Per-scope aggregate counts (filtered to authorized scopes). */
  scopes?: Readonly<Record<string, number>> | readonly { scopeId: string; count: number }[];
  /** Safe reason codes or counts observed at this stage. */
  reasons?:
    | readonly StageReasonCode[]
    | Partial<Record<StageReasonCode, number>>
    | readonly { code: StageReasonCode; count?: number }[];
  elapsedMs?: number;
  /** Cumulative tokens consumed by the recall through this stage. */
  tokensUsed?: number;
  /** Alias for `tokensUsed`. */
  tokenBudgetConsumed?: number;
  embedderMode?: EmbedderMode | string;
  rerankerMode?: RerankerMode | string;
  /** Sufficiency gate withheld the evidence set at this stage. */
  withheld?: boolean;
  /** Stage-local authorized scope override. */
  authorizedScopeIds?: readonly string[];
  /** Accepted raw text fields; NEVER serialized. */
  query?: string;
  content?: string;
  text?: string;
}

export interface StageTraceRecorderOptions {
  /** Optional caller salt (any text); an effective 64-hex salt is derived. */
  salt?: string;
  /** Authorized scopes for this recall; scoped items outside are excluded. */
  authorizedScopeIds?: readonly string[];
  /** Raw query accepted for hashing only; NEVER stored. */
  query?: string;
  maxTokens?: number;
  /** Alias for `maxTokens`. */
  tokenBudget?: number;
  embedderMode?: EmbedderMode | string;
  rerankerMode?: RerankerMode | string;
  /** Optional pure clock for default per-stage elapsed measurement. */
  now?: () => number;
}

function toAuthScopeSet(
  scopes: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (scopes === undefined) return undefined;
  return new Set(scopes.filter((scope) => typeof scope === "string").map((scope) => scope.trim()));
}

/**
 * Ordered, content-free stage recorder.
 *
 * Re-recording a stage replaces its earlier snapshot; `toTrace()` always emits
 * stages in canonical pipeline order and ids/reasons in deterministic order.
 */
export class StageTraceRecorder {
  readonly salt: string;
  private readonly authorizedScopeIds: readonly string[] | undefined;
  private readonly maxTokens: number;
  private readonly queryHash: string | undefined;
  private readonly now: (() => number) | undefined;
  private lastNowMs: number | undefined;
  private embedderMode: EmbedderMode;
  private rerankerMode: RerankerMode;
  private readonly stageSnapshots = new Map<TraceStage, StageSnapshot>();
  private readonly pseudonymCache = new Map<string, string>();
  private lastTokensUsed = 0;

  constructor(options: StageTraceRecorderOptions = {}) {
    const rawSalt =
      typeof options.salt === "string" && options.salt.length > 0
        ? options.salt
        : randomBytes(16).toString("hex");
    this.salt = deriveSalt(rawSalt);
    this.authorizedScopeIds = options.authorizedScopeIds?.slice();
    this.maxTokens = nonNegativeCount(options.maxTokens ?? options.tokenBudget);
    this.queryHash = queryHashFor(this.salt, options.query);
    this.embedderMode = normalizeEmbedderMode(options.embedderMode);
    this.rerankerMode = normalizeRerankerMode(options.rerankerMode);
    this.now = options.now;
    if (options.now !== undefined) {
      const t = options.now();
      this.lastNowMs = isFiniteNumber(t) ? t : undefined;
    }
  }

  /** Salted pseudonym for one evidence id in this trace. */
  pseudonymize(rawId: string): string {
    const key = rawId.trim();
    const cached = this.pseudonymCache.get(key);
    if (cached !== undefined) return cached;
    const hashed = pseudonymizeEvidenceId(this.salt, key);
    this.pseudonymCache.set(key, hashed);
    return hashed;
  }

  /** Update the default active modes (downstream stages inherit them). */
  setModes(modes: {
    embedderMode?: EmbedderMode | string;
    rerankerMode?: RerankerMode | string;
  }): void {
    if (modes.embedderMode !== undefined) {
      this.embedderMode = normalizeEmbedderMode(modes.embedderMode);
    }
    if (modes.rerankerMode !== undefined) {
      this.rerankerMode = normalizeRerankerMode(modes.rerankerMode);
    }
  }

  /**
   * Record (or replace) one stage snapshot. `stage` must be canonical; unknown
   * stages throw so integration mistakes are visible in tests.
   */
  recordStage(stage: TraceStage, input: StageRecordInput = {}): StageSnapshot {
    if (!(TRACE_STAGES as readonly string[]).includes(stage)) {
      throw new RangeError(`StageTraceRecorder: unknown stage ${String(stage)}`);
    }
    const authScopes =
      input.authorizedScopeIds !== undefined
        ? toAuthScopeSet(input.authorizedScopeIds)
        : toAuthScopeSet(this.authorizedScopeIds);

    const hasEnumeratedItems =
      Array.isArray(input.items) || Array.isArray(input.ids);
    const rawItems = Array.isArray(input.items)
      ? input.items
      : Array.isArray(input.ids)
        ? input.ids
        : [];
    const normalizedItems = normalizeItemList(
      rawItems,
      this.salt,
      authScopes,
      this.pseudonymCache,
    );

    const explicitReasons = readReasonCounts(input.reasons);
    const dropped = normalizeDroppedList(input.dropped, this.salt, authScopes);
    const derivedFromItems = buildNormalizedStage(
      normalizedItems,
      explicitReasons,
      dropped,
      true,
    );

    const explicitScopeEntries = readScopeCountInput(input.scopes);
    const scopeCounts = new Map<string, number>();
    if (derivedFromItems.scopeCounts.size > 0) {
      for (const [scopeHash, count] of derivedFromItems.scopeCounts) {
        scopeCounts.set(scopeHash, count);
      }
    } else if (explicitScopeEntries.length > 0) {
      for (const entry of explicitScopeEntries) {
        if (authScopes !== undefined && !authScopes.has(entry.scopeId)) continue;
        const scopeHash = pseudonymizeScopeId(this.salt, entry.scopeId);
        scopeCounts.set(scopeHash, (scopeCounts.get(scopeHash) ?? 0) + entry.count);
      }
    }

    let ids = derivedFromItems.ids;
    let count: number;
    let countBasis: "ids" | "aggregate";
    if (hasEnumeratedItems) {
      count = ids.length;
      countBasis = "ids";
    } else if (scopeCounts.size > 0) {
      count = [...scopeCounts.values()].reduce((sum, value) => sum + value, 0);
      countBasis = "aggregate";
    } else if (input.count !== undefined) {
      count = nonNegativeCount(input.count);
      countBasis = "aggregate";
    } else {
      count = 0;
      countBasis = "ids";
    }

    let scores = derivedFromItems.hadItemScores
      ? computeScoreRange(derivedFromItems.scores)
      : null;

    const reasonCounts = new Map(derivedFromItems.reasonCounts);
    if (input.withheld === true) {
      const withheldAmount = Math.max(1, ids.length || count);
      addReasonCount(reasonCounts, "withheld_by_sufficiency", withheldAmount);
      ids = [];
      scores = null;
      count = 0;
      countBasis = "ids";
    }

    let elapsedMs = nonNegativeMs(input.elapsedMs);
    if (input.elapsedMs === undefined && this.now !== undefined) {
      const t = this.now();
      if (isFiniteNumber(t)) {
        elapsedMs = this.lastNowMs === undefined ? 0 : nonNegativeMs(t - this.lastNowMs);
        this.lastNowMs = t;
      }
    }

    const tokensUsedRaw = input.tokensUsed ?? input.tokenBudgetConsumed;
    const tokensUsed = isFiniteNumber(tokensUsedRaw)
      ? nonNegativeCount(tokensUsedRaw)
      : this.lastTokensUsed;
    this.lastTokensUsed = tokensUsed;

    if (input.embedderMode !== undefined) {
      this.embedderMode = normalizeEmbedderMode(input.embedderMode);
    }
    if (input.rerankerMode !== undefined) {
      this.rerankerMode = normalizeRerankerMode(input.rerankerMode);
    }

    const { reasons, reasonCounts: reasonCountsRecord } = sortedReasons(reasonCounts);
    const itemScopes: Record<string, string> = {};
    for (const id of ids) {
      const scopeHash = derivedFromItems.itemScopes.get(id);
      if (scopeHash !== undefined) itemScopes[id] = scopeHash;
    }
    const snapshot: StageSnapshot = {
      stage,
      count,
      countBasis,
      ids,
      scores,
      elapsedMs,
      tokensUsed,
      embedderMode: this.embedderMode,
      rerankerMode: this.rerankerMode,
      reasons,
      reasonCounts: reasonCountsRecord,
      scopeCounts: sortedScopeCounts(scopeCounts),
      ...(Object.keys(itemScopes).length > 0 ? { itemScopes } : {}),
    };
    this.stageSnapshots.set(stage, snapshot);
    return snapshot;
  }

  /** Alias for {@link recordStage}. */
  record(stage: TraceStage, input: StageRecordInput = {}): StageSnapshot {
    return this.recordStage(stage, input);
  }

  /** Build the deterministic, sanitized trace for this recall. */
  toTrace(): RetrievalStageTrace {
    const stages: StageSnapshot[] = [...this.stageSnapshots.values()]
      .sort((a, b) => STAGE_INDEX[a.stage] - STAGE_INDEX[b.stage])
      .map((snapshot) => ({
        stage: snapshot.stage,
        count: snapshot.count,
        countBasis: snapshot.countBasis,
        ids: snapshot.ids.slice(),
        scores: snapshot.scores === null ? null : { ...snapshot.scores },
        elapsedMs: snapshot.elapsedMs,
        tokensUsed: snapshot.tokensUsed,
        embedderMode: snapshot.embedderMode,
        rerankerMode: snapshot.rerankerMode,
        reasons: snapshot.reasons.slice(),
        reasonCounts: { ...snapshot.reasonCounts },
        scopeCounts: snapshot.scopeCounts.map((entry) => ({ ...entry })),
        ...(snapshot.itemScopes !== undefined
          ? { itemScopes: { ...snapshot.itemScopes } }
          : {}),
      }));
    const totalElapsed = round2(
      stages.reduce((sum, snapshot) => sum + snapshot.elapsedMs, 0),
    );
    const consumedTokens = stages.reduce(
      (max, snapshot) => Math.max(max, snapshot.tokensUsed),
      0,
    );
    const authorizedScopes =
      this.authorizedScopeIds === undefined
        ? []
        : [
            ...new Set(
              this.authorizedScopeIds
                .filter((scope) => scope.trim().length > 0)
                .map((scope) => pseudonymizeScopeId(this.salt, scope)),
            ),
          ].sort();
    const raw: RetrievalStageTrace = {
      schema: STAGE_TRACE_SCHEMA,
      traceId: sha256Hex(`${this.salt}:trace`),
      salt: this.salt,
      contentFree: true,
      embedderMode: this.embedderMode,
      rerankerMode: this.rerankerMode,
      tokenBudget: {
        maxTokens: this.maxTokens,
        consumedTokens,
      },
      elapsedMs: totalElapsed,
      ...(this.queryHash !== undefined ? { queryHash: this.queryHash } : {}),
      authorizedScopes,
      stages,
    };
    return raw;
  }

  /** Sanitized JSON-serializable trace (always passes the safety guard). */
  serialize(): string {
    return JSON.stringify(sanitizeStageTrace(this.toTrace()));
  }
}

// ---------------------------------------------------------------------------
// sanitizeStageTrace — privacy & scope safety guard
// ---------------------------------------------------------------------------

export interface SanitizeStageTraceOptions {
  /**
   * Scopes authorized for this export. When provided, scope attribution and
   * raw scoped items are filtered to this allowlist. When omitted, raw scope
   * ids are still stripped and canonical hashes preserved.
   */
  authorizedScopeIds?: readonly string[];
  /** Optional strict item allowlist (raw evidence ids); survivors recompute counts. */
  authorizedIds?: readonly string[];
  /** Optional salt override (used to hash raw ids/scope ids in a legacy trace). */
  salt?: string;
}

function normalizeOptions(
  options: SanitizeStageTraceOptions | readonly string[] | undefined,
): SanitizeStageTraceOptions {
  if (Array.isArray(options)) return { authorizedScopeIds: options };
  if (isRecord(options)) return options as SanitizeStageTraceOptions;
  return {};
}

function sanitizeStageSnapshot(
  rawStage: unknown,
  salt: string,
  authScopes: ReadonlySet<string> | undefined,
  allowedIds: ReadonlySet<string> | undefined,
): StageSnapshot | undefined {
  if (!isRecord(rawStage)) return undefined;
  const stage = validStage(rawStage.stage);
  if (stage === undefined) return undefined;

  const rawItemsArray = Array.isArray(rawStage.items)
    ? rawStage.items
    : undefined;
  const rawIdsArray = Array.isArray(rawStage.ids)
    ? rawStage.ids
    : undefined;
  const canonicalAggregate =
    rawStage.countBasis === "aggregate" &&
    rawItemsArray === undefined &&
    (rawIdsArray === undefined || rawIdsArray.length === 0);
  const hasEnumerableItems =
    rawItemsArray !== undefined ||
    (rawIdsArray !== undefined && !canonicalAggregate);
  const itemsSource = rawItemsArray ?? rawIdsArray;

  const allowedScopeHashes =
    authScopes !== undefined
      ? new Set(
          [...authScopes]
            .filter((scope) => scope.length > 0)
            .map((scope) => pseudonymizeScopeId(salt, scope)),
        )
      : undefined;

  const normalizedItems = normalizeItemList(itemsSource, salt, authScopes);
  // Canonical traces carry an id→scopeHash map so narrower exports can filter
  // unauthorized scoped items even though ids are already pseudonymous.
  if (isRecord(rawStage.itemScopes)) {
    const rawItemScopes = rawStage.itemScopes;
    for (const item of normalizedItems) {
      const rawScopeHash = rawItemScopes[item.id];
      if (typeof rawScopeHash !== "string" || rawScopeHash.trim().length === 0) continue;
      item.scopeHash = normalizeStoredScope(salt, rawScopeHash);
    }
  }
  let filteredByScope = false;
  let scopedItems = normalizedItems;
  if (allowedScopeHashes !== undefined && isRecord(rawStage.itemScopes)) {
    scopedItems = normalizedItems.filter((item) => {
      if (item.scopeHash === undefined) return true;
      const allowed = allowedScopeHashes.has(item.scopeHash);
      if (!allowed) filteredByScope = true;
      return allowed;
    });
  }
  const filteredItems =
    allowedIds === undefined
      ? scopedItems
      : scopedItems.filter((item) => allowedIds.has(item.id));

  const explicitReasons = new Map<StageReasonCode, number>();
  const hasCanonicalReasonCounts = isRecord(rawStage.reasonCounts);
  if (hasCanonicalReasonCounts) {
    const parsed = readReasonCounts(rawStage.reasonCounts);
    for (const [code, count] of parsed) addReasonCount(explicitReasons, code, count);
  } else {
    const parsed = readReasonCounts(rawStage.reasons);
    for (const [code, count] of parsed) addReasonCount(explicitReasons, code, count);
  }
  const dropped = normalizeDroppedList(rawStage.dropped, salt, authScopes);
  const normalized = buildNormalizedStage(filteredItems, explicitReasons, dropped, true);

  let ids = normalized.ids;
  let scores: StageScoreRange | null = normalized.hadItemScores
    ? computeScoreRange(normalized.scores)
    : null;

  // Canonical traces carry aggregate ranges but no per-item scores.
  if (!normalized.hadItemScores) {
    scores = filteredByScope ? null : sanitizeScoreRange(rawStage.scores);
  }

  // Scope attribution: canonical `scopeCounts` (hashed) or raw `scopes` input.
  const scopeCounts = new Map<string, number>();
  const rawScopeCounts = rawStage.scopeCounts;
  if (Array.isArray(rawScopeCounts)) {
    for (const entry of rawScopeCounts) {
      if (!isRecord(entry)) continue;
      const rawScope =
        typeof entry.scopeHash === "string"
          ? entry.scopeHash
          : typeof entry.scopeIdHash === "string"
            ? entry.scopeIdHash
            : typeof entry.scopeId === "string"
              ? entry.scopeId
              : "";
      if (rawScope.trim().length === 0) continue;
      const scopeHash = normalizeStoredScope(salt, rawScope);
      if (allowedScopeHashes !== undefined && !allowedScopeHashes.has(scopeHash)) {
        continue;
      }
      const count = nonNegativeCount(entry.count);
      if (count <= 0) continue;
      scopeCounts.set(scopeHash, (scopeCounts.get(scopeHash) ?? 0) + count);
    }
  } else if (rawStage.scopes !== undefined) {
    const entries = readScopeCountInput(rawStage.scopes);
    for (const entry of entries) {
      if (authScopes === undefined) continue;
      if (!authScopes.has(entry.scopeId)) continue;
      const scopeHash = pseudonymizeScopeId(salt, entry.scopeId);
      scopeCounts.set(scopeHash, (scopeCounts.get(scopeHash) ?? 0) + entry.count);
    }
  }

  // Preserve item-derived scope counts only when no explicit filtered scopes exist.
  if (scopeCounts.size === 0 && normalized.scopeCounts.size > 0) {
    for (const [scopeHash, count] of normalized.scopeCounts) {
      if (allowedIds !== undefined) continue;
      if (allowedScopeHashes !== undefined && !allowedScopeHashes.has(scopeHash)) {
        continue;
      }
      scopeCounts.set(scopeHash, (scopeCounts.get(scopeHash) ?? 0) + count);
    }
  }

  let count: number;
  let countBasis: "ids" | "aggregate";
  const hasScopeAttribution =
    (Array.isArray(rawScopeCounts) && rawScopeCounts.length > 0) ||
    rawStage.scopes !== undefined;
  if (hasEnumerableItems) {
    count = ids.length;
    countBasis = "ids";
  } else if (hasScopeAttribution) {
    count = [...scopeCounts.values()].reduce((sum, value) => sum + value, 0);
    countBasis = "aggregate";
  } else if (canonicalAggregate) {
    count = nonNegativeCount(rawStage.count);
    countBasis = "aggregate";
  } else {
    count = nonNegativeCount(rawStage.count);
    countBasis = count > 0 && ids.length === 0 ? "aggregate" : "ids";
  }

  const reasonCounts = new Map(normalized.reasonCounts);
  if (rawStage.withheld === true) {
    const withheldAmount = Math.max(1, ids.length || count);
    addReasonCount(reasonCounts, "withheld_by_sufficiency", withheldAmount);
    ids = [];
    scores = null;
    count = 0;
    countBasis = "ids";
  }

  const { reasons, reasonCounts: reasonCountsRecord } = sortedReasons(reasonCounts);
  const itemScopes: Record<string, string> = {};
  for (const id of ids) {
    const scopeHash = normalized.itemScopes.get(id);
    if (scopeHash !== undefined) itemScopes[id] = scopeHash;
  }
  return {
    stage,
    count,
    countBasis,
    ids,
    scores,
    elapsedMs: nonNegativeMs(rawStage.elapsedMs),
    tokensUsed: nonNegativeCount(
      rawStage.tokensUsed ?? rawStage.tokenBudgetConsumed,
    ),
    embedderMode: normalizeEmbedderMode(rawStage.embedderMode),
    rerankerMode: normalizeRerankerMode(rawStage.rerankerMode),
    reasons,
    reasonCounts: reasonCountsRecord,
    scopeCounts: sortedScopeCounts(scopeCounts),
    ...(Object.keys(itemScopes).length > 0 ? { itemScopes } : {}),
  };
}

/**
 * Privacy & scope safety guard. Rebuilds a whitelisted, deterministic trace:
 * strips all raw text/query/content/unknown fields, hashes non-hash ids and
 * scopes with the trace salt, filters unauthorized scope attribution and raw
 * scoped items/invalid counts, and never copies existence-signal fields.
 */
export function sanitizeStageTrace(
  trace: RetrievalStageTrace | string | unknown,
  options: SanitizeStageTraceOptions | readonly string[] = {},
): RetrievalStageTrace {
  const opts = normalizeOptions(options);
  let parsed: unknown = trace;
  if (typeof trace === "string") {
    try {
      parsed = JSON.parse(trace);
    } catch {
      parsed = {};
    }
  }
  const raw: Record<string, unknown> = isRecord(parsed) ? parsed : {};

  const rawSalt =
    typeof opts.salt === "string" && opts.salt.length > 0
      ? opts.salt
      : raw.salt;
  const salt = normalizeSaltForSanitize(rawSalt);
  const authScopes =
    opts.authorizedScopeIds !== undefined
      ? toAuthScopeSet(opts.authorizedScopeIds)
      : undefined;
  const allowedIdHashes =
    opts.authorizedIds !== undefined
      ? new Set(
          opts.authorizedIds
            .filter((id): id is string => typeof id === "string")
            .map((id) => normalizeStoredId(salt, id))
            .filter((id) => id.length > 0),
        )
      : undefined;

  // Top-level mode/elapsed/budget fields.
  const rawStages = Array.isArray(raw.stages) ? raw.stages : [];
  const stageByStage = new Map<TraceStage, StageSnapshot>();
  for (const rawStage of rawStages) {
    const sanitized = sanitizeStageSnapshot(rawStage, salt, authScopes, allowedIdHashes);
    if (sanitized !== undefined) stageByStage.set(sanitized.stage, sanitized);
  }
  const stages = [...stageByStage.values()].sort(
    (a, b) => STAGE_INDEX[a.stage] - STAGE_INDEX[b.stage],
  );

  // Authorized scope hashes (canonical), filtered when an allowlist is given.
  const allowedScopeHashes =
    authScopes !== undefined
      ? new Set(
          [...authScopes]
            .filter((scope) => scope.length > 0)
            .map((scope) => pseudonymizeScopeId(salt, scope)),
        )
      : undefined;
  const scopeHashSet = new Set<string>();
  if (Array.isArray(raw.authorizedScopes)) {
    for (const entry of raw.authorizedScopes) {
      if (typeof entry !== "string" || entry.trim().length === 0) continue;
      const hash = normalizeStoredScope(salt, entry);
      if (allowedScopeHashes !== undefined && !allowedScopeHashes.has(hash)) continue;
      scopeHashSet.add(hash);
    }
  }
  if (typeof raw.scopeId === "string" && raw.scopeId.trim().length > 0) {
    if (authScopes !== undefined && authScopes.has(raw.scopeId.trim())) {
      scopeHashSet.add(pseudonymizeScopeId(salt, raw.scopeId.trim()));
    }
  }
  const authorizedScopes = [...scopeHashSet].sort();

  const rawTraceId = typeof raw.traceId === "string" ? raw.traceId.trim() : "";
  const traceId =
    rawTraceId.length === 0
      ? sha256Hex(`${salt}:trace`)
      : isSha256Hex(rawTraceId)
        ? rawTraceId
        : pseudonymizeEvidenceId(salt, rawTraceId);

  let queryHash: string | undefined;
  if (isSha256Hex(raw.queryHash)) {
    queryHash = raw.queryHash;
  } else if (typeof raw.queryHash === "string" && raw.queryHash.length > 0) {
    queryHash = sha256Hex(`${salt}:query:${raw.queryHash}`);
  } else if (typeof raw.query === "string") {
    queryHash = sha256Hex(`${salt}:query:${raw.query}`);
  }

  const rawBudget = isRecord(raw.tokenBudget) ? raw.tokenBudget : {};
  const maxTokens = nonNegativeCount(
    rawBudget.maxTokens ?? raw.maxTokens ?? 0,
  );
  const consumedTokens = nonNegativeCount(
    rawBudget.consumedTokens ??
      raw.consumedTokens ??
      stages.reduce((max, stage) => Math.max(max, stage.tokensUsed), 0),
  );

  const sanitized: RetrievalStageTrace = {
    schema: STAGE_TRACE_SCHEMA,
    traceId,
    salt,
    contentFree: true,
    embedderMode: normalizeEmbedderMode(raw.embedderMode),
    rerankerMode: normalizeRerankerMode(raw.rerankerMode),
    tokenBudget: {
      maxTokens,
      consumedTokens,
    },
    elapsedMs: nonNegativeMs(raw.elapsedMs),
    ...(queryHash !== undefined ? { queryHash } : {}),
    authorizedScopes,
    stages,
  };
  return sanitized;
}

// ---------------------------------------------------------------------------
// Evaluation-only loss-stage classifier
// ---------------------------------------------------------------------------

function stageMembership(
  snapshot: StageSnapshot | undefined,
  idHash: string,
  inherited: boolean,
): boolean {
  if (snapshot === undefined) return inherited;
  if (snapshot.ids.length > 0) return snapshot.ids.includes(idHash);
  if (snapshot.countBasis === "aggregate") {
    return snapshot.count > 0 ? true : false;
  }
  return snapshot.ids.includes(idHash);
}

function candidateStageMembership(
  byStage: ReadonlyMap<TraceStage, StageSnapshot>,
  idHash: string,
): boolean {
  for (const stage of [
    "candidate_lexical",
    "candidate_dense",
    "candidate_graph",
  ] as const) {
    const snapshot = byStage.get(stage);
    if (snapshot === undefined) continue;
    if (snapshot.ids.includes(idHash)) return true;
    if (snapshot.ids.length === 0 && snapshot.countBasis === "aggregate" && snapshot.count > 0) {
      return true;
    }
  }
  return false;
}

function stageAtOrAfter(
  byStage: ReadonlyMap<TraceStage, StageSnapshot>,
  idHash: string,
): LossStage {
  const presentAtCandidates = candidateStageMembership(byStage, idHash);
  if (!presentAtCandidates) return "candidate_miss";
  const fused = stageMembership(byStage.get("fused"), idHash, true);
  if (!fused) return "fusion_drop";
  const reranked = stageMembership(byStage.get("reranked"), idHash, fused);
  if (!reranked) return "rerank_drop";
  const selected = stageMembership(byStage.get("selected_topk"), idHash, reranked);
  if (!selected) return "topk_cutoff";
  const packed = stageMembership(byStage.get("packed_serialized"), idHash, selected);
  if (!packed) return "packing_clip";
  const gated = stageMembership(byStage.get("sufficiency_gate"), idHash, packed);
  if (!gated) return "sufficiency_refusal";
  return "survived";
}

export interface RequiredLossDetail {
  /** Pseudonymous id used in the trace. */
  id: string;
  lossStage: LossStage;
}

export interface FirstLossClassification {
  lossStage: LossStage;
  /** Earliest pipeline stage snapshot where the first required id vanished. */
  lostAtStage: TraceStage | null;
  /** Pseudonymous required ids first lost at that stage (sorted). */
  lostIds: string[];
  /** Deterministic per-required diagnosis sorted by pseudonymous id. */
  required: RequiredLossDetail[];
}

const LOSS_TO_STAGE: Readonly<Record<Exclude<LossStage, "survived">, TraceStage>> =
  Object.freeze({
    candidate_miss: "candidate_lexical",
    fusion_drop: "fused",
    rerank_drop: "reranked",
    topk_cutoff: "selected_topk",
    packing_clip: "packed_serialized",
    sufficiency_refusal: "sufficiency_gate",
  });

function requiredList(
  requiredIds: Iterable<string> | ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  if (typeof requiredIds === "string") {
    out.push(requiredIds);
    return out;
  }
  if (requiredIds === null || requiredIds === undefined) return out;
  if (typeof (requiredIds as Iterable<string>)[Symbol.iterator] !== "function") {
    return out;
  }
  for (const entry of requiredIds) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      out.push(entry.trim());
    }
  }
  return out;
}

/**
 * Evaluation-only loss attribution.
 *
 * Given a trace and required authorized evidence ids, returns the earliest
 * pipeline outcome in deterministic order:
 * `candidate_miss` → `fusion_drop` → `rerank_drop` → `topk_cutoff` →
 * `packing_clip` → `sufficiency_refusal` → `survived`.
 *
 * Required ids are hashed with the trace's per-trace salt; already-pseudonymous
 * required ids present in the trace are also accepted. Input order never
 * changes the answer.
 */
export function classifyFirstLossStage(
  trace: RetrievalStageTrace | string | unknown,
  requiredIds: Iterable<string> | ReadonlySet<string>,
): LossStage {
  return classifyStageLosses(trace, requiredIds).lossStage;
}

/** Detailed form of {@link classifyFirstLossStage} for per-required reports. */
export function classifyStageLosses(
  trace: RetrievalStageTrace | string | unknown,
  requiredIds: Iterable<string> | ReadonlySet<string>,
): FirstLossClassification {
  const sanitized = sanitizeStageTrace(trace);
  const byStage = new Map<TraceStage, StageSnapshot>();
  const allIds = new Set<string>();
  for (const snapshot of sanitized.stages) {
    byStage.set(snapshot.stage, snapshot);
    for (const id of snapshot.ids) allIds.add(id);
  }

  const hashes = new Set<string>();
  for (const rawRequired of requiredList(requiredIds)) {
    const hashed = normalizeStoredId(sanitized.salt, rawRequired);
    if (allIds.has(hashed)) {
      hashes.add(hashed);
    } else if (isSha256Hex(rawRequired) && allIds.has(rawRequired)) {
      hashes.add(rawRequired);
    } else {
      hashes.add(hashed);
    }
  }
  if (hashes.size === 0) {
    return {
      lossStage: "survived",
      lostAtStage: null,
      lostIds: [],
      required: [],
    };
  }

  const required: RequiredLossDetail[] = [...hashes]
    .sort()
    .map((id) => ({ id, lossStage: stageAtOrAfter(byStage, id) }));
  let first: LossStage = "survived";
  for (const entry of required) {
    if (LOSS_RANK[entry.lossStage] < LOSS_RANK[first]) first = entry.lossStage;
  }
  const lostIds =
    first === "survived"
      ? []
      : required
          .filter((entry) => entry.lossStage === first)
          .map((entry) => entry.id)
          .sort();
  const lostAtStage = first === "survived" ? null : LOSS_TO_STAGE[first];
  return {
    lossStage: first,
    lostAtStage,
    lostIds,
    required,
  };
}
