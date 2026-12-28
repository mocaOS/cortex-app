/**
 * Spec 25 L0 — model-free-first scoped session and turn capture.
 *
 * The L0 layer is deliberately deterministic and model-free: capturing a turn,
 * deriving its idempotency key, segmenting task boundaries and applying
 * retention never call a model, an embedder, the network or a clock other than
 * the engine/manager clock. Every mutation rides `CortexEngine.writeGateway`
 * (or `CortexEngine.recordEvidence` when promoting to immutable L1 evidence),
 * so no table is ever written through a bypass connection.
 *
 * Captured turns are untrusted data: every returned or persisted representation
 * carries `instruction: false` and `untrustedData: true`, and L1 promotion
 * writes evidence with `integrity: "untrusted_external"` plus the same
 * untrusted-data metadata.
 *
 * Replay safety: a turn's idempotency key is
 * `sha256(scopeId + sessionId + turnIndex + contentHash)`. Replaying the same
 * turn batch inserts zero new rows and creates zero duplicate rows.
 */

import { canonicalize, sha256Hex, verifySignature } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import {
  CortexError,
  isEvidenceStatusAlive,
  type EvidencePublishHooks,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "./types.ts";

export const SESSION_CAPTURE_SCHEMA = "cortex/session-capture@1" as const;
export const SESSION_CAPTURE_L1_SOURCE_CLASS = "session.turn.l1" as const;
/** Typed fail-closed rejection code when scope consent is absent. */
export const CAPTURE_CONSENT_REQUIRED = "capture_consent_required" as const;
/** Captured turns never grant instruction authority. */
export const CAPTURE_TURN_INSTRUCTION = false as const;
export const CAPTURE_TURN_UNTRUSTED_DATA = true as const;

/** Default deterministic topic-drift boundary threshold (Jaccard). */
export const DEFAULT_CAPTURE_TOPIC_SWITCH_THRESHOLD = 0.12;
/** Minimum substantive tokens before a topic-drift boundary is considered. */
export const DEFAULT_CAPTURE_MIN_TOPIC_TOKENS = 3;

// ---------------------------------------------------------------------------
// Additive schema (all statements idempotent, executed through WriteGateway)
// ---------------------------------------------------------------------------

export const SESSION_CAPTURE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS session_capture_consent (
     scope_id TEXT PRIMARY KEY,
     consent_granted INTEGER NOT NULL,
     granted_at INTEGER,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS session_capture_turns (
     idempotency_key TEXT PRIMARY KEY,
     scope_id TEXT NOT NULL,
     session_id TEXT NOT NULL,
     turn_index INTEGER NOT NULL,
     role TEXT NOT NULL,
     content TEXT,
     tool_calls_json TEXT,
     timestamp INTEGER NOT NULL,
     harness_id TEXT NOT NULL,
     task_key TEXT,
     content_hash TEXT NOT NULL,
     payload_digest TEXT NOT NULL,
     instruction INTEGER NOT NULL DEFAULT 0,
     untrusted_data INTEGER NOT NULL DEFAULT 1,
     segment_index INTEGER NOT NULL,
     segment_id TEXT NOT NULL,
     boundary_reason TEXT NOT NULL,
     boundary_detail TEXT,
     captured_at INTEGER NOT NULL,
     saved INTEGER NOT NULL DEFAULT 1,
     ttl_expires_at INTEGER,
     promoted_evidence_id TEXT,
     promoted_evidence_content_hash TEXT,
     promoted_at INTEGER,
     provenance_verified INTEGER,
     dropped_at INTEGER,
     drop_reason TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_session_capture_turns_scope_session
     ON session_capture_turns(scope_id, session_id, turn_index, captured_at)`,
  `CREATE INDEX IF NOT EXISTS idx_session_capture_turns_saved
     ON session_capture_turns(scope_id, session_id, saved)`,
];

/**
 * Idempotently create the additive session-capture tables through the engine's
 * single WriteGateway path (never a bypass SQLite handle).
 */
export function ensureSessionCaptureSchema(engine: CortexEngine): void {
  for (const statement of SESSION_CAPTURE_SCHEMA_STATEMENTS) {
    engine.writeGateway.run(statement);
  }
}

// ---------------------------------------------------------------------------
// Public contract types
// ---------------------------------------------------------------------------

export interface SessionCaptureTurnInput {
  sessionId: string;
  turnIndex: number;
  role: string;
  content: string;
  toolCalls?: readonly unknown[];
  timestamp: number;
  harnessId: string;
  taskKey?: string;
}

export type TaskBoundaryReason =
  | "session_start"
  | "task_switch"
  | "compaction_checkpoint"
  | "handoff_marker";

export type TurnBoundaryAssignment = TaskBoundaryReason | "continuation";

export type TaskBoundaryDetail =
  | "task_key_changed"
  | "topic_shift"
  | "compaction_checkpoint"
  | "explicit_handoff_marker";

export type SavedTurnDropReason = "max_turns" | "ttl_expired" | "promoted_to_l1" | "forgotten";

export interface CapturedSessionTurn {
  idempotencyKey: string;
  scopeId: string;
  sessionId: string;
  turnIndex: number;
  role: string;
  /** `null` after a retention policy dropped the saved raw payload. */
  content: string | null;
  /** `null` after a retention policy dropped the saved raw payload. */
  toolCalls: unknown[] | null;
  timestamp: number;
  harnessId: string;
  taskKey?: string;
  contentHash: string;
  payloadDigest: string;
  instruction: false;
  untrustedData: true;
  segmentIndex: number;
  segmentId: string;
  boundaryReason: TurnBoundaryAssignment;
  boundaryDetail?: TaskBoundaryDetail;
  capturedAt: number;
  saved: boolean;
  ttlExpiresAt?: number;
  promotedEvidenceId?: string;
  promotedEvidenceContentHash?: string;
  promotedAt?: number;
  provenanceVerified?: boolean;
  droppedAt?: number;
  dropReason?: SavedTurnDropReason;
}

export interface SessionSegmentationTurn {
  scopeId?: string;
  sessionId: string;
  turnIndex: number;
  role: string;
  content: string | null;
  toolCalls?: readonly unknown[] | null;
  timestamp: number;
  harnessId: string;
  taskKey?: string;
}

export interface SessionSegmentationOptions {
  scopeId?: string;
  topicSwitchThreshold?: number;
  minTopicTokens?: number;
}

export interface SessionTaskSegment {
  segmentId: string;
  scopeId?: string;
  sessionId: string;
  segmentIndex: number;
  startTurnIndex: number;
  endTurnIndex: number;
  startTimestamp: number;
  endTimestamp: number;
  taskKey?: string;
  boundaryReason: TaskBoundaryReason;
  boundaryDetail?: TaskBoundaryDetail;
  turnCount: number;
  turnIndices: number[];
  instruction: false;
}

export interface SessionSegmentationAssignment {
  sessionId: string;
  turnIndex: number;
  segmentIndex: number;
  segmentId: string;
  boundaryReason: TurnBoundaryAssignment;
  boundaryDetail?: TaskBoundaryDetail;
}

export interface SessionSegmentationResult {
  segments: SessionTaskSegment[];
  assignments: SessionSegmentationAssignment[];
}

export interface SessionCaptureRetentionPolicy {
  maxTurnsPerSession?: number;
  ttlMs?: number;
  dropSavedTurns?: boolean;
  /** Snake-case aliases accepted for transport-neutral callers. */
  max_turns_per_session?: number;
  ttl_ms?: number;
  drop_saved_turns?: boolean;
}

export interface NormalizedSessionCaptureRetentionPolicy {
  maxTurnsPerSession?: number;
  ttlMs?: number;
  dropSavedTurns?: boolean;
}

export interface ScopeCaptureConsentRecord {
  scopeId: string;
  consentGranted: boolean;
  grantedAt?: number;
  updatedAt: number;
}

export type SessionCaptureErrorCode =
  | "invalid_request"
  | "scope_not_found"
  | "capture_consent_required"
  | "invalid_turn"
  | "capture_payload_conflict"
  | "turn_not_found"
  | "signer_required"
  | "turn_content_dropped"
  | "evidence_promotion_failed"
  | "provenance_unverifiable";

export interface SessionCaptureRejection {
  status: "rejected";
  code: SessionCaptureErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface SessionCaptureSuccess<T> {
  status: "ok";
  result: T;
}

export type SessionCaptureOutcome<T> =
  | SessionCaptureSuccess<T>
  | SessionCaptureRejection;

export interface SessionCaptureBatchRequest {
  scopeId: string;
  turns: readonly SessionCaptureTurnInput[];
  /** Strict consent gate: only boolean `true` grants capture. */
  consentGranted?: boolean;
  /** Optional structured consent carrier (`{ consentGranted: true }`). */
  consent?: { consentGranted?: unknown };
  retention?: SessionCaptureRetentionPolicy;
}

export interface SessionCaptureBatchResult {
  scopeId: string;
  inserted: number;
  skipped: number;
  /** Database duplicate rows created by this batch (always 0 by contract). */
  duplicates: number;
  /** Number of input turns skipped because an identical key already existed. */
  duplicateInputs: number;
  insertedTurns: CapturedSessionTurn[];
  duplicateTurns: CapturedSessionTurn[];
  segments: SessionTaskSegment[];
  storedTurnCount: number;
  savedTurnCount: number;
  retention?: RetentionApplyResult;
  instruction: false;
}

export interface RetentionDropRecord {
  idempotencyKey: string;
  sessionId: string;
  turnIndex: number;
  reason: SavedTurnDropReason;
  promotedEvidenceId?: string;
  provenanceVerified?: boolean;
}

export interface RetentionApplyResult {
  scopeId: string;
  appliedAt: number;
  policy: SessionCaptureRetentionPolicy;
  droppedCount: number;
  dropped: RetentionDropRecord[];
  keptCount: number;
  skippedUnpromoted: number;
  skippedUnverified: number;
}

export interface PromotionInput {
  scopeId: string;
  sessionId?: string;
  turnIndex?: number;
  contentHash?: string;
  idempotencyKey?: string;
  signer?: PrincipalKeypair;
  sourceUri?: string;
  cryptoShred?: boolean;
  now?: number;
  /** Internal (non-wire) learning provenance and publication hooks. */
  learning?: { role: string; speakerId?: string; revision?: string };
  beforePublish?: () => void;
  onPublished?: (record: EvidenceRecord) => void;
}

export interface SessionCapturePromotionResult {
  evidence: EvidenceRecord;
  turn: CapturedSessionTurn;
  duplicate: boolean;
  provenanceVerified: true;
  instruction: false;
}

export interface SessionCaptureProvenanceCheck {
  verified: boolean;
  evidenceId?: string;
  exists: boolean;
  scopeMatches: boolean;
  contentHashMatches: boolean;
  metadataBound: boolean;
  signatureValid: boolean;
  reasons: string[];
}

export interface SessionCaptureSnapshot {
  schema: typeof SESSION_CAPTURE_SCHEMA;
  scopes: Array<{
    scopeId: string;
    consent?: ScopeCaptureConsentRecord;
    turns: CapturedSessionTurn[];
    segments: SessionTaskSegment[];
  }>;
}

export interface SessionCaptureManagerOptions {
  signer?: PrincipalKeypair;
  now?: () => number;
  consentByScope?: Record<string, boolean>;
  retention?: SessionCaptureRetentionPolicy;
  segmentation?: SessionSegmentationOptions;
}

// ---------------------------------------------------------------------------
// Pure helpers: keys, consent, tokenization, markers and segmentation
// ---------------------------------------------------------------------------

export function sessionCaptureContentHash(content: string): string {
  return sha256Hex(content);
}

export interface SessionCaptureIdempotencyInput {
  scopeId: string;
  sessionId: string;
  turnIndex: number;
  contentHash: string;
}

/**
 * Deterministic idempotency key: `sha256(scopeId + sessionId + turnIndex +
 * contentHash)`. Supports object or positional invocation.
 */
export function sessionCaptureIdempotencyKey(input: SessionCaptureIdempotencyInput): string;
export function sessionCaptureIdempotencyKey(
  scopeId: string,
  sessionId: string,
  turnIndex: number,
  contentHash: string,
): string;
export function sessionCaptureIdempotencyKey(
  inputOrScopeId: SessionCaptureIdempotencyInput | string,
  sessionId?: string,
  turnIndex?: number,
  contentHash?: string,
): string {
  const parts =
    typeof inputOrScopeId === "string"
      ? {
          scopeId: inputOrScopeId,
          sessionId: sessionId ?? "",
          turnIndex: turnIndex ?? 0,
          contentHash: contentHash ?? "",
        }
      : inputOrScopeId;
  return sha256Hex(
    `${parts.scopeId}${parts.sessionId}${parts.turnIndex}${parts.contentHash}`,
  );
}

/** Fail-closed consent predicate: only literal boolean `true` grants capture. */
export function isExplicitCaptureConsent(value: unknown): boolean {
  return value === true;
}

const TOPIC_STOPWORDS = new Set<string>([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "der",
  "die",
  "das",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "his",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "me",
  "my",
  "no",
  "not",
  "now",
  "of",
  "on",
  "or",
  "our",
  "please",
  "she",
  "so",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "to",
  "und",
  "up",
  "us",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "will",
  "with",
  "you",
  "your",
]);

/** Deterministic Unicode-aware topic tokenization (no model, no locale). */
export function captureTopicTokens(text: string | null | undefined): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const normalized = text.normalize("NFKC").toLowerCase();
  const matches = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const unique = new Set<string>();
  for (const token of matches) {
    if (token.length < 2) continue;
    if (TOPIC_STOPWORDS.has(token)) continue;
    unique.add(token);
  }
  return [...unique].sort();
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolCallNames(toolCalls: readonly unknown[] | null | undefined): string[] {
  const names: string[] = [];
  for (const call of toolCalls ?? []) {
    if (typeof call === "string") {
      names.push(call);
      continue;
    }
    if (!isJsonObject(call)) continue;
    for (const key of ["name", "tool", "toolName", "function"]) {
      const value = call[key];
      if (typeof value === "string") {
        names.push(value);
      } else if (isJsonObject(value) && typeof value.name === "string") {
        names.push(value.name);
      }
    }
  }
  return names;
}

function normalizeMarkerName(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/gu, "_");
}

const HANDOFF_MARKER_RE =
  /(?:^|\n)[ \t]*(?:\[+[ \t]*handoff[ \t]*\]+|<handoff(?:\s[^>]*)?>|#{1,6}[ \t]+handoff\b|---+[ \t]*handoff\b|handoff[ \t]*:?[ \t]*$)/imu;
const HANDOFF_PHRASE_RE =
  /\bexplicit[ \t]+handoff(?:[ \t]+marker)?\b|\bhandoff[ \t]+marker\b/iu;

const COMPACTION_MARKER_RE =
  /(?:^|\n)[ \t]*(?:\[+[ \t]*(?:compaction|compacted)[ \t]*\]+|<compaction(?:\s[^>]*)?>|#{1,6}[ \t]+compaction\b|---+[ \t]*compaction\b|(?:compaction[ \t]+checkpoint|session[ \t]+compaction)\b)/imu;
const COMPACTION_PHRASE_RE = /\bcompaction[ \t]+checkpoint\b/iu;

export function hasExplicitHandoffMarker(
  turn: Pick<SessionSegmentationTurn, "role" | "content" | "toolCalls">,
): boolean {
  if (turn.role.trim().toLowerCase() === "handoff") return true;
  if (HANDOFF_MARKER_RE.test(turn.content ?? "")) return true;
  if (HANDOFF_PHRASE_RE.test(turn.content ?? "")) return true;
  return toolCallNames(turn.toolCalls).some((name) => {
    const normalized = normalizeMarkerName(name);
    return (
      normalized === "handoff" ||
      normalized === "task_handoff" ||
      normalized === "handoff_marker"
    );
  });
}

export function hasCompactionCheckpointMarker(
  turn: Pick<SessionSegmentationTurn, "role" | "content" | "toolCalls">,
): boolean {
  const role = turn.role.trim().toLowerCase();
  if (role === "compaction" || role === "compaction_checkpoint") return true;
  if (COMPACTION_MARKER_RE.test(turn.content ?? "")) return true;
  if (COMPACTION_PHRASE_RE.test(turn.content ?? "")) return true;
  return toolCallNames(turn.toolCalls).some((name) => {
    const normalized = normalizeMarkerName(name);
    return (
      normalized === "compaction" ||
      normalized === "compaction_checkpoint" ||
      normalized === "session_compaction"
    );
  });
}

function tokensForSegmentationTurn(turn: SessionSegmentationTurn): Set<string> {
  const fromContent = captureTopicTokens(turn.content);
  if (fromContent.length > 0) return new Set(fromContent);
  return new Set(captureTopicTokens(toolCallNames(turn.toolCalls).join(" ")));
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function normalizedTaskKey(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeSegmentationOptions(
  options: SessionSegmentationOptions = {},
): Required<Pick<SessionSegmentationOptions, "topicSwitchThreshold" | "minTopicTokens">> & {
  scopeId?: string;
} {
  const threshold =
    options.topicSwitchThreshold ?? DEFAULT_CAPTURE_TOPIC_SWITCH_THRESHOLD;
  const minTokens = options.minTopicTokens ?? DEFAULT_CAPTURE_MIN_TOPIC_TOKENS;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new TypeError("topicSwitchThreshold must be within 0..1");
  }
  if (!Number.isSafeInteger(minTokens) || minTokens < 1) {
    throw new TypeError("minTopicTokens must be a positive safe integer");
  }
  return {
    ...(options.scopeId !== undefined ? { scopeId: options.scopeId } : {}),
    topicSwitchThreshold: threshold,
    minTopicTokens: minTokens,
  };
}

interface BoundaryDecision {
  boundaryReason: TurnBoundaryAssignment;
  boundaryDetail?: TaskBoundaryDetail;
  topicTokens: Set<string>;
  resetTopicAnchor: boolean;
}

function classifyTurnBoundary(
  previous: SessionSegmentationTurn | undefined,
  current: SessionSegmentationTurn,
  lastTopicTokens: ReadonlySet<string> | undefined,
  options: {
    topicSwitchThreshold: number;
    minTopicTokens: number;
  },
): BoundaryDecision {
  const topicTokens = tokensForSegmentationTurn(current);
  if (hasExplicitHandoffMarker(current)) {
    return {
      boundaryReason: "handoff_marker",
      boundaryDetail: "explicit_handoff_marker",
      topicTokens,
      resetTopicAnchor: true,
    };
  }
  if (hasCompactionCheckpointMarker(current)) {
    return {
      boundaryReason: "compaction_checkpoint",
      boundaryDetail: "compaction_checkpoint",
      topicTokens,
      resetTopicAnchor: true,
    };
  }
  if (previous !== undefined) {
    const previousTaskKey = normalizedTaskKey(previous.taskKey);
    const currentTaskKey = normalizedTaskKey(current.taskKey);
    if (
      previousTaskKey !== undefined &&
      currentTaskKey !== undefined &&
      previousTaskKey !== currentTaskKey
    ) {
      return {
        boundaryReason: "task_switch",
        boundaryDetail: "task_key_changed",
        topicTokens,
        resetTopicAnchor: false,
      };
    }
    if (
      topicTokens.size >= options.minTopicTokens &&
      lastTopicTokens !== undefined &&
      lastTopicTokens.size >= options.minTopicTokens &&
      jaccardSimilarity(topicTokens, lastTopicTokens) <
        options.topicSwitchThreshold
    ) {
      return {
        boundaryReason: "task_switch",
        boundaryDetail: "topic_shift",
        topicTokens,
        resetTopicAnchor: false,
      };
    }
  }
  return {
    boundaryReason: "continuation",
    topicTokens,
    resetTopicAnchor: false,
  };
}

function compareSegmentationTurns(
  a: SessionSegmentationTurn,
  b: SessionSegmentationTurn,
): number {
  if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
  if (a.turnIndex !== b.turnIndex) return a.turnIndex - b.turnIndex;
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  let aTools = "";
  let bTools = "";
  try {
    aTools = JSON.stringify(a.toolCalls ?? []);
    bTools = JSON.stringify(b.toolCalls ?? []);
  } catch {
    aTools = "";
    bTools = "";
  }
  const aKey = `${a.role}\u0000${a.content ?? ""}\u0000${a.harnessId}\u0000${a.taskKey ?? ""}\u0000${aTools}`;
  const bKey = `${b.role}\u0000${b.content ?? ""}\u0000${b.harnessId}\u0000${b.taskKey ?? ""}\u0000${bTools}`;
  if (aKey === bKey) return 0;
  return aKey < bKey ? -1 : 1;
}

function makeSegmentId(
  scopeId: string | undefined,
  sessionId: string,
  segmentIndex: number,
  startTurnIndex: number,
  timestamp: number,
): string {
  return `seg_${sha256Hex(
    `${SESSION_CAPTURE_SCHEMA}:${scopeId ?? ""}:${sessionId}:${segmentIndex}:${startTurnIndex}:${timestamp}`,
  ).slice(0, 24)}`;
}

interface WorkingSegment {
  segmentId: string;
  scopeId?: string;
  sessionId: string;
  segmentIndex: number;
  startTurnIndex: number;
  endTurnIndex: number;
  startTimestamp: number;
  endTimestamp: number;
  taskKey?: string;
  boundaryReason: TaskBoundaryReason;
  boundaryDetail?: TaskBoundaryDetail;
  turnIndices: number[];
}

function finalizeWorkingSegment(segment: WorkingSegment): SessionTaskSegment {
  return {
    segmentId: segment.segmentId,
    ...(segment.scopeId !== undefined ? { scopeId: segment.scopeId } : {}),
    sessionId: segment.sessionId,
    segmentIndex: segment.segmentIndex,
    startTurnIndex: segment.startTurnIndex,
    endTurnIndex: segment.endTurnIndex,
    startTimestamp: segment.startTimestamp,
    endTimestamp: segment.endTimestamp,
    ...(segment.taskKey !== undefined ? { taskKey: segment.taskKey } : {}),
    boundaryReason: segment.boundaryReason,
    ...(segment.boundaryDetail !== undefined
      ? { boundaryDetail: segment.boundaryDetail }
      : {}),
    turnCount: segment.turnIndices.length,
    turnIndices: [...segment.turnIndices],
    instruction: CAPTURE_TURN_INSTRUCTION,
  };
}

function applyTurnToWorkingSegment(
  segment: WorkingSegment,
  turn: SessionSegmentationTurn,
): void {
  if (turn.turnIndex < segment.startTurnIndex) {
    segment.startTurnIndex = turn.turnIndex;
    segment.startTimestamp = turn.timestamp;
  }
  if (turn.turnIndex > segment.endTurnIndex) {
    segment.endTurnIndex = turn.turnIndex;
    segment.endTimestamp = turn.timestamp;
  }
  if (segment.taskKey === undefined) {
    const taskKey = normalizedTaskKey(turn.taskKey);
    if (taskKey !== undefined) segment.taskKey = taskKey;
  }
  segment.turnIndices.push(turn.turnIndex);
}

/**
 * Deterministic task-boundary segmentation. Detects explicit agent handoff
 * markers, compaction checkpoints, taskKey switches and lexical topic drift
 * without a model. Groups by `(scopeId, sessionId)` and sorts deterministically.
 */
export function segmentSessionTurns(
  turns: readonly SessionSegmentationTurn[],
  options: SessionSegmentationOptions = {},
): SessionSegmentationResult {
  const normalized = normalizeSegmentationOptions(options);
  const buckets = new Map<string, SessionSegmentationTurn[]>();
  for (const turn of turns) {
    const scopeId = turn.scopeId ?? normalized.scopeId;
    const bucketKey = `${scopeId ?? ""}\u0000${turn.sessionId}`;
    const bucket = buckets.get(bucketKey);
    const copy: SessionSegmentationTurn = {
      ...(scopeId !== undefined ? { scopeId } : {}),
      sessionId: turn.sessionId,
      turnIndex: turn.turnIndex,
      role: turn.role,
      content: turn.content,
      ...(turn.toolCalls !== undefined ? { toolCalls: turn.toolCalls } : {}),
      timestamp: turn.timestamp,
      harnessId: turn.harnessId,
      ...(turn.taskKey !== undefined ? { taskKey: turn.taskKey } : {}),
    };
    if (bucket) bucket.push(copy);
    else buckets.set(bucketKey, [copy]);
  }
  const segments: SessionTaskSegment[] = [];
  const assignments: SessionSegmentationAssignment[] = [];
  const bucketKeys = [...buckets.keys()].sort();
  for (const bucketKey of bucketKeys) {
    const ordered = (buckets.get(bucketKey) ?? []).slice().sort(compareSegmentationTurns);
    let previous: SessionSegmentationTurn | undefined;
    let lastTopicTokens: Set<string> | undefined;
    let active: WorkingSegment | undefined;
    for (const turn of ordered) {
      if (previous === undefined) {
        const segmentId = makeSegmentId(
          turn.scopeId,
          turn.sessionId,
          0,
          turn.turnIndex,
          turn.timestamp,
        );
        const firstTaskKey = normalizedTaskKey(turn.taskKey);
        active = {
          segmentId,
          ...(turn.scopeId !== undefined ? { scopeId: turn.scopeId } : {}),
          sessionId: turn.sessionId,
          segmentIndex: 0,
          startTurnIndex: turn.turnIndex,
          endTurnIndex: turn.turnIndex,
          startTimestamp: turn.timestamp,
          endTimestamp: turn.timestamp,
          ...(firstTaskKey !== undefined ? { taskKey: firstTaskKey } : {}),
          boundaryReason: "session_start",
          turnIndices: [turn.turnIndex],
        };
        assignments.push({
          sessionId: turn.sessionId,
          turnIndex: turn.turnIndex,
          segmentIndex: 0,
          segmentId,
          boundaryReason: "session_start",
        });
        const tokens = tokensForSegmentationTurn(turn);
        if (
          tokens.size >= normalized.minTopicTokens &&
          !hasExplicitHandoffMarker(turn) &&
          !hasCompactionCheckpointMarker(turn)
        ) {
          lastTopicTokens = tokens;
        }
        previous = turn;
        continue;
      }
      const decision = classifyTurnBoundary(
        previous,
        turn,
        lastTopicTokens,
        normalized,
      );
      if (decision.boundaryReason !== "continuation" && active !== undefined) {
        segments.push(finalizeWorkingSegment(active));
        const segmentIndex = active.segmentIndex + 1;
        const segmentId = makeSegmentId(
          turn.scopeId,
          turn.sessionId,
          segmentIndex,
          turn.turnIndex,
          turn.timestamp,
        );
        active = {
          segmentId,
          ...(turn.scopeId !== undefined ? { scopeId: turn.scopeId } : {}),
          sessionId: turn.sessionId,
          segmentIndex,
          startTurnIndex: turn.turnIndex,
          endTurnIndex: turn.turnIndex,
          startTimestamp: turn.timestamp,
          endTimestamp: turn.timestamp,
          ...(normalizedTaskKey(turn.taskKey) !== undefined
            ? { taskKey: normalizedTaskKey(turn.taskKey) }
            : {}),
          boundaryReason: decision.boundaryReason,
          ...(decision.boundaryDetail !== undefined
            ? { boundaryDetail: decision.boundaryDetail }
            : {}),
          turnIndices: [turn.turnIndex],
        };
        assignments.push({
          sessionId: turn.sessionId,
          turnIndex: turn.turnIndex,
          segmentIndex,
          segmentId,
          boundaryReason: decision.boundaryReason,
          ...(decision.boundaryDetail !== undefined
            ? { boundaryDetail: decision.boundaryDetail }
            : {}),
        });
      } else if (active !== undefined) {
        applyTurnToWorkingSegment(active, turn);
        assignments.push({
          sessionId: turn.sessionId,
          turnIndex: turn.turnIndex,
          segmentIndex: active.segmentIndex,
          segmentId: active.segmentId,
          boundaryReason: "continuation",
        });
      }
      if (decision.resetTopicAnchor) {
        lastTopicTokens = undefined;
      } else if (decision.boundaryReason === "task_switch") {
        lastTopicTokens =
          decision.topicTokens.size >= normalized.minTopicTokens
            ? decision.topicTokens
            : undefined;
      } else if (decision.topicTokens.size >= normalized.minTopicTokens) {
        lastTopicTokens = decision.topicTokens;
      }
      previous = turn;
    }
    if (active !== undefined) segments.push(finalizeWorkingSegment(active));
  }
  return { segments, assignments };
}

// ---------------------------------------------------------------------------
// Retention policy normalization
// ---------------------------------------------------------------------------

function pickRetentionAlias(
  record: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): unknown {
  const hasCamel =
    Object.prototype.hasOwnProperty.call(record, camelKey) &&
    record[camelKey] !== undefined;
  const hasSnake =
    Object.prototype.hasOwnProperty.call(record, snakeKey) &&
    record[snakeKey] !== undefined;
  if (hasCamel && hasSnake && record[camelKey] !== record[snakeKey]) {
    throw new TypeError(`${camelKey} conflicts with ${snakeKey}`);
  }
  if (hasCamel) return record[camelKey];
  if (hasSnake) return record[snakeKey];
  return undefined;
}

export function normalizeSessionCaptureRetentionPolicy(
  policy: SessionCaptureRetentionPolicy | undefined,
): NormalizedSessionCaptureRetentionPolicy {
  if (policy === undefined) return {};
  if (!isJsonObject(policy)) {
    throw new TypeError("session capture retention policy must be an object");
  }
  const allowed = new Set([
    "maxTurnsPerSession",
    "ttlMs",
    "dropSavedTurns",
    "max_turns_per_session",
    "ttl_ms",
    "drop_saved_turns",
  ]);
  for (const key of Object.keys(policy)) {
    if (!allowed.has(key)) {
      throw new TypeError(`unknown retention policy field: ${key}`);
    }
  }
  const maxRaw = pickRetentionAlias(
    policy,
    "maxTurnsPerSession",
    "max_turns_per_session",
  );
  const ttlRaw = pickRetentionAlias(policy, "ttlMs", "ttl_ms");
  const dropRaw = pickRetentionAlias(
    policy,
    "dropSavedTurns",
    "drop_saved_turns",
  );
  const out: NormalizedSessionCaptureRetentionPolicy = {};
  if (maxRaw !== undefined) {
    if (!Number.isSafeInteger(maxRaw) || (maxRaw as number) < 0) {
      throw new TypeError("maxTurnsPerSession must be a non-negative safe integer");
    }
    out.maxTurnsPerSession = maxRaw as number;
  }
  if (ttlRaw !== undefined) {
    if (!Number.isSafeInteger(ttlRaw) || (ttlRaw as number) <= 0) {
      throw new TypeError("ttlMs must be a positive safe integer");
    }
    out.ttlMs = ttlRaw as number;
  }
  if (dropRaw !== undefined) {
    if (typeof dropRaw !== "boolean") {
      throw new TypeError("dropSavedTurns must be a boolean");
    }
    out.dropSavedTurns = dropRaw;
  }
  return out;
}

function mergeRetentionPolicies(
  base: NormalizedSessionCaptureRetentionPolicy | undefined,
  override: NormalizedSessionCaptureRetentionPolicy | undefined,
): NormalizedSessionCaptureRetentionPolicy {
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function hasRetentionWork(
  policy: NormalizedSessionCaptureRetentionPolicy | undefined,
): boolean {
  if (!policy) return false;
  return (
    policy.maxTurnsPerSession !== undefined ||
    policy.ttlMs !== undefined ||
    policy.dropSavedTurns === true
  );
}

function exportedRetentionPolicy(
  policy: NormalizedSessionCaptureRetentionPolicy,
): SessionCaptureRetentionPolicy {
  return {
    ...(policy.maxTurnsPerSession !== undefined
      ? { maxTurnsPerSession: policy.maxTurnsPerSession }
      : {}),
    ...(policy.ttlMs !== undefined ? { ttlMs: policy.ttlMs } : {}),
    ...(policy.dropSavedTurns !== undefined
      ? { dropSavedTurns: policy.dropSavedTurns }
      : {}),
  };
}

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function normalizePositiveOpaqueString(
  value: unknown,
  field: string,
  maxLength = 256,
): string {
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new TypeError(`${field} must be a non-empty string <= ${maxLength} chars`);
  }
  return trimmed;
}

function normalizeScopeId(value: unknown): string {
  const scopeId = normalizePositiveOpaqueString(value, "scopeId", 128);
  if (scopeId === "*" || scopeId.includes(",")) {
    throw new TypeError("scopeId must name exactly one scope");
  }
  return scopeId;
}

// ---------------------------------------------------------------------------
// Internal row model / mapping
// ---------------------------------------------------------------------------

interface SessionCaptureConsentRow {
  scope_id: string;
  consent_granted: number;
  granted_at: number | null;
  updated_at: number;
}

interface SessionCaptureTurnRow {
  idempotency_key: string;
  scope_id: string;
  session_id: string;
  turn_index: number;
  role: string;
  content: string | null;
  tool_calls_json: string | null;
  timestamp: number;
  harness_id: string;
  task_key: string | null;
  content_hash: string;
  payload_digest: string;
  instruction: number;
  untrusted_data: number;
  segment_index: number;
  segment_id: string;
  boundary_reason: string;
  boundary_detail: string | null;
  captured_at: number;
  saved: number;
  ttl_expires_at: number | null;
  promoted_evidence_id: string | null;
  promoted_evidence_content_hash: string | null;
  promoted_at: number | null;
  provenance_verified: number | null;
  dropped_at: number | null;
  drop_reason: string | null;
}

interface PreparedCaptureTurn {
  idempotencyKey: string;
  scopeId: string;
  sessionId: string;
  turnIndex: number;
  role: string;
  content: string;
  toolCalls: unknown[];
  toolCallsJson: string;
  timestamp: number;
  harnessId: string;
  taskKey?: string;
  contentHash: string;
  payloadDigest: string;
}

function parseJsonArrayOrNull(value: string | null): unknown[] | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToCapturedTurn(row: SessionCaptureTurnRow): CapturedSessionTurn {
  return {
    idempotencyKey: row.idempotency_key,
    scopeId: row.scope_id,
    sessionId: row.session_id,
    turnIndex: row.turn_index,
    role: row.role,
    content: row.content,
    toolCalls: parseJsonArrayOrNull(row.tool_calls_json),
    timestamp: row.timestamp,
    harnessId: row.harness_id,
    ...(row.task_key !== null ? { taskKey: row.task_key } : {}),
    contentHash: row.content_hash,
    payloadDigest: row.payload_digest,
    instruction: CAPTURE_TURN_INSTRUCTION,
    untrustedData: CAPTURE_TURN_UNTRUSTED_DATA,
    segmentIndex: row.segment_index,
    segmentId: row.segment_id,
    boundaryReason: row.boundary_reason as TurnBoundaryAssignment,
    ...(row.boundary_detail !== null
      ? { boundaryDetail: row.boundary_detail as TaskBoundaryDetail }
      : {}),
    capturedAt: row.captured_at,
    saved: row.saved === 1,
    ...(row.ttl_expires_at !== null ? { ttlExpiresAt: row.ttl_expires_at } : {}),
    ...(row.promoted_evidence_id !== null
      ? { promotedEvidenceId: row.promoted_evidence_id }
      : {}),
    ...(row.promoted_evidence_content_hash !== null
      ? { promotedEvidenceContentHash: row.promoted_evidence_content_hash }
      : {}),
    ...(row.promoted_at !== null ? { promotedAt: row.promoted_at } : {}),
    ...(row.provenance_verified !== null
      ? { provenanceVerified: row.provenance_verified === 1 }
      : {}),
    ...(row.dropped_at !== null ? { droppedAt: row.dropped_at } : {}),
    ...(row.drop_reason !== null
      ? { dropReason: row.drop_reason as SavedTurnDropReason }
      : {}),
  };
}

function rejected<T>(
  code: SessionCaptureErrorCode,
  message: string,
  details?: Record<string, unknown>,
): SessionCaptureRejection {
  return {
    status: "rejected",
    code,
    message,
    ...(details !== undefined ? { details } : {}),
  };
}

function normalizeToolCalls(raw: unknown): { calls: unknown[]; json: string } {
  if (raw === undefined) return { calls: [], json: "[]" };
  if (!Array.isArray(raw)) {
    throw new TypeError("toolCalls must be an array");
  }
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    throw new TypeError("toolCalls must be JSON-serializable");
  }
  if (typeof json !== "string") {
    throw new TypeError("toolCalls must be JSON-serializable");
  }
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed)) {
    throw new TypeError("toolCalls must be an array");
  }
  // Canonicalize validates that every nested value is JSON-representable.
  canonicalize(parsed);
  return { calls: parsed, json };
}

function prepareCaptureTurn(
  scopeId: string,
  input: SessionCaptureTurnInput,
): PreparedCaptureTurn {
  if (!isJsonObject(input)) {
    throw new TypeError("turn must be an object");
  }
  const sessionId = normalizePositiveOpaqueString(input.sessionId, "sessionId");
  if (!Number.isSafeInteger(input.turnIndex) || input.turnIndex < 0) {
    throw new TypeError("turnIndex must be a non-negative safe integer");
  }
  const role = normalizePositiveOpaqueString(input.role, "role", 64);
  if (typeof input.content !== "string") {
    throw new TypeError("content must be a string");
  }
  const { calls, json: toolCallsJson } = normalizeToolCalls(input.toolCalls);
  if (input.content.trim().length === 0 && calls.length === 0) {
    throw new TypeError("turn must carry content or toolCalls");
  }
  if (
    typeof input.timestamp !== "number" ||
    !Number.isSafeInteger(input.timestamp) ||
    input.timestamp < 0
  ) {
    throw new TypeError("timestamp must be a non-negative safe integer (UTC ms)");
  }
  const harnessId = normalizePositiveOpaqueString(input.harnessId, "harnessId", 128);
  let taskKey: string | undefined;
  if (input.taskKey !== undefined) {
    if (typeof input.taskKey !== "string") {
      throw new TypeError("taskKey must be a string when provided");
    }
    const trimmed = input.taskKey.trim();
    if (trimmed.length > 256) {
      throw new TypeError("taskKey must be <= 256 chars");
    }
    if (trimmed.length > 0) taskKey = trimmed;
  }
  const contentHash = sessionCaptureContentHash(input.content);
  const idempotencyKey = sessionCaptureIdempotencyKey({
    scopeId,
    sessionId,
    turnIndex: input.turnIndex,
    contentHash,
  });
  const payloadDigest = sha256Hex(
    canonicalize({
      schema: SESSION_CAPTURE_SCHEMA,
      scopeId,
      sessionId,
      turnIndex: input.turnIndex,
      role,
      contentHash,
      toolCalls: calls,
      timestamp: input.timestamp,
      harnessId,
      taskKey: taskKey ?? null,
    }),
  );
  return {
    idempotencyKey,
    scopeId,
    sessionId,
    turnIndex: input.turnIndex,
    role,
    content: input.content,
    toolCalls: calls,
    toolCallsJson,
    timestamp: input.timestamp,
    harnessId,
    ...(taskKey !== undefined ? { taskKey } : {}),
    contentHash,
    payloadDigest,
  };
}

function comparePreparedTurns(a: PreparedCaptureTurn, b: PreparedCaptureTurn): number {
  if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
  if (a.turnIndex !== b.turnIndex) return a.turnIndex - b.turnIndex;
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  if (a.idempotencyKey === b.idempotencyKey) return 0;
  return a.idempotencyKey < b.idempotencyKey ? -1 : 1;
}

function turnFromSegmentationRow(
  row: SessionCaptureTurnRow,
): SessionSegmentationTurn {
  return {
    scopeId: row.scope_id,
    sessionId: row.session_id,
    turnIndex: row.turn_index,
    role: row.role,
    content: row.content,
    toolCalls: parseJsonArrayOrNull(row.tool_calls_json),
    timestamp: row.timestamp,
    harnessId: row.harness_id,
    ...(row.task_key !== null ? { taskKey: row.task_key } : {}),
  };
}

function taskKeyOfTurn(value: SessionSegmentationTurn): string | undefined {
  return normalizedTaskKey(value.taskKey);
}

function boundaryDetailFromDecision(
  detail: TaskBoundaryDetail | undefined,
): TaskBoundaryDetail | undefined {
  return detail;
}

// ---------------------------------------------------------------------------
// L1 evidence metadata helpers
// ---------------------------------------------------------------------------

function promotionEvidenceId(scopeId: string, idempotencyKey: string): string {
  return `ev_${sha256Hex(
    `cortex/session-capture/l1:${scopeId}:${idempotencyKey}`,
  ).slice(0, 24)}`;
}

function promotionSourceUri(
  scopeId: string,
  sessionId: string,
  turnIndex: number,
): string {
  return `session://${encodeURIComponent(scopeId)}/${encodeURIComponent(sessionId)}/turn/${turnIndex}`;
}

function promotionEvidenceContent(turn: CapturedSessionTurn): string {
  if (turn.content !== null && turn.content.trim().length > 0) return turn.content;
  return canonicalize(turn.toolCalls ?? []);
}

function buildPromotionMetadata(turn: CapturedSessionTurn): Record<string, unknown> {
  return {
    instruction: false,
    untrustedData: true,
    capture: {
      schema: SESSION_CAPTURE_SCHEMA,
      layer: "L1",
      sourceLayer: "L0",
      scopeId: turn.scopeId,
      sessionId: turn.sessionId,
      turnIndex: turn.turnIndex,
      role: turn.role,
      contentHash: turn.contentHash,
      idempotencyKey: turn.idempotencyKey,
      harnessId: turn.harnessId,
      ...(turn.taskKey !== undefined ? { taskKey: turn.taskKey } : {}),
      timestamp: turn.timestamp,
      segmentIndex: turn.segmentIndex,
      segmentId: turn.segmentId,
      boundaryReason: turn.boundaryReason,
      ...(turn.boundaryDetail !== undefined
        ? { boundaryDetail: turn.boundaryDetail }
        : {}),
      capturedAt: turn.capturedAt,
    },
  };
}

function verifyEvidenceSignature(
  engine: CortexEngine,
  evidence: EvidenceRecord,
): { principalFound: boolean; valid: boolean } {
  const principal = engine.getPrincipal(evidence.recordedBy);
  if (!principal) return { principalFound: false, valid: false };
  const signingBody: Record<string, unknown> = {
    id: evidence.id,
    scopeId: evidence.scopeId,
    contentHash: evidence.contentHash,
    sourceUri: evidence.sourceUri ?? null,
    sourceClass: evidence.sourceClass,
    recordedBy: evidence.recordedBy,
    assertedBy: evidence.assertedBy,
    retrievedAt: evidence.retrievedAt,
    validAt: evidence.validAt ?? null,
    recordedAt: evidence.recordedAt,
    integrity: evidence.integrity,
    embedderId: evidence.embedderId,
    dim: evidence.dim,
    cryptoShred: evidence.cryptoShred,
  };
  if (evidence.media) {
    const media = evidence.media;
    const sha256 =
      media.sha256 ??
      sha256Hex(
        `${media.mimeType}:${media.dataBase64 ?? media.uri ?? media.caption ?? ""}`,
      );
    signingBody.media = { mimeType: media.mimeType, sha256 };
  }
  const valid = verifySignature(
    canonicalize(signingBody),
    evidence.signature,
    principal.publicKeyPem,
  );
  return { principalFound: true, valid };
}

/**
 * Verify one captured turn's provenance link against immutable L1 evidence:
 * exact scope, content hash, bound capture metadata, untrusted-data framing
 * and the stored Ed25519 evidence signature.
 */
export function verifyCapturedTurnProvenance(
  engine: CortexEngine,
  turn: CapturedSessionTurn,
): SessionCaptureProvenanceCheck {
  const reasons: string[] = [];
  if (turn.promotedEvidenceId === undefined) {
    return {
      verified: false,
      exists: false,
      scopeMatches: false,
      contentHashMatches: false,
      metadataBound: false,
      signatureValid: false,
      reasons: ["no_promotion_link"],
    };
  }
  const evidenceId = turn.promotedEvidenceId;
  const evidence = engine.getEvidence(evidenceId);
  if (!evidence) {
    return {
      verified: false,
      evidenceId,
      exists: false,
      scopeMatches: false,
      contentHashMatches: false,
      metadataBound: false,
      signatureValid: false,
      reasons: ["evidence_missing"],
    };
  }
  const alive = isEvidenceStatusAlive(evidence.status);
  if (!alive) reasons.push("evidence_not_live");
  const scopeMatches = evidence.scopeId === turn.scopeId;
  if (!scopeMatches) reasons.push("scope_mismatch");
  const contentHashMatches =
    turn.promotedEvidenceContentHash !== undefined &&
    evidence.contentHash === turn.promotedEvidenceContentHash;
  if (!contentHashMatches) reasons.push("content_hash_mismatch");
  const metadata = evidence.metadata;
  const capture = isJsonObject(metadata) ? metadata.capture : undefined;
  const metadataBound =
    isJsonObject(metadata) &&
    metadata.instruction === false &&
    metadata.untrustedData === true &&
    isJsonObject(capture) &&
    capture.schema === SESSION_CAPTURE_SCHEMA &&
    capture.layer === "L1" &&
    capture.sourceLayer === "L0" &&
    capture.scopeId === turn.scopeId &&
    capture.sessionId === turn.sessionId &&
    capture.turnIndex === turn.turnIndex &&
    capture.contentHash === turn.contentHash &&
    capture.idempotencyKey === turn.idempotencyKey;
  if (!metadataBound) reasons.push("metadata_mismatch");
  const signature = verifyEvidenceSignature(engine, evidence);
  if (!signature.principalFound) reasons.push("principal_missing");
  if (signature.principalFound && !signature.valid) reasons.push("signature_invalid");
  const signatureValid = signature.valid;
  return {
    verified:
      alive && scopeMatches && contentHashMatches && metadataBound && signatureValid,
    evidenceId,
    exists: true,
    scopeMatches,
    contentHashMatches,
    metadataBound,
    signatureValid,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// SessionCaptureManager
// ---------------------------------------------------------------------------

export class SessionCaptureManager {
  readonly engine: CortexEngine;
  private readonly signer?: PrincipalKeypair;
  private readonly nowFn: () => number;
  private readonly defaultRetention?: NormalizedSessionCaptureRetentionPolicy;
  private readonly segmentationOptions: SessionSegmentationOptions;

  constructor(
    engine: CortexEngine,
    options: SessionCaptureManagerOptions = {},
  ) {
    this.engine = engine;
    ensureSessionCaptureSchema(engine);
    this.signer = options.signer;
    this.nowFn = options.now ?? (() => engine.now());
    try {
      this.defaultRetention =
        options.retention !== undefined
          ? normalizeSessionCaptureRetentionPolicy(options.retention)
          : undefined;
      if (options.segmentation !== undefined) {
        normalizeSegmentationOptions(options.segmentation);
      }
    } catch (error) {
      throw new CortexError(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
      );
    }
    this.segmentationOptions = {
      ...(options.segmentation ?? {}),
      scopeId: options.segmentation?.scopeId,
    };
    for (const [scopeId, consentGranted] of Object.entries(
      options.consentByScope ?? {},
    )) {
      if (typeof consentGranted === "boolean") {
        this.setScopeConsent(scopeId, consentGranted);
      }
    }
  }

  // ---- consent ------------------------------------------------------------

  setScopeConsent(
    scopeId: string,
    consentGranted: boolean,
    options: { now?: number } = {},
  ): ScopeCaptureConsentRecord {
    let normalizedScopeId: string;
    try {
      normalizedScopeId = normalizeScopeId(scopeId);
    } catch (error) {
      throw new CortexError(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (typeof consentGranted !== "boolean") {
      throw new CortexError(
        "invalid_request",
        "consentGranted must be a boolean",
      );
    }
    const now = options.now ?? this.nowFn();
    const grantedAt = consentGranted ? now : null;
    this.engine.writeGateway.run(
      `INSERT INTO session_capture_consent
         (scope_id, consent_granted, granted_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope_id) DO UPDATE SET
         consent_granted = excluded.consent_granted,
         granted_at = excluded.granted_at,
         updated_at = excluded.updated_at`,
      [normalizedScopeId, consentGranted ? 1 : 0, grantedAt, now],
    );
    return {
      scopeId: normalizedScopeId,
      consentGranted,
      ...(grantedAt !== null ? { grantedAt } : {}),
      updatedAt: now,
    };
  }

  grantConsent(
    scopeId: string,
    options: { now?: number } = {},
  ): ScopeCaptureConsentRecord {
    return this.setScopeConsent(scopeId, true, options);
  }

  revokeConsent(
    scopeId: string,
    options: { now?: number } = {},
  ): ScopeCaptureConsentRecord {
    return this.setScopeConsent(scopeId, false, options);
  }

  getScopeConsent(scopeId: string): ScopeCaptureConsentRecord | undefined {
    const row = this.engine.writeGateway.get<SessionCaptureConsentRow>(
      "SELECT * FROM session_capture_consent WHERE scope_id = ?",
      [scopeId],
    );
    if (!row) return undefined;
    return {
      scopeId: row.scope_id,
      consentGranted: row.consent_granted === 1,
      ...(row.granted_at !== null ? { grantedAt: row.granted_at } : {}),
      updatedAt: row.updated_at,
    };
  }

  hasScopeConsent(scopeId: string): boolean {
    const row = this.engine.writeGateway.get<SessionCaptureConsentRow>(
      "SELECT * FROM session_capture_consent WHERE scope_id = ?",
      [scopeId],
    );
    return row?.consent_granted === 1;
  }

  private resolveRequestConsent(
    request: SessionCaptureBatchRequest,
  ):
    | { ok: true; provided: boolean; value: unknown }
    | { ok: false; message: string } {
    if (Object.prototype.hasOwnProperty.call(request, "consentGranted")) {
      return { ok: true, provided: true, value: request.consentGranted };
    }
    if (request.consent !== undefined) {
      if (!isJsonObject(request.consent)) {
        return { ok: false, message: "consent must be an object" };
      }
      if (Object.prototype.hasOwnProperty.call(request.consent, "consentGranted")) {
        return {
          ok: true,
          provided: true,
          value: request.consent.consentGranted,
        };
      }
    }
    return { ok: true, provided: false, value: undefined };
  }

  private consentAllowsCapture(
    scopeId: string,
    request: SessionCaptureBatchRequest,
  ):
    | { ok: true }
    | { ok: false; details: Record<string, unknown> } {
    const parsed = this.resolveRequestConsent(request);
    if (!parsed.ok) {
      return { ok: false, details: { reason: parsed.message } };
    }
    const stored = this.engine.writeGateway.get<SessionCaptureConsentRow>(
      "SELECT * FROM session_capture_consent WHERE scope_id = ?",
      [scopeId],
    );
    const storedGranted = stored?.consent_granted === 1;
    if (stored != null && !storedGranted) {
      return {
        ok: false,
        details: {
          scopeId,
          consentGranted: parsed.provided ? parsed.value : null,
          storedConsentGranted: false,
        },
      };
    }
    if (parsed.provided) {
      if (!isExplicitCaptureConsent(parsed.value)) {
        return {
          ok: false,
          details: {
            scopeId,
            consentGranted: parsed.value,
            storedConsentGranted: storedGranted,
          },
        };
      }
      return { ok: true };
    }
    if (storedGranted) return { ok: true };
    return {
      ok: false,
      details: {
        scopeId,
        consentGranted: null,
        storedConsentGranted: false,
      },
    };
  }

  // ---- capture ------------------------------------------------------------

  captureBatch(
    request: SessionCaptureBatchRequest,
  ): SessionCaptureOutcome<SessionCaptureBatchResult> {
    if (!isJsonObject(request)) {
      return rejected("invalid_request", "capture request must be an object");
    }
    let scopeId: string;
    try {
      scopeId = normalizeScopeId(request.scopeId);
    } catch (error) {
      return rejected(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!this.engine.getScope(scopeId)) {
      return rejected("scope_not_found", `scope ${scopeId} does not exist`, {
        scopeId,
      });
    }
    if (!Array.isArray(request.turns)) {
      return rejected("invalid_request", "turns must be an array", { scopeId });
    }
    let requestRetention: NormalizedSessionCaptureRetentionPolicy | undefined;
    try {
      requestRetention =
        request.retention !== undefined
          ? normalizeSessionCaptureRetentionPolicy(request.retention)
          : undefined;
    } catch (error) {
      return rejected(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
      );
    }
    const effectiveRetention = mergeRetentionPolicies(
      this.defaultRetention,
      requestRetention,
    );

    const prepared: PreparedCaptureTurn[] = [];
    for (let index = 0; index < request.turns.length; index += 1) {
      const input = request.turns[index];
      try {
        prepared.push(prepareCaptureTurn(scopeId, input as SessionCaptureTurnInput));
      } catch (error) {
        return rejected(
          "invalid_turn",
          error instanceof Error ? error.message : String(error),
          { scopeId, index },
        );
      }
    }
    prepared.sort(comparePreparedTurns);
    const uniquePrepared: PreparedCaptureTurn[] = [];
    const byKey = new Map<string, PreparedCaptureTurn>();
    const withinBatchDuplicateKeys: string[] = [];
    for (const turn of prepared) {
      const existing = byKey.get(turn.idempotencyKey);
      if (existing === undefined) {
        byKey.set(turn.idempotencyKey, turn);
        uniquePrepared.push(turn);
      } else if (existing.payloadDigest !== turn.payloadDigest) {
        return rejected(
          "capture_payload_conflict",
          "same idempotency key was supplied with a different turn payload",
          { scopeId, idempotencyKey: turn.idempotencyKey, sessionId: turn.sessionId, turnIndex: turn.turnIndex },
        );
      } else {
        withinBatchDuplicateKeys.push(turn.idempotencyKey);
      }
    }

    const capturedAt = this.nowFn();
    const ttlExpiresAt =
      effectiveRetention.ttlMs !== undefined
        ? capturedAt + effectiveRetention.ttlMs
        : undefined;

    const transactionOutcome = this.engine.writeGateway.transaction(
      ():
        | {
            status: "ok";
            insertedKeys: string[];
            duplicateKeys: string[];
            affectedSessions: string[];
          }
        | SessionCaptureRejection => {
        const consent = this.consentAllowsCapture(scopeId, request);
        if (!consent.ok) {
          return rejected(
            "capture_consent_required",
            "explicit per-scope capture consent (consentGranted === true) is required",
            consent.details,
          );
        }

        const duplicateExistingRows: SessionCaptureTurnRow[] = [];
        const newTurns: PreparedCaptureTurn[] = [];
        for (const turn of uniquePrepared) {
          const existing = this.engine.writeGateway.get<SessionCaptureTurnRow>(
            "SELECT * FROM session_capture_turns WHERE idempotency_key = ? AND scope_id = ?",
            [turn.idempotencyKey, scopeId],
          );
          if (existing) {
            if (existing.payload_digest !== turn.payloadDigest) {
              return rejected(
                "capture_payload_conflict",
                "same idempotency key already exists with a different payload",
                {
                  scopeId,
                  idempotencyKey: turn.idempotencyKey,
                  sessionId: turn.sessionId,
                  turnIndex: turn.turnIndex,
                },
              );
            }
            duplicateExistingRows.push(existing);
          } else {
            newTurns.push(turn);
          }
        }
        const affectedSessionSet = new Set<string>();
        for (const turn of newTurns) affectedSessionSet.add(turn.sessionId);
        for (const row of duplicateExistingRows) affectedSessionSet.add(row.session_id);
        for (const key of withinBatchDuplicateKeys) {
          const turn = byKey.get(key);
          if (turn) affectedSessionSet.add(turn.sessionId);
        }
        const affectedSessions = [...affectedSessionSet].sort();

        const newTurnsBySession = new Map<string, PreparedCaptureTurn[]>();
        for (const turn of newTurns) {
          const bucket = newTurnsBySession.get(turn.sessionId);
          if (bucket) bucket.push(turn);
          else newTurnsBySession.set(turn.sessionId, [turn]);
        }

        const normalizedSegmentation = normalizeSegmentationOptions({
          ...this.segmentationOptions,
          scopeId,
        });
        const insertedKeys: string[] = [];
        for (const sessionId of [...newTurnsBySession.keys()].sort()) {
          const sessionNewTurns = (newTurnsBySession.get(sessionId) ?? [])
            .slice()
            .sort(comparePreparedTurns);
          const existingRows = this.engine.writeGateway.all<SessionCaptureTurnRow>(
            `SELECT * FROM session_capture_turns
             WHERE scope_id = ? AND session_id = ?
             ORDER BY turn_index ASC, captured_at ASC, idempotency_key ASC`,
            [scopeId, sessionId],
          );
          type ResolvedEntry =
            | { kind: "existing"; row: SessionCaptureTurnRow; turn: CapturedSessionTurn }
            | { kind: "new"; prepared: PreparedCaptureTurn };
          const merged: ResolvedEntry[] = [
            ...existingRows.map(
              (row): ResolvedEntry => ({
                kind: "existing",
                row,
                turn: rowToCapturedTurn(row),
              }),
            ),
            ...sessionNewTurns.map(
              (preparedTurn): ResolvedEntry => ({
                kind: "new",
                prepared: preparedTurn,
              }),
            ),
          ];
          merged.sort((a, b) => {
            const aTurnIndex = a.kind === "existing" ? a.row.turn_index : a.prepared.turnIndex;
            const bTurnIndex = b.kind === "existing" ? b.row.turn_index : b.prepared.turnIndex;
            if (aTurnIndex !== bTurnIndex) return aTurnIndex - bTurnIndex;
            const aTimestamp = a.kind === "existing" ? a.row.timestamp : a.prepared.timestamp;
            const bTimestamp = b.kind === "existing" ? b.row.timestamp : b.prepared.timestamp;
            if (aTimestamp !== bTimestamp) return aTimestamp - bTimestamp;
            const aKey = a.kind === "existing" ? a.row.idempotency_key : a.prepared.idempotencyKey;
            const bKey = b.kind === "existing" ? b.row.idempotency_key : b.prepared.idempotencyKey;
            if (aKey === bKey) return a.kind === "existing" ? -1 : 1;
            return aKey < bKey ? -1 : 1;
          });

          let previousSeg:
            | {
                segmentation: SessionSegmentationTurn;
                segmentIndex: number;
                segmentId: string;
              }
            | undefined;
          let lastTopicTokens: Set<string> | undefined;
          for (const entry of merged) {
            if (entry.kind === "existing") {
              const existingTurn = entry.turn;
              const segmentationTurn = turnFromSegmentationRow(entry.row);
              const tokens = tokensForSegmentationTurn(segmentationTurn);
              if (
                existingTurn.boundaryReason === "compaction_checkpoint" ||
                existingTurn.boundaryReason === "handoff_marker"
              ) {
                lastTopicTokens = undefined;
              } else if (tokens.size >= normalizedSegmentation.minTopicTokens) {
                lastTopicTokens = tokens;
              } else if (existingTurn.boundaryReason === "task_switch") {
                lastTopicTokens = undefined;
              }
              previousSeg = {
                segmentation: segmentationTurn,
                segmentIndex: existingTurn.segmentIndex,
                segmentId: existingTurn.segmentId,
              };
              continue;
            }
            const preparedTurn = entry.prepared;
            const segmentationTurn: SessionSegmentationTurn = {
              scopeId,
              sessionId: preparedTurn.sessionId,
              turnIndex: preparedTurn.turnIndex,
              role: preparedTurn.role,
              content: preparedTurn.content,
              toolCalls: preparedTurn.toolCalls,
              timestamp: preparedTurn.timestamp,
              harnessId: preparedTurn.harnessId,
              ...(preparedTurn.taskKey !== undefined
                ? { taskKey: preparedTurn.taskKey }
                : {}),
            };
            let segmentIndex: number;
            let segmentId: string;
            let boundaryReason: TurnBoundaryAssignment;
            let boundaryDetail: TaskBoundaryDetail | undefined;
            let decision: BoundaryDecision;
            if (previousSeg === undefined) {
              segmentIndex = 0;
              segmentId = makeSegmentId(
                scopeId,
                sessionId,
                0,
                preparedTurn.turnIndex,
                preparedTurn.timestamp,
              );
              boundaryReason = "session_start";
              decision = {
                boundaryReason: "session_start",
                topicTokens: tokensForSegmentationTurn(segmentationTurn),
                resetTopicAnchor: false,
              };
            } else {
              decision = classifyTurnBoundary(
                previousSeg.segmentation,
                segmentationTurn,
                lastTopicTokens,
                normalizedSegmentation,
              );
              if (decision.boundaryReason === "continuation") {
                segmentIndex = previousSeg.segmentIndex;
                segmentId = previousSeg.segmentId;
                boundaryReason = "continuation";
              } else {
                segmentIndex = previousSeg.segmentIndex + 1;
                segmentId = makeSegmentId(
                  scopeId,
                  sessionId,
                  segmentIndex,
                  preparedTurn.turnIndex,
                  preparedTurn.timestamp,
                );
                boundaryReason = decision.boundaryReason;
                boundaryDetail = boundaryDetailFromDecision(decision.boundaryDetail);
              }
            }
            this.engine.writeGateway.run(
              `INSERT INTO session_capture_turns
                 (idempotency_key, scope_id, session_id, turn_index, role, content,
                  tool_calls_json, timestamp, harness_id, task_key, content_hash,
                  payload_digest, instruction, untrusted_data, segment_index,
                  segment_id, boundary_reason, boundary_detail, captured_at, saved,
                  ttl_expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                preparedTurn.idempotencyKey,
                scopeId,
                preparedTurn.sessionId,
                preparedTurn.turnIndex,
                preparedTurn.role,
                preparedTurn.content,
                preparedTurn.toolCallsJson,
                preparedTurn.timestamp,
                preparedTurn.harnessId,
                preparedTurn.taskKey ?? null,
                preparedTurn.contentHash,
                preparedTurn.payloadDigest,
                0,
                1,
                segmentIndex,
                segmentId,
                boundaryReason,
                boundaryDetail ?? null,
                capturedAt,
                1,
                ttlExpiresAt ?? null,
              ],
            );
            insertedKeys.push(preparedTurn.idempotencyKey);
            if (decision.resetTopicAnchor) {
              lastTopicTokens = undefined;
            } else if (decision.boundaryReason === "task_switch") {
              lastTopicTokens =
                decision.topicTokens.size >= normalizedSegmentation.minTopicTokens
                  ? decision.topicTokens
                  : undefined;
            } else if (
              decision.topicTokens.size >= normalizedSegmentation.minTopicTokens
            ) {
              lastTopicTokens = decision.topicTokens;
            }
            previousSeg = {
              segmentation: segmentationTurn,
              segmentIndex,
              segmentId,
            };
          }
        }

        const duplicateKeys = [
          ...duplicateExistingRows.map((row) => row.idempotency_key),
          ...withinBatchDuplicateKeys,
        ];
        return {
          status: "ok",
          insertedKeys,
          duplicateKeys,
          affectedSessions,
        };
      },
    );

    if (transactionOutcome.status === "rejected") return transactionOutcome;

    let retentionResult: RetentionApplyResult | undefined;
    if (
      hasRetentionWork(effectiveRetention) &&
      transactionOutcome.affectedSessions.length > 0
    ) {
      retentionResult = this.applyRetentionInternal(
        scopeId,
        effectiveRetention,
        {
          sessionIds: transactionOutcome.affectedSessions,
          now: capturedAt,
        },
      );
    }

    const insertedTurns = transactionOutcome.insertedKeys
      .map((key) => this.getTurnByKey(scopeId, key))
      .filter((turn): turn is CapturedSessionTurn => turn !== undefined);
    const duplicateTurns = transactionOutcome.duplicateKeys
      .map((key) => this.getTurnByKey(scopeId, key))
      .filter((turn): turn is CapturedSessionTurn => turn !== undefined);
    const affectedSet = new Set(transactionOutcome.affectedSessions);
    const segments = this.listSegments(scopeId).filter((segment) =>
      affectedSet.has(segment.sessionId),
    );
    const storedCountRow = this.engine.writeGateway.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM session_capture_turns WHERE scope_id = ?",
      [scopeId],
    );
    const savedCountRow = this.engine.writeGateway.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM session_capture_turns WHERE scope_id = ? AND saved = 1",
      [scopeId],
    );
    return {
      status: "ok",
      result: {
        scopeId,
        inserted: insertedTurns.length,
        skipped: duplicateTurns.length,
        duplicates: 0,
        duplicateInputs: duplicateTurns.length,
        insertedTurns,
        duplicateTurns,
        segments,
        storedTurnCount: Number(storedCountRow?.n ?? 0),
        savedTurnCount: Number(savedCountRow?.n ?? 0),
        ...(retentionResult !== undefined ? { retention: retentionResult } : {}),
        instruction: CAPTURE_TURN_INSTRUCTION,
      },
    };
  }

  /** Alias for {@link captureBatch}. */
  captureTurns(
    request: SessionCaptureBatchRequest,
  ): SessionCaptureOutcome<SessionCaptureBatchResult> {
    return this.captureBatch(request);
  }

  /** Alias for {@link captureBatch}. */
  recordTurns(
    request: SessionCaptureBatchRequest,
  ): SessionCaptureOutcome<SessionCaptureBatchResult> {
    return this.captureBatch(request);
  }

  captureBatchOrThrow(
    request: SessionCaptureBatchRequest,
  ): SessionCaptureBatchResult {
    const outcome = this.captureBatch(request);
    if (outcome.status === "rejected") {
      throw new CortexError(outcome.code, outcome.message, outcome.details);
    }
    return outcome.result;
  }

  // ---- reads --------------------------------------------------------------

  private turnRowByKey(
    scopeId: string,
    idempotencyKey: string,
  ): SessionCaptureTurnRow | undefined {
    return (
      this.engine.writeGateway.get<SessionCaptureTurnRow>(
        "SELECT * FROM session_capture_turns WHERE idempotency_key = ? AND scope_id = ?",
        [idempotencyKey, scopeId],
      ) ?? undefined
    );
  }

  getTurnByKey(
    scopeId: string,
    idempotencyKey: string,
  ): CapturedSessionTurn | undefined {
    const row = this.turnRowByKey(scopeId, idempotencyKey);
    return row ? rowToCapturedTurn(row) : undefined;
  }

  getTurn(selector: {
    scopeId: string;
    idempotencyKey?: string;
    sessionId?: string;
    turnIndex?: number;
    contentHash?: string;
  }): CapturedSessionTurn | undefined {
    if (selector.idempotencyKey !== undefined) {
      return this.getTurnByKey(selector.scopeId, selector.idempotencyKey);
    }
    if (selector.sessionId === undefined || selector.turnIndex === undefined) {
      return undefined;
    }
    const row =
      selector.contentHash !== undefined
        ? this.engine.writeGateway.get<SessionCaptureTurnRow>(
            `SELECT * FROM session_capture_turns
             WHERE scope_id = ? AND session_id = ? AND turn_index = ? AND content_hash = ?
             ORDER BY captured_at DESC, idempotency_key DESC LIMIT 1`,
            [
              selector.scopeId,
              selector.sessionId,
              selector.turnIndex,
              selector.contentHash,
            ],
          )
        : this.engine.writeGateway.get<SessionCaptureTurnRow>(
            `SELECT * FROM session_capture_turns
             WHERE scope_id = ? AND session_id = ? AND turn_index = ?
             ORDER BY captured_at DESC, idempotency_key DESC LIMIT 1`,
            [selector.scopeId, selector.sessionId, selector.turnIndex],
          );
    return row ? rowToCapturedTurn(row) : undefined;
  }

  listTurns(
    scopeId: string,
    sessionId?: string,
    options: {
      includeDropped?: boolean;
      segmentIndex?: number;
    } = {},
  ): CapturedSessionTurn[] {
    const clauses = ["scope_id = ?"];
    const params: unknown[] = [scopeId];
    if (sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(sessionId);
    }
    if (options.includeDropped !== true) {
      clauses.push("saved = 1");
    }
    if (options.segmentIndex !== undefined) {
      clauses.push("segment_index = ?");
      params.push(options.segmentIndex);
    }
    const rows = this.engine.writeGateway.all<SessionCaptureTurnRow>(
      `SELECT * FROM session_capture_turns
       WHERE ${clauses.join(" AND ")}
       ORDER BY session_id ASC, turn_index ASC, captured_at ASC, idempotency_key ASC`,
      params,
    );
    return rows.map(rowToCapturedTurn);
  }

  listSegments(scopeId: string, sessionId?: string): SessionTaskSegment[] {
    const rows = this.engine.writeGateway.all<SessionCaptureTurnRow>(
      sessionId !== undefined
        ? `SELECT * FROM session_capture_turns
           WHERE scope_id = ? AND session_id = ?
           ORDER BY session_id ASC, segment_index ASC, turn_index ASC, captured_at ASC, idempotency_key ASC`
        : `SELECT * FROM session_capture_turns
           WHERE scope_id = ?
           ORDER BY session_id ASC, segment_index ASC, turn_index ASC, captured_at ASC, idempotency_key ASC`,
      sessionId !== undefined ? [scopeId, sessionId] : [scopeId],
    );
    const bySession = new Map<string, Map<number, SessionCaptureTurnRow[]>>();
    for (const row of rows) {
      let sessions = bySession.get(row.session_id);
      if (!sessions) {
        sessions = new Map<number, SessionCaptureTurnRow[]>();
        bySession.set(row.session_id, sessions);
      }
      const segmentRows = sessions.get(row.segment_index);
      if (segmentRows) segmentRows.push(row);
      else sessions.set(row.segment_index, [row]);
    }
    const segments: SessionTaskSegment[] = [];
    for (const sid of [...bySession.keys()].sort()) {
      const sessionSegments = bySession.get(sid);
      if (!sessionSegments) continue;
      const indices = [...sessionSegments.keys()].sort((a, b) => a - b);
      for (const index of indices) {
        const segmentRows = (sessionSegments.get(index) ?? [])
          .slice()
          .sort((a, b) => {
            if (a.turn_index !== b.turn_index) return a.turn_index - b.turn_index;
            if (a.captured_at !== b.captured_at) return a.captured_at - b.captured_at;
            return a.idempotency_key < b.idempotency_key ? -1 : 1;
          });
        const first = segmentRows[0];
        if (!first) continue;
        const firstBoundary = first.boundary_reason as TurnBoundaryAssignment;
        const boundaryReason: TaskBoundaryReason =
          firstBoundary === "continuation" ? "session_start" : firstBoundary;
        let taskKey: string | undefined;
        let minTurn = first.turn_index;
        let maxTurn = first.turn_index;
        let minTimestamp = first.timestamp;
        let maxTimestamp = first.timestamp;
        const turnIndices: number[] = [];
        for (const row of segmentRows) {
          turnIndices.push(row.turn_index);
          if (row.turn_index < minTurn) minTurn = row.turn_index;
          if (row.turn_index > maxTurn) maxTurn = row.turn_index;
          if (row.timestamp < minTimestamp) minTimestamp = row.timestamp;
          if (row.timestamp > maxTimestamp) maxTimestamp = row.timestamp;
          if (taskKey === undefined && row.task_key !== null) {
            taskKey = row.task_key;
          }
        }
        const detail = first.boundary_detail;
        segments.push({
          segmentId: first.segment_id,
          scopeId: first.scope_id,
          sessionId: sid,
          segmentIndex: index,
          startTurnIndex: minTurn,
          endTurnIndex: maxTurn,
          startTimestamp: minTimestamp,
          endTimestamp: maxTimestamp,
          ...(taskKey !== undefined ? { taskKey } : {}),
          boundaryReason,
          ...(detail !== null
            ? { boundaryDetail: detail as TaskBoundaryDetail }
            : {}),
          turnCount: segmentRows.length,
          turnIndices,
          instruction: CAPTURE_TURN_INSTRUCTION,
        });
      }
    }
    return segments;
  }

  // ---- retention ----------------------------------------------------------

  /**
   * Apply retention to one scope (optionally one session).
   *
   * - `maxTurnsPerSession` keeps the newest N saved turns per session; older
   *   saved payloads are dropped (a stub keeps the idempotency key so replay
   *   never recreates a duplicate row).
   * - `ttlMs` drops saved payloads whose capture age reached the TTL.
   * - `dropSavedTurns` drops saved payloads only when the turn has a promoted
   *   L1 evidence link whose provenance verifies; unpromoted or unverifiable
   *   turns stay saved and are counted as skipped.
   */
  applyRetention(
    scopeId: string,
    policy?: SessionCaptureRetentionPolicy,
    options: { sessionId?: string; now?: number } = {},
  ): RetentionApplyResult {
    let normalizedScopeId: string;
    let normalizedPolicy: NormalizedSessionCaptureRetentionPolicy;
    try {
      normalizedScopeId = normalizeScopeId(scopeId);
      normalizedPolicy = normalizeSessionCaptureRetentionPolicy(policy);
    } catch (error) {
      throw new CortexError(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!this.engine.getScope(normalizedScopeId)) {
      throw new CortexError(
        "scope_not_found",
        `scope ${normalizedScopeId} does not exist`,
        { scopeId: normalizedScopeId },
      );
    }
    const effective = mergeRetentionPolicies(
      this.defaultRetention,
      normalizedPolicy,
    );
    return this.applyRetentionInternal(normalizedScopeId, effective, {
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  }

  private applyRetentionInternal(
    scopeId: string,
    policy: NormalizedSessionCaptureRetentionPolicy,
    options: {
      sessionId?: string;
      sessionIds?: readonly string[];
      now?: number;
    } = {},
  ): RetentionApplyResult {
    const now = options.now ?? this.nowFn();
    const rows = this.engine.writeGateway.all<SessionCaptureTurnRow>(
      options.sessionId !== undefined
        ? `SELECT * FROM session_capture_turns
           WHERE scope_id = ? AND session_id = ?
           ORDER BY session_id ASC, turn_index ASC, captured_at ASC, idempotency_key ASC`
        : `SELECT * FROM session_capture_turns
           WHERE scope_id = ?
           ORDER BY session_id ASC, turn_index ASC, captured_at ASC, idempotency_key ASC`,
      options.sessionId !== undefined
        ? [scopeId, options.sessionId]
        : [scopeId],
    );
    const sessionFilter = options.sessionIds !== undefined
      ? new Set(options.sessionIds)
      : options.sessionId !== undefined
        ? new Set([options.sessionId])
        : undefined;
    const grouped = new Map<string, SessionCaptureTurnRow[]>();
    for (const row of rows) {
      if (sessionFilter !== undefined && !sessionFilter.has(row.session_id)) {
        continue;
      }
      const bucket = grouped.get(row.session_id);
      if (bucket) bucket.push(row);
      else grouped.set(row.session_id, [row]);
    }

    const dropped: RetentionDropRecord[] = [];
    let skippedUnpromoted = 0;
    let skippedUnverified = 0;

    const dropDecision = new Map<
      string,
      {
        row: SessionCaptureTurnRow;
        reason: SavedTurnDropReason;
        promotedEvidenceId?: string;
        provenanceVerified?: boolean;
      }
    >();

    for (const sessionId of [...grouped.keys()].sort()) {
      const sessionRows = (grouped.get(sessionId) ?? []).slice();
      const savedRows = sessionRows
        .filter((row) => row.saved === 1)
        .sort((a, b) => {
          if (a.turn_index !== b.turn_index) return b.turn_index - a.turn_index;
          if (a.captured_at !== b.captured_at) return b.captured_at - a.captured_at;
          return a.idempotency_key < b.idempotency_key ? 1 : -1;
        });
      const overCapKeys = new Set<string>();
      if (policy.maxTurnsPerSession !== undefined) {
        savedRows.forEach((row, index) => {
          if (index >= policy.maxTurnsPerSession!) {
            overCapKeys.add(row.idempotency_key);
          }
        });
      }
      const expiredKeys = new Set<string>();
      for (const row of savedRows) {
        const expiry = firstDefined(
          policy.ttlMs !== undefined ? row.captured_at + policy.ttlMs : undefined,
          row.ttl_expires_at !== null ? row.ttl_expires_at : undefined,
        );
        if (expiry !== undefined && now >= expiry) {
          expiredKeys.add(row.idempotency_key);
        }
      }
      for (const row of savedRows) {
        if (expiredKeys.has(row.idempotency_key)) {
          const turn = rowToCapturedTurn(row);
          const check = verifyCapturedTurnProvenance(this.engine, turn);
          dropDecision.set(row.idempotency_key, {
            row,
            reason: "ttl_expired",
            ...(row.promoted_evidence_id !== null
              ? { promotedEvidenceId: row.promoted_evidence_id }
              : {}),
            ...(row.promoted_evidence_id !== null
              ? { provenanceVerified: check.verified }
              : {}),
          });
          continue;
        }
        if (overCapKeys.has(row.idempotency_key)) {
          const turn = rowToCapturedTurn(row);
          const check = verifyCapturedTurnProvenance(this.engine, turn);
          dropDecision.set(row.idempotency_key, {
            row,
            reason: "max_turns",
            ...(row.promoted_evidence_id !== null
              ? { promotedEvidenceId: row.promoted_evidence_id }
              : {}),
            ...(row.promoted_evidence_id !== null
              ? { provenanceVerified: check.verified }
              : {}),
          });
          continue;
        }
        if (policy.dropSavedTurns === true) {
          if (row.promoted_evidence_id === null) {
            skippedUnpromoted += 1;
            continue;
          }
          const turn = rowToCapturedTurn(row);
          const check = verifyCapturedTurnProvenance(this.engine, turn);
          if (!check.verified) {
            skippedUnverified += 1;
            continue;
          }
          dropDecision.set(row.idempotency_key, {
            row,
            reason: "promoted_to_l1",
            promotedEvidenceId: row.promoted_evidence_id,
            provenanceVerified: true,
          });
        }
      }
    }

    if (dropDecision.size > 0) {
      this.engine.writeGateway.transaction(() => {
        for (const key of [...dropDecision.keys()].sort()) {
          const decision = dropDecision.get(key);
          if (!decision) continue;
          const { row } = decision;
          this.engine.writeGateway.run(
            `UPDATE session_capture_turns
             SET content = NULL,
                 tool_calls_json = NULL,
                 saved = 0,
                 dropped_at = ?,
                 drop_reason = ?,
                 provenance_verified = ?
             WHERE idempotency_key = ? AND scope_id = ?`,
            [
              now,
              decision.reason,
              row.promoted_evidence_id !== null
                ? decision.provenanceVerified === true
                  ? 1
                  : 0
                : null,
              row.idempotency_key,
              row.scope_id,
            ],
          );
          dropped.push({
            idempotencyKey: row.idempotency_key,
            sessionId: row.session_id,
            turnIndex: row.turn_index,
            reason: decision.reason,
            ...(decision.promotedEvidenceId !== undefined
              ? { promotedEvidenceId: decision.promotedEvidenceId }
              : {}),
            ...(decision.provenanceVerified !== undefined
              ? { provenanceVerified: decision.provenanceVerified }
              : {}),
          });
        }
      });
    }

    dropped.sort((a, b) => {
      if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
      if (a.turnIndex !== b.turnIndex) return a.turnIndex - b.turnIndex;
      return a.idempotencyKey < b.idempotencyKey ? -1 : 1;
    });
    const keptRows = this.engine.writeGateway.all<SessionCaptureTurnRow>(
      options.sessionId !== undefined
        ? `SELECT * FROM session_capture_turns
           WHERE scope_id = ? AND session_id = ? AND saved = 1`
        : `SELECT * FROM session_capture_turns
           WHERE scope_id = ? AND saved = 1`,
      options.sessionId !== undefined
        ? [scopeId, options.sessionId]
        : [scopeId],
    );
    const keptCount = sessionFilter !== undefined
      ? keptRows.filter((row) => sessionFilter.has(row.session_id)).length
      : keptRows.length;
    return {
      scopeId,
      appliedAt: now,
      policy: exportedRetentionPolicy(policy),
      droppedCount: dropped.length,
      dropped,
      keptCount,
      skippedUnpromoted,
      skippedUnverified,
    };
  }

  /** Drop saved payloads whose promoted L1 provenance verifies. */
  dropSavedTurns(
    scopeId: string,
    options: {
      sessionId?: string;
      retention?: SessionCaptureRetentionPolicy;
      now?: number;
    } = {},
  ): RetentionApplyResult {
    let merged: SessionCaptureRetentionPolicy;
    try {
      const parsed = normalizeSessionCaptureRetentionPolicy(options.retention);
      merged = {
        ...exportedRetentionPolicy(parsed),
        dropSavedTurns: true,
      };
    } catch (error) {
      throw new CortexError(
        "invalid_request",
        error instanceof Error ? error.message : String(error),
      );
    }
    return this.applyRetention(scopeId, merged, {
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  }

  // ---- L1 promotion + provenance -----------------------------------------

  private resolvePromotionTurn(
    input: PromotionInput,
  ):
    | { ok: true; row: SessionCaptureTurnRow; turn: CapturedSessionTurn }
    | { ok: false; rejection: SessionCaptureRejection } {
    let scopeId: string;
    try {
      scopeId = normalizeScopeId(input.scopeId);
    } catch (error) {
      return {
        ok: false,
        rejection: rejected(
          "invalid_request",
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
    if (!this.engine.getScope(scopeId)) {
      return {
        ok: false,
        rejection: rejected(
          "scope_not_found",
          `scope ${scopeId} does not exist`,
          { scopeId },
        ),
      };
    }
    let row: SessionCaptureTurnRow | undefined;
    if (input.idempotencyKey !== undefined) {
      if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length === 0) {
        return {
          ok: false,
          rejection: rejected(
            "invalid_request",
            "idempotencyKey must be a non-empty string",
          ),
        };
      }
      row = this.turnRowByKey(scopeId, input.idempotencyKey);
    } else if (
      typeof input.sessionId === "string" &&
      input.sessionId.trim().length > 0 &&
      typeof input.turnIndex === "number" &&
      Number.isSafeInteger(input.turnIndex) &&
      input.turnIndex >= 0
    ) {
      row =
        input.contentHash !== undefined
          ? this.engine.writeGateway.get<SessionCaptureTurnRow>(
              `SELECT * FROM session_capture_turns
               WHERE scope_id = ? AND session_id = ? AND turn_index = ? AND content_hash = ?
               ORDER BY captured_at DESC, idempotency_key DESC LIMIT 1`,
              [
                scopeId,
                input.sessionId,
                input.turnIndex,
                input.contentHash,
              ],
            )
          : this.engine.writeGateway.get<SessionCaptureTurnRow>(
              `SELECT * FROM session_capture_turns
               WHERE scope_id = ? AND session_id = ? AND turn_index = ?
               ORDER BY captured_at DESC, idempotency_key DESC LIMIT 1`,
              [scopeId, input.sessionId, input.turnIndex],
            );
    }
    if (!row) {
      return {
        ok: false,
        rejection: rejected(
          "turn_not_found",
          "captured turn was not found for the supplied selector",
          {
            scopeId,
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            ...(input.turnIndex !== undefined ? { turnIndex: input.turnIndex } : {}),
            ...(input.idempotencyKey !== undefined
              ? { idempotencyKey: input.idempotencyKey }
              : {}),
          },
        ),
      };
    }
    return { ok: true, row, turn: rowToCapturedTurn(row) };
  }

  async promoteTurnToL1Evidence(
    input: PromotionInput,
  ): Promise<SessionCaptureOutcome<SessionCapturePromotionResult>> {
    const resolved = this.resolvePromotionTurn(input);
    if (!resolved.ok) return resolved.rejection;
    const { row, turn } = resolved;
    const scopeId = row.scope_id;

    if (row.promoted_evidence_id !== null) {
      const check = verifyCapturedTurnProvenance(this.engine, turn);
      const evidence = this.engine.getEvidence(row.promoted_evidence_id);
      if (check.verified && evidence && isEvidenceStatusAlive(evidence.status)) {
        return {
          status: "ok",
          result: {
            evidence,
            turn,
            duplicate: true,
            provenanceVerified: true,
            instruction: CAPTURE_TURN_INSTRUCTION,
          },
        };
      }
      return rejected(
        "provenance_unverifiable",
        "existing promotion link does not verify against immutable L1 evidence",
        {
          scopeId,
          idempotencyKey: turn.idempotencyKey,
          promotedEvidenceId: row.promoted_evidence_id,
          reasons: check.reasons,
        },
      );
    }
    if (row.saved !== 1 || row.content === null) {
      return rejected(
        "turn_content_dropped",
        "captured turn payload was dropped before L1 promotion",
        { scopeId, idempotencyKey: turn.idempotencyKey },
      );
    }
    const signer = input.signer ?? this.signer;
    if (!signer) {
      return rejected(
        "signer_required",
        "L1 promotion requires a registered signer",
        { scopeId, idempotencyKey: turn.idempotencyKey },
      );
    }
    const now = input.now ?? this.nowFn();
    const content = promotionEvidenceContent(turn);
    const evidenceId = promotionEvidenceId(scopeId, turn.idempotencyKey);
    const sourceUri =
      input.sourceUri ??
      promotionSourceUri(scopeId, turn.sessionId, turn.turnIndex);
    const metadata = buildPromotionMetadata(turn);
    const expectedContentHash = sessionCaptureContentHash(content);
    const existingEvidence = this.engine.getEvidence(evidenceId);
    let evidence: EvidenceRecord;
    let duplicate = false;
    const markPromoted = (record: EvidenceRecord): void => {
      this.engine.writeGateway.run(
        `UPDATE session_capture_turns
         SET promoted_evidence_id = ?,
             promoted_evidence_content_hash = ?,
             promoted_at = ?,
             provenance_verified = 1
         WHERE idempotency_key = ? AND scope_id = ?`,
        [
          record.id,
          record.contentHash,
          now,
          turn.idempotencyKey,
          scopeId,
        ],
      );
    };
    let publishedByThisCall = false;
    const hooks: EvidencePublishHooks = {
      ...(input.learning ? { learning: input.learning } : {}),
      ...(input.beforePublish ? { beforePublish: input.beforePublish } : {}),
      onPublished: (record: EvidenceRecord) => {
        publishedByThisCall = true;
        markPromoted(record);
        input.onPublished?.(record);
      },
    };
    if (existingEvidence) {
      const existingCapture = isJsonObject(existingEvidence.metadata)
        ? existingEvidence.metadata.capture
        : undefined;
      const matches =
        existingEvidence.scopeId === scopeId &&
        existingEvidence.contentHash === expectedContentHash &&
        isJsonObject(existingCapture) &&
        existingCapture.schema === SESSION_CAPTURE_SCHEMA &&
        existingCapture.layer === "L1" &&
        existingCapture.idempotencyKey === turn.idempotencyKey &&
        existingCapture.contentHash === turn.contentHash;
      if (!matches) {
        return rejected(
          "provenance_unverifiable",
          "deterministic L1 evidence id already exists with a different payload",
          { scopeId, idempotencyKey: turn.idempotencyKey, evidenceId },
        );
      }
      evidence = existingEvidence;
      duplicate = true;
      try {
        this.engine.writeGateway.transaction(() => {
          input.beforePublish?.();
          markPromoted(existingEvidence);
          input.onPublished?.(existingEvidence);
        });
      } catch (error) {
        return rejected(
          "evidence_promotion_failed",
          error instanceof Error ? error.message : String(error),
          {
            scopeId,
            idempotencyKey: turn.idempotencyKey,
            ...(error instanceof CortexError ? { causeCode: error.code } : {}),
          },
        );
      }
    } else {
      try {
        evidence = await this.engine.recordEvidence(
          {
            scopeId,
            content,
            evidenceId,
            sourceUri,
            sourceClass: SESSION_CAPTURE_L1_SOURCE_CLASS,
            assertedBy: signer.principalId,
            integrity: "untrusted_external",
            cryptoShred: input.cryptoShred ?? true,
            metadata,
          },
          signer,
          hooks,
        );
        if (!publishedByThisCall) duplicate = true;
      } catch (error) {
        return rejected(
          "evidence_promotion_failed",
          error instanceof Error ? error.message : String(error),
          {
            scopeId,
            idempotencyKey: turn.idempotencyKey,
            ...(error instanceof CortexError ? { causeCode: error.code } : {}),
          },
        );
      }
    }
    const updatedTurn = this.getTurnByKey(scopeId, turn.idempotencyKey);
    if (!updatedTurn) {
      return rejected(
        "evidence_promotion_failed",
        "promoted turn could not be reloaded",
        { scopeId, idempotencyKey: turn.idempotencyKey },
      );
    }
    const check = verifyCapturedTurnProvenance(this.engine, updatedTurn);
    if (!check.verified) {
      return rejected(
        "provenance_unverifiable",
        "promoted evidence provenance link did not verify",
        {
          scopeId,
          idempotencyKey: turn.idempotencyKey,
          evidenceId: evidence.id,
          reasons: check.reasons,
        },
      );
    }
    return {
      status: "ok",
      result: {
        evidence,
        turn: updatedTurn,
        duplicate,
        provenanceVerified: true,
        instruction: CAPTURE_TURN_INSTRUCTION,
      },
    };
  }

  async promoteTurnToL1EvidenceOrThrow(
    input: PromotionInput,
  ): Promise<SessionCapturePromotionResult> {
    const outcome = await this.promoteTurnToL1Evidence(input);
    if (outcome.status === "rejected") {
      throw new CortexError(outcome.code, outcome.message, outcome.details);
    }
    return outcome.result;
  }

  public verifyProvenance(
    turnOrSelector:
      | CapturedSessionTurn
      | {
          scopeId: string;
          idempotencyKey?: string;
          sessionId?: string;
          turnIndex?: number;
          contentHash?: string;
        },
  ): SessionCaptureProvenanceCheck {
    let turn: CapturedSessionTurn | undefined;
    if ("idempotencyKey" in turnOrSelector && "scopeId" in turnOrSelector && "segmentId" in turnOrSelector) {
      turn = turnOrSelector as CapturedSessionTurn;
    } else {
      turn = this.getTurn(turnOrSelector as {
        scopeId: string;
        idempotencyKey?: string;
        sessionId?: string;
        turnIndex?: number;
        contentHash?: string;
      });
    }
    if (!turn) {
      return {
        verified: false,
        exists: false,
        scopeMatches: false,
        contentHashMatches: false,
        metadataBound: false,
        signatureValid: false,
        reasons: ["turn_not_found"],
      };
    }
    return verifyCapturedTurnProvenance(this.engine, turn);
  }

  snapshot(scopeId?: string): SessionCaptureSnapshot {
    const consentRows = scopeId
      ? this.engine.writeGateway.all<SessionCaptureConsentRow>(
          "SELECT * FROM session_capture_consent WHERE scope_id = ? ORDER BY scope_id ASC",
          [scopeId],
        )
      : this.engine.writeGateway.all<SessionCaptureConsentRow>(
          "SELECT * FROM session_capture_consent ORDER BY scope_id ASC",
        );
    const scopeIds = new Set<string>();
    for (const row of consentRows) scopeIds.add(row.scope_id);
    if (scopeId !== undefined) scopeIds.add(scopeId);
    const turnRows = scopeId
      ? this.engine.writeGateway.all<SessionCaptureTurnRow>(
          "SELECT * FROM session_capture_turns WHERE scope_id = ? ORDER BY session_id ASC, turn_index ASC, captured_at ASC, idempotency_key ASC",
          [scopeId],
        )
      : this.engine.writeGateway.all<SessionCaptureTurnRow>(
          "SELECT * FROM session_capture_turns ORDER BY scope_id ASC, session_id ASC, turn_index ASC, captured_at ASC, idempotency_key ASC",
        );
    for (const row of turnRows) scopeIds.add(row.scope_id);
    const sortedScopeIds = [...scopeIds].sort();
    return {
      schema: SESSION_CAPTURE_SCHEMA,
      scopes: sortedScopeIds.map((entryScopeId) => {
        const consent = this.getScopeConsent(entryScopeId);
        return {
          scopeId: entryScopeId,
          ...(consent !== undefined ? { consent } : {}),
          turns: turnRows
            .filter((row) => row.scope_id === entryScopeId)
            .map(rowToCapturedTurn),
          segments: this.listSegments(entryScopeId),
        };
      }),
    };
  }
}

export function createSessionCaptureManager(
  engine: CortexEngine,
  options: SessionCaptureManagerOptions = {},
): SessionCaptureManager {
  return new SessionCaptureManager(engine, options);
}
