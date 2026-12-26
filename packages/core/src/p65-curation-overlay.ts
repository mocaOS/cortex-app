/**
 * Wave 65 — presentation feedback and reversible curation overlays.
 *
 * Two cleanly separated, non-authoritative layers over signed Cortex records:
 *
 *  1. Presentation feedback (`used`, `known`, `irrelevant`, `outdated`) is
 *     recorded idempotently by `(scopeId, targetId, principalId, eventKey)`.
 *     It yields a bounded presentation ranking multiplier in `[0.65, 1.25]`
 *     and never mutates signed `belief.standing`, evidence bytes or policy
 *     authority (OB-06 / OB-07 stay intact). An `outdated` signal emits a
 *     review-only flag; it never fabricates a withdrawal.
 *
 *  2. {@link CurationOverlayLedger} appends reversible `soft_edit`,
 *     `soft_invalidate` and `restore` records anchored by
 *     `(scopeId, targetType, contentHash, claimKey)`. Overlays survive
 *     reindexing/reprocessing by matching anchors even when target ids change.
 *     A restore is exact and carries its full causal link history. Permanent
 *     `forget` / value-keyed tombstones / crypto-shredding (OB-09 / OB-10)
 *     dominate curation: a tombstoned record can never be restored by an
 *     overlay.
 *
 * Everything is deterministic and serializable. The module never reads or
 * writes SQLite directly, never consults environment variables and never calls
 * a model.
 */

import {
  canonicalize,
  normalizeClaimValueKey,
  normalizeValueKey,
  sha256Hex,
} from "./crypto.ts";
import type { WriteGateway } from "./gateway.ts";
import type { BeliefRecord, EvidenceRecord } from "./types.ts";

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

export type CurationTargetType = "belief" | "evidence";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`p65-curation-overlay: ${label} must be a non-empty string`);
  }
  return value;
}

function requireTimestamp(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(value)
  ) {
    throw new TypeError(
      `p65-curation-overlay: ${label} must be a safe integer UTC-millisecond timestamp`,
    );
  }
  return value;
}

function normalizeContentHash(value: unknown, label = "contentHash"): string {
  const raw = requireNonEmptyString(value, label).trim();
  return /^[0-9a-fA-F]{64}$/u.test(raw) ? raw.toLowerCase() : raw;
}

function normalizeClaimKey(value: unknown, label = "claimKey"): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`p65-curation-overlay: ${label} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTargetType(value: unknown, label = "targetType"): CurationTargetType {
  if (value !== "belief" && value !== "evidence") {
    throw new TypeError(`p65-curation-overlay: ${label} must be "belief" or "evidence"`);
  }
  return value;
}

function cloneRecord<T extends Record<string, unknown>>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// 1. Presentation feedback
// ---------------------------------------------------------------------------

export const PRESENTATION_FEEDBACK_SCHEMA = "cortex/presentation-feedback@1" as const;

export const PRESENTATION_FEEDBACK_KINDS = [
  "used",
  "known",
  "irrelevant",
  "outdated",
] as const;

export type PresentationFeedbackKind = (typeof PRESENTATION_FEEDBACK_KINDS)[number];

export const FEEDBACK_MULTIPLIER_MIN = 0.65;
export const FEEDBACK_MULTIPLIER_MAX = 1.25;

export const PRESENTATION_FEEDBACK_MULTIPLIER_BOUNDS = Object.freeze({
  min: FEEDBACK_MULTIPLIER_MIN,
  max: FEEDBACK_MULTIPLIER_MAX,
});

/** Additive presentation weights; the final multiplier is always clamped. */
export const DEFAULT_PRESENTATION_FEEDBACK_WEIGHTS: Readonly<
  Record<PresentationFeedbackKind, number>
> = Object.freeze({
  used: 0.12,
  known: 0.05,
  irrelevant: -0.2,
  outdated: -0.12,
});

export function isPresentationFeedbackKind(
  value: unknown,
): value is PresentationFeedbackKind {
  return (
    typeof value === "string" &&
    (PRESENTATION_FEEDBACK_KINDS as readonly string[]).includes(value)
  );
}

export interface PresentationFeedbackEvent {
  scopeId: string;
  targetId: string;
  principalId: string;
  eventKey: string;
  kind: PresentationFeedbackKind;
  recordedAt: number;
  targetType?: CurationTargetType;
  note?: string;
}

export interface PresentationFeedbackKeyInput {
  scopeId: string;
  targetId: string;
  principalId: string;
  eventKey: string;
}

/** Stable idempotency key over the required four-tuple. */
export function presentationFeedbackKey(key: PresentationFeedbackKeyInput): string {
  return JSON.stringify([key.scopeId, key.targetId, key.principalId, key.eventKey]);
}

/** Canonical payload fingerprint used to detect conflicts on a reused key. */
export function presentationFeedbackFingerprint(event: PresentationFeedbackEvent): string {
  return canonicalize({
    scopeId: event.scopeId,
    targetId: event.targetId,
    principalId: event.principalId,
    eventKey: event.eventKey,
    kind: event.kind,
    recordedAt: event.recordedAt,
    targetType: event.targetType ?? null,
    note: event.note ?? null,
  });
}

/**
 * Non-destructive review flag emitted by `outdated`. It prompts a human or
 * workflow to verify the record; it never changes standing or hides record
 * content by itself.
 */
export interface PresentationOutdatedReviewFlag {
  reviewId: string;
  scopeId: string;
  targetId: string;
  principalId: string;
  sourceEventKey: string;
  sourceFeedbackKey: string;
  kind: "outdated";
  reason: "outdated_report";
  status: "open";
  reviewOnly: true;
  opensReview: true;
  verification: "human_or_workflow_required";
  withdrawalFabricated: false;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
  createdAt: number;
}

export interface PresentationFeedbackEntry {
  key: string;
  fingerprint: string;
  event: PresentationFeedbackEvent;
  review?: PresentationOutdatedReviewFlag;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export interface PresentationFeedbackState {
  readonly entries: readonly PresentationFeedbackEntry[];
  readonly reviews: readonly PresentationOutdatedReviewFlag[];
}

export function emptyPresentationFeedbackState(): PresentationFeedbackState {
  return { entries: [], reviews: [] };
}

export type PresentationFeedbackRejectionReason =
  | "invalid_event"
  | "unknown_feedback_kind"
  | "payload_conflict";

export interface PresentationFeedbackAcceptedOutcome {
  status: "accepted";
  duplicate: false;
  key: string;
  event: PresentationFeedbackEvent;
  review?: PresentationOutdatedReviewFlag;
  state: PresentationFeedbackState;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export interface PresentationFeedbackDuplicateOutcome {
  status: "duplicate";
  duplicate: true;
  key: string;
  event: PresentationFeedbackEvent;
  review?: PresentationOutdatedReviewFlag;
  /** Unchanged input state (same reference). */
  state: PresentationFeedbackState;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export interface PresentationFeedbackRejectedOutcome {
  status: "rejected";
  duplicate: false;
  reason: PresentationFeedbackRejectionReason;
  key: string;
  event: PresentationFeedbackEvent;
  /** Unchanged input state (same reference). */
  state: PresentationFeedbackState;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export type PresentationFeedbackOutcome =
  | PresentationFeedbackAcceptedOutcome
  | PresentationFeedbackDuplicateOutcome
  | PresentationFeedbackRejectedOutcome;

function buildOutdatedReview(
  event: PresentationFeedbackEvent,
  key: string,
): PresentationOutdatedReviewFlag {
  const reviewId = `rv_${sha256Hex(key).slice(0, 24)}`;
  return {
    reviewId,
    scopeId: event.scopeId,
    targetId: event.targetId,
    principalId: event.principalId,
    sourceEventKey: event.eventKey,
    sourceFeedbackKey: key,
    kind: "outdated",
    reason: "outdated_report",
    status: "open",
    reviewOnly: true,
    opensReview: true,
    verification: "human_or_workflow_required",
    withdrawalFabricated: false,
    standingChanged: false,
    evidenceMutated: false,
    policyMutated: false,
    createdAt: event.recordedAt,
  };
}

function cloneFeedbackEvent(event: PresentationFeedbackEvent): PresentationFeedbackEvent {
  return {
    scopeId: event.scopeId,
    targetId: event.targetId,
    principalId: event.principalId,
    eventKey: event.eventKey,
    kind: event.kind,
    recordedAt: event.recordedAt,
    ...(event.targetType !== undefined ? { targetType: event.targetType } : {}),
    ...(event.note !== undefined ? { note: event.note } : {}),
  };
}

function cloneReviewFlag(
  review: PresentationOutdatedReviewFlag,
): PresentationOutdatedReviewFlag {
  return { ...review };
}

function cloneFeedbackEntry(entry: PresentationFeedbackEntry): PresentationFeedbackEntry {
  return {
    key: entry.key,
    fingerprint: entry.fingerprint,
    event: cloneFeedbackEvent(entry.event),
    ...(entry.review ? { review: cloneReviewFlag(entry.review) } : {}),
    standingChanged: false,
    evidenceMutated: false,
    policyMutated: false,
  };
}

/**
 * Record one scoped presentation feedback signal into an immutable ledger.
 *
 * - The idempotency key is exactly `(scopeId, targetId, principalId, eventKey)`.
 * - Identical replay returns `duplicate` with the original stored event/review.
 * - Reusing a key with a different payload is rejected as `payload_conflict`.
 * - `outdated` emits one review-only flag and never fabricates a withdrawal.
 * - The input state and event are never mutated.
 */
export function recordPresentationFeedback(
  state: PresentationFeedbackState,
  event: PresentationFeedbackEvent,
): PresentationFeedbackOutcome {
  const raw = isRecord(event) ? event : ({ kind: undefined } as unknown as PresentationFeedbackEvent);
  const base = {
    standingChanged: false as const,
    evidenceMutated: false as const,
    policyMutated: false as const,
  };

  const safeKeyParts = {
    scopeId: typeof raw.scopeId === "string" ? raw.scopeId : String(raw.scopeId ?? ""),
    targetId: typeof raw.targetId === "string" ? raw.targetId : String(raw.targetId ?? ""),
    principalId:
      typeof raw.principalId === "string" ? raw.principalId : String(raw.principalId ?? ""),
    eventKey: typeof raw.eventKey === "string" ? raw.eventKey : String(raw.eventKey ?? ""),
  };
  const key = presentationFeedbackKey(safeKeyParts);

  if (!isPresentationFeedbackKind(raw.kind)) {
    return {
      status: "rejected",
      duplicate: false,
      reason: "unknown_feedback_kind",
      key,
      event: raw,
      state,
      ...base,
    };
  }

  if (
    typeof raw.scopeId !== "string" ||
    raw.scopeId.trim().length === 0 ||
    typeof raw.targetId !== "string" ||
    raw.targetId.trim().length === 0 ||
    typeof raw.principalId !== "string" ||
    raw.principalId.trim().length === 0 ||
    typeof raw.eventKey !== "string" ||
    raw.eventKey.trim().length === 0 ||
    typeof raw.recordedAt !== "number" ||
    !Number.isSafeInteger(raw.recordedAt) ||
    (raw.targetType !== undefined &&
      raw.targetType !== "belief" &&
      raw.targetType !== "evidence") ||
    (raw.note !== undefined && typeof raw.note !== "string")
  ) {
    return {
      status: "rejected",
      duplicate: false,
      reason: "invalid_event",
      key,
      event: raw,
      state,
      ...base,
    };
  }

  const normalizedEvent: PresentationFeedbackEvent = {
    scopeId: raw.scopeId,
    targetId: raw.targetId,
    principalId: raw.principalId,
    eventKey: raw.eventKey,
    kind: raw.kind,
    recordedAt: raw.recordedAt,
    ...(raw.targetType !== undefined ? { targetType: raw.targetType } : {}),
    ...(raw.note !== undefined ? { note: raw.note } : {}),
  };
  const fingerprint = presentationFeedbackFingerprint(normalizedEvent);
  const existing = state.entries.find((entry) => entry.key === key);

  if (existing) {
    if (existing.fingerprint === fingerprint) {
      return {
        status: "duplicate",
        duplicate: true,
        key,
        event: cloneFeedbackEvent(existing.event),
        ...(existing.review ? { review: cloneReviewFlag(existing.review) } : {}),
        state,
        ...base,
      };
    }
    return {
      status: "rejected",
      duplicate: false,
      reason: "payload_conflict",
      key,
      event: normalizedEvent,
      state,
      ...base,
    };
  }

  const review =
    normalizedEvent.kind === "outdated"
      ? buildOutdatedReview(normalizedEvent, key)
      : undefined;
  const entry: PresentationFeedbackEntry = {
    key,
    fingerprint,
    event: normalizedEvent,
    ...(review ? { review } : {}),
    ...base,
  };
  const nextState: PresentationFeedbackState = {
    entries: [...state.entries, entry],
    reviews: review ? [...state.reviews, review] : state.reviews,
  };

  return {
    status: "accepted",
    duplicate: false,
    key,
    event: cloneFeedbackEvent(normalizedEvent),
    ...(review ? { review: cloneReviewFlag(review) } : {}),
    state: nextState,
    ...base,
  };
}

export interface PresentationFeedbackRankingQuery {
  scopeId: string;
  targetId: string;
  /** Optional principal filter; omitted aggregates every principal in scope. */
  principalId?: string;
}

export interface PresentationFeedbackMultiplierOptions {
  weights?: Partial<Record<PresentationFeedbackKind, number>>;
}

export interface PresentationFeedbackRankingExplanation {
  scopeId: string;
  targetId: string;
  principalId?: string;
  multiplier: number;
  rawScore: number;
  clamped: boolean;
  min: typeof FEEDBACK_MULTIPLIER_MIN;
  max: typeof FEEDBACK_MULTIPLIER_MAX;
  counts: Record<PresentationFeedbackKind, number>;
  weights: Record<PresentationFeedbackKind, number>;
  totalSignals: number;
  openOutdatedReviews: number;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

function resolveRankingArgs(
  queryOrScope: PresentationFeedbackRankingQuery | string,
  targetIdOrOptions?: string | PresentationFeedbackMultiplierOptions,
  maybeOptions?: PresentationFeedbackMultiplierOptions,
): {
  query: PresentationFeedbackRankingQuery;
  options: PresentationFeedbackMultiplierOptions;
} {
  if (typeof queryOrScope === "string") {
    const targetId = typeof targetIdOrOptions === "string" ? targetIdOrOptions : "";
    const options =
      typeof targetIdOrOptions === "object" && targetIdOrOptions !== null
        ? targetIdOrOptions
        : (maybeOptions ?? {});
    return {
      query: {
        scopeId: requireNonEmptyString(queryOrScope, "scopeId"),
        targetId: requireNonEmptyString(targetId, "targetId"),
      },
      options,
    };
  }
  if (!isRecord(queryOrScope)) {
    throw new TypeError("p65-curation-overlay: ranking query must be an object");
  }
  const scopeId = requireNonEmptyString(queryOrScope.scopeId, "scopeId");
  const targetId = requireNonEmptyString(queryOrScope.targetId, "targetId");
  const principalId =
    queryOrScope.principalId === undefined
      ? undefined
      : requireNonEmptyString(queryOrScope.principalId, "principalId");
  const options =
    typeof targetIdOrOptions === "object" && targetIdOrOptions !== null
      ? targetIdOrOptions
      : (maybeOptions ?? {});
  return {
    query: {
      scopeId,
      targetId,
      ...(principalId !== undefined ? { principalId } : {}),
    },
    options,
  };
}

function resolveWeights(
  overrides: Partial<Record<PresentationFeedbackKind, number>> | undefined,
): Record<PresentationFeedbackKind, number> {
  const out: Record<PresentationFeedbackKind, number> = {
    ...DEFAULT_PRESENTATION_FEEDBACK_WEIGHTS,
  };
  if (!overrides) return out;
  for (const kind of PRESENTATION_FEEDBACK_KINDS) {
    const value = overrides[kind];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError(`p65-curation-overlay: weight for ${kind} must be finite`);
    }
    out[kind] = value;
  }
  return out;
}

function entriesOf(
  feedback: PresentationFeedbackState | readonly PresentationFeedbackEntry[] | null | undefined,
): readonly PresentationFeedbackEntry[] {
  if (feedback === null || feedback === undefined) return [];
  if (Array.isArray(feedback)) return feedback as readonly PresentationFeedbackEntry[];
  return (feedback as PresentationFeedbackState).entries;
}

/**
 * Explain the bounded multiplier for one target. Positive `used` / `known`
 * signals raise presentation rank, `irrelevant` / `outdated` lower it, and the
 * result is clamped to `[0.65, 1.25]`. No signed record is read or changed.
 */
export function explainFeedbackRanking(
  feedback: PresentationFeedbackState | readonly PresentationFeedbackEntry[] | null | undefined,
  queryOrScope: PresentationFeedbackRankingQuery | string,
  targetIdOrOptions?: string | PresentationFeedbackMultiplierOptions,
  maybeOptions?: PresentationFeedbackMultiplierOptions,
): PresentationFeedbackRankingExplanation {
  const { query, options } = resolveRankingArgs(
    queryOrScope,
    targetIdOrOptions,
    maybeOptions,
  );
  const weights = resolveWeights(options.weights);
  const counts: Record<PresentationFeedbackKind, number> = {
    used: 0,
    known: 0,
    irrelevant: 0,
    outdated: 0,
  };
  let totalSignals = 0;
  for (const entry of entriesOf(feedback)) {
    const event = entry.event;
    if (event.scopeId !== query.scopeId || event.targetId !== query.targetId) continue;
    if (query.principalId !== undefined && event.principalId !== query.principalId) {
      continue;
    }
    counts[event.kind] += 1;
    totalSignals += 1;
  }
  let rawScore = 0;
  for (const kind of PRESENTATION_FEEDBACK_KINDS) {
    rawScore += counts[kind] * weights[kind];
  }
  rawScore = Math.round(rawScore * 1_000_000) / 1_000_000;
  const clampedValue = Math.min(
    FEEDBACK_MULTIPLIER_MAX,
    Math.max(FEEDBACK_MULTIPLIER_MIN, 1 + rawScore),
  );
  const multiplier = Math.round(clampedValue * 1_000_000) / 1_000_000;
  const clamped = 1 + rawScore > FEEDBACK_MULTIPLIER_MAX || 1 + rawScore < FEEDBACK_MULTIPLIER_MIN;
  let openOutdatedReviews = 0;
  if (Array.isArray(feedback)) {
    for (const entry of feedback as readonly PresentationFeedbackEntry[]) {
      const review = entry.review;
      if (
        review !== undefined &&
        review.scopeId === query.scopeId &&
        review.targetId === query.targetId &&
        (query.principalId === undefined ||
          review.principalId === query.principalId)
      ) {
        openOutdatedReviews += 1;
      }
    }
  } else {
    const state = (feedback ?? emptyPresentationFeedbackState()) as PresentationFeedbackState;
    for (const review of state.reviews) {
      if (
        review.scopeId === query.scopeId &&
        review.targetId === query.targetId &&
        (query.principalId === undefined ||
          review.principalId === query.principalId)
      ) {
        openOutdatedReviews += 1;
      }
    }
  }

  return {
    scopeId: query.scopeId,
    targetId: query.targetId,
    ...(query.principalId !== undefined ? { principalId: query.principalId } : {}),
    multiplier,
    rawScore,
    clamped,
    min: FEEDBACK_MULTIPLIER_MIN,
    max: FEEDBACK_MULTIPLIER_MAX,
    counts,
    weights,
    totalSignals,
    openOutdatedReviews,
    standingChanged: false,
    evidenceMutated: false,
    policyMutated: false,
  };
}

/**
 * Compute the bounded presentation multiplier for one `(scopeId, targetId)`.
 *
 * Accepted call shapes:
 *   `computeFeedbackRankingMultiplier(state, { scopeId, targetId }, options?)`
 *   `computeFeedbackRankingMultiplier(state, scopeId, targetId, options?)`
 */
export function computeFeedbackRankingMultiplier(
  feedback: PresentationFeedbackState | readonly PresentationFeedbackEntry[] | null | undefined,
  queryOrScope: PresentationFeedbackRankingQuery | string,
  targetIdOrOptions?: string | PresentationFeedbackMultiplierOptions,
  maybeOptions?: PresentationFeedbackMultiplierOptions,
): number {
  return explainFeedbackRanking(
    feedback,
    queryOrScope,
    targetIdOrOptions,
    maybeOptions,
  ).multiplier;
}

/** Open non-destructive review flags, optionally narrowed by scope/target. */
export function listOutdatedReviewFlags(
  state: PresentationFeedbackState,
  filter: { scopeId?: string; targetId?: string; principalId?: string } = {},
): PresentationOutdatedReviewFlag[] {
  return state.reviews
    .filter(
      (review) =>
        (filter.scopeId === undefined || review.scopeId === filter.scopeId) &&
        (filter.targetId === undefined || review.targetId === filter.targetId) &&
        (filter.principalId === undefined || review.principalId === filter.principalId),
    )
    .map(cloneReviewFlag);
}

export interface PresentationFeedbackSnapshot {
  schema: typeof PRESENTATION_FEEDBACK_SCHEMA;
  entries: PresentationFeedbackEntry[];
  reviews: PresentationOutdatedReviewFlag[];
  digest: string;
}

/** Deterministic serializable snapshot for portable archives. */
export function snapshotPresentationFeedback(
  state: PresentationFeedbackState,
): PresentationFeedbackSnapshot {
  const entries = state.entries.map(cloneFeedbackEntry);
  const reviews = state.reviews.map(cloneReviewFlag);
  const payload = {
    schema: PRESENTATION_FEEDBACK_SCHEMA,
    entries,
    reviews,
  };
  return {
    ...payload,
    digest: sha256Hex(canonicalize(payload)),
  };
}

/** Replay a snapshot; validates schema and content digest fail-closed. */
export function replayPresentationFeedback(
  snapshot: PresentationFeedbackSnapshot,
): PresentationFeedbackState {
  if (!isRecord(snapshot)) {
    throw new TypeError("p65-curation-overlay: feedback snapshot must be an object");
  }
  const raw = snapshot as unknown as Record<string, unknown>;
  if (raw.schema !== PRESENTATION_FEEDBACK_SCHEMA) {
    throw new Error(
      `p65-curation-overlay: unsupported feedback snapshot schema ${JSON.stringify(raw.schema)}`,
    );
  }
  if (!Array.isArray(raw.entries) || !Array.isArray(raw.reviews)) {
    throw new Error("p65-curation-overlay: malformed feedback snapshot");
  }
  const entries = (raw.entries as PresentationFeedbackEntry[]).map(cloneFeedbackEntry);
  const reviews = (raw.reviews as PresentationOutdatedReviewFlag[]).map(cloneReviewFlag);
  const payload = {
    schema: PRESENTATION_FEEDBACK_SCHEMA,
    entries,
    reviews,
  };
  const expected = sha256Hex(canonicalize(payload));
  if (raw.digest !== expected) {
    throw new Error("p65-curation-overlay: feedback snapshot digest mismatch");
  }
  return { entries, reviews };
}

/** Small stateful convenience wrapper; pure functions remain the source of truth. */
export class PresentationFeedbackLedger {
  private current: PresentationFeedbackState;

  constructor(state: PresentationFeedbackState = emptyPresentationFeedbackState()) {
    this.current = state;
  }

  get state(): PresentationFeedbackState {
    return this.current;
  }

  get entries(): readonly PresentationFeedbackEntry[] {
    return this.current.entries;
  }

  get reviews(): readonly PresentationOutdatedReviewFlag[] {
    return this.current.reviews;
  }

  record(event: PresentationFeedbackEvent): PresentationFeedbackOutcome {
    const outcome = recordPresentationFeedback(this.current, event);
    if (outcome.status !== "rejected") this.current = outcome.state;
    return outcome;
  }

  rankingMultiplier(
    scopeId: string,
    targetId: string,
    options?: PresentationFeedbackMultiplierOptions & { principalId?: string },
  ): number {
    return computeFeedbackRankingMultiplier(
      this.current,
      {
        scopeId,
        targetId,
        ...(options?.principalId !== undefined ? { principalId: options.principalId } : {}),
      },
      options ? { weights: options.weights } : undefined,
    );
  }

  snapshot(): PresentationFeedbackSnapshot {
    return snapshotPresentationFeedback(this.current);
  }

  static fromSnapshot(snapshot: PresentationFeedbackSnapshot): PresentationFeedbackLedger {
    return new PresentationFeedbackLedger(replayPresentationFeedback(snapshot));
  }
}

// ---------------------------------------------------------------------------
// 2. Reversible curation overlays
// ---------------------------------------------------------------------------

export const CURATION_OVERLAY_SCHEMA = "cortex/curation-overlay@1" as const;

export type CurationOverlayKind = "soft_edit" | "soft_invalidate" | "restore";

export interface CurationAnchor {
  scopeId: string;
  targetType: CurationTargetType;
  contentHash: string;
  claimKey?: string;
}

export interface CurationRecordDescriptor {
  scopeId: string;
  targetId: string;
  targetType: CurationTargetType;
  contentHash: string;
  claimKey?: string;
  content?: string;
  /** Normalized value key stored when the descriptor's content was known. */
  valueKey?: string;
  /** Normalized claim+value key stored when claim key and content were known. */
  claimValueKey?: string;
}

export interface CurationOverlayRecord {
  schema: typeof CURATION_OVERLAY_SCHEMA;
  id: string;
  sequence: number;
  scopeId: string;
  kind: CurationOverlayKind;
  targetType: CurationTargetType;
  targetId: string;
  claimKey?: string;
  contentHash: string;
  /** Normalized value key captured from the target content at overlay time. */
  valueKey?: string;
  /** Normalized claim+value key captured at overlay time. */
  claimValueKey?: string;
  anchorKey: string;
  principalId: string;
  recordedAt: number;
  reason?: string;
  eventKey?: string;
  reversible: true;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
  // soft_edit payload
  displayText?: string;
  annotation?: string;
  originalQuote?: string;
  originalQuoteHash?: string;
  verbatimQuotePreserved?: true;
  // causal links
  restoresOverlayId?: string;
  causalParentId?: string;
  causalChain: string[];
}

export interface CurationOverlayBaseInput {
  scopeId: string;
  targetId: string;
  targetType: CurationTargetType;
  contentHash: string;
  claimKey?: string;
  /** Optional original content; never stored in the overlay, used for tombstones. */
  content?: string;
  /** Optional pre-normalized value key for tombstone probes. */
  valueKey?: string;
  /** Optional pre-normalized claim+value key for tombstone probes. */
  claimValueKey?: string;
  principalId: string;
  recordedAt?: number;
  eventKey?: string;
  reason?: string;
}

export interface SoftEditInput extends CurationOverlayBaseInput {
  displayText?: string;
  annotation?: string;
  /** Required verbatim quote; stored byte-for-byte beside the annotation. */
  originalQuote: string;
}

export type SoftInvalidateInput = CurationOverlayBaseInput;

/** Structural subset accepted from persisted tombstones; `TombstoneRecord` fits. */
export interface CurationTombstoneRecord {
  id?: string;
  scopeId: string;
  valueHash?: string;
  targetId?: string;
  targetType?: CurationTargetType;
  contentHash?: string;
  claimKey?: string;
  reason?: string;
  createdAt?: number;
  seq?: number;
}

export interface CurationTombstoneProbe {
  scopeId: string;
  targetIds: readonly string[];
  contentHash: string;
  claimKey?: string;
  content?: string;
  valueHashes?: readonly string[];
  claimValueHashes?: readonly string[];
}

export type CurationTombstoneMatchedBy =
  | "target_id"
  | "value_key"
  | "content_hash"
  | "claim_value_key";

export interface CurationTombstoneMatch {
  tombstoned: true;
  matchedBy: CurationTombstoneMatchedBy;
  tombstoneId?: string;
  reason?: string;
}

export type CurationTombstoneOracle = (
  probe: CurationTombstoneProbe,
) => boolean | CurationTombstoneMatch | null | undefined;

export type CurationGatewayTombstoneSource = Pick<
  WriteGateway,
  "findTombstone" | "tombstoneForTarget" | "tombstoneForValue"
>;

export interface CurationTombstoneCheckOptions {
  gateway?: CurationGatewayTombstoneSource;
  tombstoneOracle?: CurationTombstoneOracle;
  tombstones?: readonly CurationTombstoneRecord[];
}

export interface CurationOverlayLedgerOptions extends CurationTombstoneCheckOptions {
  now?: () => number;
}

export interface RestoreCurationInput extends CurationTombstoneCheckOptions {
  overlayId?: string;
  scopeId?: string;
  targetId?: string;
  targetType?: CurationTargetType;
  contentHash?: string;
  claimKey?: string;
  /** Original content for value-keyed tombstone checks (OB-09). */
  content?: string;
  /** Alias for content when the caller has a raw tombstone value. */
  value?: string;
  /** Pre-resolved normalized value key for tombstone checks. */
  valueKey?: string;
  /** Pre-resolved normalized claim+value key for tombstone checks. */
  claimValueKey?: string;
  principalId: string;
  recordedAt?: number;
  eventKey?: string;
  reason?: string;
}

export type CurationRestoreRejectionReason =
  | "invalid_input"
  | "overlay_not_found"
  | "not_invalidated"
  | "already_restored"
  | "scope_mismatch"
  | "anchor_mismatch"
  | "payload_conflict"
  | "target_tombstoned";

export interface CurationRestoreSuccess {
  status: "restored";
  duplicate: false;
  record: CurationOverlayRecord;
  restoredOverlayId: string;
  restoredOverlay: CurationOverlayRecord;
  targetId: string;
  causalChain: string[];
  history: CurationOverlayRecord[];
  tombstoned: false;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export interface CurationRestoreDuplicate {
  status: "duplicate";
  duplicate: true;
  record: CurationOverlayRecord;
  restoredOverlayId: string;
  restoredOverlay: CurationOverlayRecord;
  targetId: string;
  causalChain: string[];
  history: CurationOverlayRecord[];
  tombstoned: false;
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export interface CurationRestoreRejected {
  status: "rejected";
  duplicate: false;
  reason: CurationRestoreRejectionReason;
  overlayId?: string;
  targetId?: string;
  tombstone?: CurationTombstoneMatch;
  causalChain: string[];
  history: CurationOverlayRecord[];
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export type CurationRestoreOutcome =
  | CurationRestoreSuccess
  | CurationRestoreDuplicate
  | CurationRestoreRejected;

export interface CurationProjection {
  scopeId: string;
  targetId: string;
  targetType: CurationTargetType;
  claimKey?: string;
  contentHash: string;
  anchorKey: string;
  visible: boolean;
  hiddenByOverlay: boolean;
  tombstoned: boolean;
  tombstone?: CurationTombstoneMatch;
  displayText?: string;
  annotation?: string;
  originalQuote?: string;
  originalQuoteHash?: string;
  verbatimQuotePreserved?: true;
  /** What presentation should show; undefined when hidden or tombstoned. */
  displayContent?: string;
  /** Exact original content, never overwritten by a soft edit. */
  verbatimContent?: string;
  originalContentHash: string;
  activeEditOverlayId?: string;
  activeInvalidationOverlayId?: string;
  lastRestoreOverlayId?: string;
  causalChain: string[];
  history: CurationOverlayRecord[];
  standingChanged: false;
  evidenceMutated: false;
  policyMutated: false;
}

export interface CurationReprocessMatch {
  overlayId: string;
  kind: CurationOverlayKind;
  originalTargetId: string;
  currentTargetId: string;
  matchedBy: "same_target_id" | "content_hash_and_claim_key";
}

export interface CurationReprocessResult {
  preserved: CurationReprocessMatch[];
  unmatchedOverlayIds: string[];
  projections: CurationProjection[];
}

export interface CurationOverlaySnapshot {
  schema: typeof CURATION_OVERLAY_SCHEMA;
  records: CurationOverlayRecord[];
  tombstones: CurationTombstoneRecord[];
  digest: string;
}

interface NormalizedTarget {
  scopeId: string;
  targetId: string;
  targetType: CurationTargetType;
  contentHash: string;
  claimKey?: string;
  content?: string;
  valueKey?: string;
  claimValueKey?: string;
}

function normalizeOptionalValueKey(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`p65-curation-overlay: ${label} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTargetDescriptor(
  input: CurationRecordDescriptor | CurationOverlayBaseInput,
  label = "target",
): NormalizedTarget {
  if (!isRecord(input)) {
    throw new TypeError(`p65-curation-overlay: ${label} must be an object`);
  }
  const scopeId = requireNonEmptyString(input.scopeId, `${label}.scopeId`);
  const targetId = requireNonEmptyString(input.targetId, `${label}.targetId`);
  const targetType = normalizeTargetType(input.targetType, `${label}.targetType`);
  const contentHash = normalizeContentHash(input.contentHash, `${label}.contentHash`);
  let claimKey = normalizeClaimKey(input.claimKey, `${label}.claimKey`);
  if (targetType === "belief" && claimKey === undefined) {
    throw new TypeError(
      `p65-curation-overlay: ${label}.claimKey is required for belief targets`,
    );
  }
  if (targetType === "evidence") claimKey = undefined;
  if (input.content !== undefined && typeof input.content !== "string") {
    throw new TypeError(`p65-curation-overlay: ${label}.content must be a string`);
  }
  const content = input.content;
  const valueKey =
    normalizeOptionalValueKey(input.valueKey, `${label}.valueKey`) ??
    (content !== undefined ? normalizeValueKey(content) : undefined);
  const claimValueKey =
    normalizeOptionalValueKey(input.claimValueKey, `${label}.claimValueKey`) ??
    (claimKey !== undefined && content !== undefined
      ? normalizeClaimValueKey(claimKey, content)
      : undefined);
  return {
    scopeId,
    targetId,
    targetType,
    contentHash,
    ...(claimKey !== undefined ? { claimKey } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(valueKey !== undefined ? { valueKey } : {}),
    ...(claimValueKey !== undefined ? { claimValueKey } : {}),
  };
}

function anchorFromNormalized(target: NormalizedTarget): CurationAnchor {
  return {
    scopeId: target.scopeId,
    targetType: target.targetType,
    contentHash: target.contentHash,
    ...(target.claimKey !== undefined ? { claimKey: target.claimKey } : {}),
  };
}

/** Canonical anchor key: scope + target type + content hash + claim key. */
export function curationAnchorKey(anchor: CurationAnchor): string {
  const scopeId = requireNonEmptyString(anchor.scopeId, "anchor.scopeId");
  const targetType = normalizeTargetType(anchor.targetType, "anchor.targetType");
  const contentHash = normalizeContentHash(anchor.contentHash, "anchor.contentHash");
  const claimKey = normalizeClaimKey(anchor.claimKey, "anchor.claimKey");
  return canonicalize({
    scopeId,
    targetType,
    contentHash,
    claimKey: claimKey ?? null,
  });
}

/** Build a curation descriptor from a signed belief (no mutation). */
export function curationRecordFromBelief(
  belief: Pick<BeliefRecord, "id" | "scopeId" | "claimKey" | "contentHash"> & {
    content?: string;
  },
): CurationRecordDescriptor {
  return {
    scopeId: belief.scopeId,
    targetId: belief.id,
    targetType: "belief",
    contentHash: belief.contentHash,
    claimKey: belief.claimKey,
    ...(belief.content !== undefined ? { content: belief.content } : {}),
  };
}

/** Build a curation descriptor from signed evidence (payload may be shredded). */
export function curationRecordFromEvidence(
  evidence: Pick<EvidenceRecord, "id" | "scopeId" | "contentHash"> & {
    content?: string | null;
  },
): CurationRecordDescriptor {
  return {
    scopeId: evidence.scopeId,
    targetId: evidence.id,
    targetType: "evidence",
    contentHash: evidence.contentHash,
    ...(typeof evidence.content === "string" ? { content: evidence.content } : {}),
  };
}

function cloneAnchor(anchor: CurationAnchor): CurationAnchor {
  return {
    scopeId: anchor.scopeId,
    targetType: anchor.targetType,
    contentHash: anchor.contentHash,
    ...(anchor.claimKey !== undefined ? { claimKey: anchor.claimKey } : {}),
  };
}

function cloneOverlayRecord(record: CurationOverlayRecord): CurationOverlayRecord {
  return cloneRecord(record as unknown as Record<string, unknown>) as unknown as CurationOverlayRecord;
}

function cloneTombstoneRecord(record: CurationTombstoneRecord): CurationTombstoneRecord {
  return { ...record };
}

function normalizeOracleResult(
  result: boolean | CurationTombstoneMatch | null | undefined,
): CurationTombstoneMatch | undefined {
  if (result === true) {
    return { tombstoned: true, matchedBy: "value_key" };
  }
  if (isRecord(result) && result.tombstoned === true) {
    return result as unknown as CurationTombstoneMatch;
  }
  return undefined;
}

/**
 * Adapt the real `WriteGateway` tombstone ledger to a curation oracle.
 * Checks explicit target tombstones, raw value keys and claim+value keys.
 */
export function createGatewayTombstoneOracle(
  gateway: CurationGatewayTombstoneSource,
): CurationTombstoneOracle {
  if (
    !isRecord(gateway) ||
    typeof gateway.findTombstone !== "function" ||
    typeof gateway.tombstoneForTarget !== "function" ||
    typeof gateway.tombstoneForValue !== "function"
  ) {
    throw new TypeError(
      "p65-curation-overlay: gateway must expose findTombstone/tombstoneForTarget/tombstoneForValue",
    );
  }
  return (probe) => {
    for (const targetId of probe.targetIds) {
      const match = gateway.tombstoneForTarget(probe.scopeId, targetId);
      if (match) {
        return {
          tombstoned: true,
          matchedBy: "target_id",
          tombstoneId: match.id,
          reason: match.reason,
        };
      }
    }
    const contentHash = normalizeContentHash(probe.contentHash);
    const contentCandidates = uniqueStrings([
      probe.contentHash,
      contentHash,
      normalizeValueKey(probe.contentHash),
      normalizeValueKey(contentHash),
    ]);
    for (const candidate of contentCandidates) {
      const match = gateway.findTombstone(probe.scopeId, candidate);
      if (match) {
        return {
          tombstoned: true,
          matchedBy:
            candidate === probe.contentHash || candidate === contentHash
              ? "content_hash"
              : "value_key",
          tombstoneId: match.id,
          reason: match.reason,
        };
      }
    }
    const valueCandidates = new Set<string>();
    for (const hash of probe.valueHashes ?? []) {
      valueCandidates.add(hash);
      valueCandidates.add(normalizeValueKey(hash));
    }
    if (probe.content !== undefined) {
      valueCandidates.add(normalizeValueKey(probe.content));
    }
    for (const candidate of valueCandidates) {
      const match = gateway.findTombstone(probe.scopeId, candidate);
      if (match) {
        return {
          tombstoned: true,
          matchedBy: "value_key",
          tombstoneId: match.id,
          reason: match.reason,
        };
      }
    }
    const claimCandidates = new Set<string>();
    for (const hash of probe.claimValueHashes ?? []) {
      claimCandidates.add(hash);
      claimCandidates.add(normalizeValueKey(hash));
    }
    if (probe.content !== undefined && probe.claimKey !== undefined) {
      claimCandidates.add(normalizeClaimValueKey(probe.claimKey, probe.content));
    }
    if (probe.claimKey !== undefined) {
      claimCandidates.add(probe.claimKey);
      claimCandidates.add(normalizeValueKey(probe.claimKey));
    }
    for (const candidate of claimCandidates) {
      const match = gateway.findTombstone(probe.scopeId, candidate);
      if (match) {
        return {
          tombstoned: true,
          matchedBy: "claim_value_key",
          tombstoneId: match.id,
          reason: match.reason,
        };
      }
    }
    if (probe.content !== undefined) {
      const byValue = gateway.tombstoneForValue(probe.scopeId, probe.content);
      if (byValue) {
        return {
          tombstoned: true,
          matchedBy: "value_key",
          tombstoneId: byValue.id,
          reason: byValue.reason,
        };
      }
    }
    return undefined;
  };
}

function matchLocalTombstone(
  tombstone: CurationTombstoneRecord,
  probe: CurationTombstoneProbe,
): CurationTombstoneMatch | undefined {
  if (tombstone.scopeId !== probe.scopeId) return undefined;
  if (
    tombstone.targetId !== undefined &&
    probe.targetIds.includes(tombstone.targetId)
  ) {
    return {
      tombstoned: true,
      matchedBy: "target_id",
      ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
      ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
    };
  }
  const contentHash = normalizeContentHash(probe.contentHash);
  if (
    tombstone.contentHash !== undefined &&
    normalizeContentHash(tombstone.contentHash) === contentHash
  ) {
    return {
      tombstoned: true,
      matchedBy: "content_hash",
      ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
      ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
    };
  }
  if (
    tombstone.claimKey !== undefined &&
    probe.claimKey !== undefined &&
    normalizeClaimKey(tombstone.claimKey) === normalizeClaimKey(probe.claimKey)
  ) {
    return {
      tombstoned: true,
      matchedBy: "claim_value_key",
      ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
      ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
    };
  }
  if (tombstone.valueHash !== undefined) {
    const valueHash = tombstone.valueHash;
    if (
      valueHash === probe.contentHash ||
      valueHash === contentHash ||
      valueHash === normalizeValueKey(probe.contentHash) ||
      valueHash === normalizeValueKey(contentHash)
    ) {
      return {
        tombstoned: true,
        matchedBy: "content_hash",
        ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
        ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
      };
    }
    if (
      (probe.valueHashes ?? []).some(
        (hash) => valueHash === hash || valueHash === normalizeValueKey(hash),
      )
    ) {
      return {
        tombstoned: true,
        matchedBy: "value_key",
        ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
        ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
      };
    }
    if (probe.content !== undefined) {
      if (valueHash === normalizeValueKey(probe.content)) {
        return {
          tombstoned: true,
          matchedBy: "value_key",
          ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
          ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
        };
      }
      if (
        probe.claimKey !== undefined &&
        valueHash === normalizeClaimValueKey(probe.claimKey, probe.content)
      ) {
        return {
          tombstoned: true,
          matchedBy: "claim_value_key",
          ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
          ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
        };
      }
    }
    if (
      (probe.claimValueHashes ?? []).some(
        (hash) => valueHash === hash || valueHash === normalizeValueKey(hash),
      ) ||
      (probe.claimKey !== undefined &&
        (valueHash === probe.claimKey ||
          valueHash === normalizeValueKey(probe.claimKey)))
    ) {
      return {
        tombstoned: true,
        matchedBy: "claim_value_key",
        ...(tombstone.id !== undefined ? { tombstoneId: tombstone.id } : {}),
        ...(tombstone.reason !== undefined ? { reason: tombstone.reason } : {}),
      };
    }
  }
  return undefined;
}

function overlayFingerprint(input: {
  scopeId: string;
  anchorKey: string;
  kind: CurationOverlayKind;
  targetId: string;
  principalId: string;
  eventKey?: string;
  reason?: string;
  displayText?: string;
  originalQuote?: string;
  restoresOverlayId?: string;
}): string {
  return canonicalize({
    scopeId: input.scopeId,
    anchorKey: input.anchorKey,
    kind: input.kind,
    targetId: input.targetId,
    principalId: input.principalId,
    eventKey: input.eventKey ?? null,
    reason: input.reason ?? null,
    displayText: input.displayText ?? null,
    originalQuote: input.originalQuote ?? null,
    restoresOverlayId: input.restoresOverlayId ?? null,
  });
}

const CURATION_OVERLAY_ID_PREFIX = "ov_";

function curationOverlayId(payload: Record<string, unknown>): string {
  return `${CURATION_OVERLAY_ID_PREFIX}${sha256Hex(canonicalize(payload)).slice(0, 24)}`;
}

function restoredIdsOf(records: readonly CurationOverlayRecord[]): Set<string> {
  const restored = new Set<string>();
  for (const record of records) {
    if (record.kind === "restore" && record.restoresOverlayId !== undefined) {
      restored.add(record.restoresOverlayId);
    }
  }
  return restored;
}

/** Auditable append-only ledger for reversible curation overlays. */
export class CurationOverlayLedger {
  private readonly recordsList: CurationOverlayRecord[] = [];
  private tombstonesList: CurationTombstoneRecord[] = [];
  private nextSequence = 1;
  private readonly gateway?: CurationGatewayTombstoneSource;
  private readonly tombstoneOracle?: CurationTombstoneOracle;
  private readonly nowFn: () => number;

  constructor(options: CurationOverlayLedgerOptions = {}) {
    this.gateway = options.gateway;
    this.tombstoneOracle = options.tombstoneOracle;
    this.tombstonesList = (options.tombstones ?? []).map(cloneTombstoneRecord);
    this.nowFn = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.recordsList.length;
  }

  get entries(): readonly CurationOverlayRecord[] {
    return this.recordsList.map(cloneOverlayRecord);
  }

  get tombstones(): readonly CurationTombstoneRecord[] {
    return this.tombstonesList.map(cloneTombstoneRecord);
  }

  /** Register external tombstone rows (e.g. loaded from portable state). */
  addTombstones(records: readonly CurationTombstoneRecord[]): void {
    for (const record of records) {
      if (!isRecord(record)) {
        throw new TypeError("p65-curation-overlay: tombstone record must be an object");
      }
      const scopeId = requireNonEmptyString(record.scopeId, "tombstone.scopeId");
      this.tombstonesList.push({ ...cloneTombstoneRecord(record), scopeId });
    }
  }

  private timestamp(input: { recordedAt?: number }): number {
    return input.recordedAt !== undefined
      ? requireTimestamp(input.recordedAt, "recordedAt")
      : requireTimestamp(this.nowFn(), "now()");
  }

  private buildOrReuse(input: {
    kind: CurationOverlayKind;
    target: NormalizedTarget;
    principalId: string;
    recordedAt: number;
    eventKey?: string;
    reason?: string;
    displayText?: string;
    originalQuote?: string;
    restoresOverlayId?: string;
    causalParentId?: string;
    causalChain?: string[];
  }): CurationOverlayRecord {
    const anchorKey = curationAnchorKey(anchorFromNormalized(input.target));
    const fingerprint = overlayFingerprint({
      scopeId: input.target.scopeId,
      anchorKey,
      kind: input.kind,
      targetId: input.target.targetId,
      principalId: input.principalId,
      eventKey: input.eventKey,
      reason: input.reason,
      displayText: input.displayText,
      originalQuote: input.originalQuote,
      restoresOverlayId: input.restoresOverlayId,
    });
    const sequence = this.nextSequence;
    const id =
      input.eventKey !== undefined
        ? curationOverlayId({
            scopeId: input.target.scopeId,
            anchorKey,
            kind: input.kind,
            eventKey: input.eventKey,
          })
        : curationOverlayId({
            scopeId: input.target.scopeId,
            anchorKey,
            kind: input.kind,
            principalId: input.principalId,
            recordedAt: input.recordedAt,
            sequence,
          });
    const existing = this.recordsList.find((record) => record.id === id);
    if (existing) {
      const existingFingerprint = overlayFingerprint({
        scopeId: existing.scopeId,
        anchorKey: existing.anchorKey,
        kind: existing.kind,
        targetId: existing.targetId,
        principalId: existing.principalId,
        eventKey: existing.eventKey,
        reason: existing.reason,
        displayText: existing.displayText,
        originalQuote: existing.originalQuote,
        restoresOverlayId: existing.restoresOverlayId,
      });
      if (existingFingerprint !== fingerprint) {
        throw new Error(
          `p65-curation-overlay: eventKey ${JSON.stringify(input.eventKey)} conflicts with an existing overlay`,
        );
      }
      return cloneOverlayRecord(existing);
    }
    const priorHistory = this.historyForAnchor(anchorFromNormalized(input.target));
    const causalChain = [
      ...(input.causalChain ?? priorHistory.map((record) => record.id)),
      id,
    ];
    const record: CurationOverlayRecord = {
      schema: CURATION_OVERLAY_SCHEMA,
      id,
      sequence,
      scopeId: input.target.scopeId,
      kind: input.kind,
      targetType: input.target.targetType,
      targetId: input.target.targetId,
      ...(input.target.claimKey !== undefined ? { claimKey: input.target.claimKey } : {}),
      contentHash: input.target.contentHash,
      ...(input.target.valueKey !== undefined
        ? { valueKey: input.target.valueKey }
        : {}),
      ...(input.target.claimValueKey !== undefined
        ? { claimValueKey: input.target.claimValueKey }
        : {}),
      anchorKey,
      principalId: input.principalId,
      recordedAt: input.recordedAt,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.eventKey !== undefined ? { eventKey: input.eventKey } : {}),
      reversible: true,
      standingChanged: false,
      evidenceMutated: false,
      policyMutated: false,
      ...(input.displayText !== undefined
        ? {
            displayText: input.displayText,
            annotation: input.displayText,
          }
        : {}),
      ...(input.originalQuote !== undefined
        ? {
            originalQuote: input.originalQuote,
            originalQuoteHash: sha256Hex(input.originalQuote),
            verbatimQuotePreserved: true as const,
          }
        : {}),
      ...(input.restoresOverlayId !== undefined
        ? { restoresOverlayId: input.restoresOverlayId }
        : {}),
      ...(input.causalParentId !== undefined
        ? { causalParentId: input.causalParentId }
        : {}),
      causalChain,
    };
    this.recordsList.push(cloneOverlayRecord(record));
    if (sequence >= this.nextSequence) this.nextSequence = sequence + 1;
    return cloneOverlayRecord(record);
  }

  /**
   * Add a display-only edit annotation while preserving the original verbatim
   * quote byte-for-byte. Signed evidence and belief content are untouched.
   */
  softEdit(input: SoftEditInput): CurationOverlayRecord {
    if (!isRecord(input)) {
      throw new TypeError("p65-curation-overlay: softEdit input must be an object");
    }
    const target = normalizeTargetDescriptor(input, "softEdit");
    const principalId = requireNonEmptyString(input.principalId, "principalId");
    const displayText = requireNonEmptyString(
      input.displayText ?? input.annotation,
      "displayText",
    );
    const originalQuote = requireNonEmptyString(input.originalQuote, "originalQuote");
    const recordedAt = this.timestamp(input);
    const eventKey = normalizeClaimKey(input.eventKey, "eventKey");
    const reason = normalizeClaimKey(input.reason, "reason");
    return this.buildOrReuse({
      kind: "soft_edit",
      target,
      principalId,
      recordedAt,
      ...(eventKey !== undefined ? { eventKey } : {}),
      ...(reason !== undefined ? { reason } : {}),
      displayText,
      originalQuote,
    });
  }

  /** Reversibly hide a target from default recall. Nothing is deleted. */
  softInvalidate(input: SoftInvalidateInput): CurationOverlayRecord {
    if (!isRecord(input)) {
      throw new TypeError("p65-curation-overlay: softInvalidate input must be an object");
    }
    const target = normalizeTargetDescriptor(input, "softInvalidate");
    const principalId = requireNonEmptyString(input.principalId, "principalId");
    const reason = requireNonEmptyString(input.reason, "reason");
    const recordedAt = this.timestamp(input);
    const eventKey = normalizeClaimKey(input.eventKey, "eventKey");
    return this.buildOrReuse({
      kind: "soft_invalidate",
      target,
      principalId,
      recordedAt,
      reason: reason.trim(),
      ...(eventKey !== undefined ? { eventKey } : {}),
    });
  }

  private anchorOfRecord(record: CurationOverlayRecord): CurationAnchor {
    return {
      scopeId: record.scopeId,
      targetType: record.targetType,
      contentHash: record.contentHash,
      ...(record.claimKey !== undefined ? { claimKey: record.claimKey } : {}),
    };
  }

  /** Full chronological overlay history for one target anchor. */
  historyForAnchor(anchor: CurationAnchor): CurationOverlayRecord[] {
    const anchorKey = curationAnchorKey(anchor);
    return this.recordsList
      .filter((record) => record.anchorKey === anchorKey)
      .sort((a, b) => a.sequence - b.sequence)
      .map(cloneOverlayRecord);
  }

  historyForTarget(
    scopeId: string,
    targetId: string,
    anchor?: CurationAnchor,
  ): CurationOverlayRecord[] {
    const normalizedScope = requireNonEmptyString(scopeId, "scopeId");
    const normalizedTarget = requireNonEmptyString(targetId, "targetId");
    if (anchor) return this.historyForAnchor(anchor);
    const matched = this.recordsList.filter(
      (record) =>
        record.scopeId === normalizedScope && record.targetId === normalizedTarget,
    );
    const anchorKeys = new Set(matched.map((record) => record.anchorKey));
    return this.recordsList
      .filter(
        (record) =>
          record.scopeId === normalizedScope && anchorKeys.has(record.anchorKey),
      )
      .sort((a, b) => a.sequence - b.sequence)
      .map(cloneOverlayRecord);
  }

  /** Full causal history up to and including one overlay record. */
  historyForOverlay(overlayId: string): CurationOverlayRecord[] {
    const id = requireNonEmptyString(overlayId, "overlayId");
    const record = this.recordsList.find((entry) => entry.id === id);
    if (!record) return [];
    const chain = new Set(record.causalChain);
    return this.recordsList
      .filter((entry) => chain.has(entry.id))
      .sort((a, b) => a.sequence - b.sequence)
      .map(cloneOverlayRecord);
  }

  causalChainFor(overlayId: string): string[] {
    const id = requireNonEmptyString(overlayId, "overlayId");
    const record = this.recordsList.find((entry) => entry.id === id);
    return record ? [...record.causalChain] : [];
  }

  private findTombstoneMatch(
    probe: CurationTombstoneProbe,
    options: CurationTombstoneCheckOptions = {},
  ): CurationTombstoneMatch | undefined {
    const local = [
      ...this.tombstonesList,
      ...(options.tombstones ?? []),
    ];
    for (const tombstone of local) {
      const match = matchLocalTombstone(tombstone, probe);
      if (match) return match;
    }
    const oracles: CurationTombstoneOracle[] = [];
    if (options.tombstoneOracle) oracles.push(options.tombstoneOracle);
    if (options.gateway) oracles.push(createGatewayTombstoneOracle(options.gateway));
    if (this.tombstoneOracle) oracles.push(this.tombstoneOracle);
    if (this.gateway) oracles.push(createGatewayTombstoneOracle(this.gateway));
    for (const oracle of oracles) {
      const match = normalizeOracleResult(oracle(probe));
      if (match) return match;
    }
    return undefined;
  }

  /**
   * Exact restoration of a previously invalidated overlay. The previous
   * invalidation record remains in the ledger and the new restore record links
   * to it directly plus the full chronological causal chain.
   *
   * Tombstones dominate: if the target or its value/claim key is tombstoned
   * (via gateway, oracle or supplied tombstone rows), restore is rejected as
   * `target_tombstoned` and the ledger is unchanged.
   */
  restore(input: RestoreCurationInput): CurationRestoreOutcome {
    const base = {
      standingChanged: false as const,
      evidenceMutated: false as const,
      policyMutated: false as const,
    };
    if (!isRecord(input)) {
      return {
        status: "rejected",
        duplicate: false,
        reason: "invalid_input",
        causalChain: [],
        history: [],
        ...base,
      };
    }
    let principalId: string;
    let recordedAt: number;
    let eventKey: string | undefined;
    let reason: string | undefined;
    try {
      principalId = requireNonEmptyString(input.principalId, "principalId");
      recordedAt = this.timestamp(input);
      eventKey = normalizeClaimKey(input.eventKey, "eventKey");
      reason = normalizeClaimKey(input.reason, "reason");
    } catch {
      return {
        status: "rejected",
        duplicate: false,
        reason: "invalid_input",
        causalChain: [],
        history: [],
        ...base,
      };
    }

    let invalidation: CurationOverlayRecord | undefined;
    let history: CurationOverlayRecord[] = [];
    let anchor: CurationAnchor | undefined;
    const content = input.content ?? input.value;

    if (input.overlayId !== undefined) {
      const overlayId = normalizeClaimKey(input.overlayId, "overlayId");
      if (!overlayId) {
        return {
          status: "rejected",
          duplicate: false,
          reason: "invalid_input",
          causalChain: [],
          history: [],
          ...base,
        };
      }
      const candidate = this.recordsList.find((record) => record.id === overlayId);
      if (!candidate) {
        return {
          status: "rejected",
          duplicate: false,
          reason: "overlay_not_found",
          overlayId,
          causalChain: [],
          history: [],
          ...base,
        };
      }
      if (candidate.kind !== "soft_invalidate") {
        return {
          status: "rejected",
          duplicate: false,
          reason: "not_invalidated",
          overlayId,
          targetId: candidate.targetId,
          causalChain: [...candidate.causalChain],
          history: this.historyForOverlay(overlayId),
          ...base,
        };
      }
      if (input.scopeId !== undefined && input.scopeId.trim() !== candidate.scopeId) {
        return {
          status: "rejected",
          duplicate: false,
          reason: "scope_mismatch",
          overlayId,
          targetId: candidate.targetId,
          causalChain: [...candidate.causalChain],
          history: this.historyForOverlay(overlayId),
          ...base,
        };
      }
      let anchorMismatch = false;
      if (
        input.targetType !== undefined &&
        normalizeTargetType(input.targetType) !== candidate.targetType
      ) {
        anchorMismatch = true;
      }
      if (
        input.contentHash !== undefined &&
        normalizeContentHash(input.contentHash) !== candidate.contentHash
      ) {
        anchorMismatch = true;
      }
      if (
        input.claimKey !== undefined &&
        normalizeClaimKey(input.claimKey) !== candidate.claimKey
      ) {
        anchorMismatch = true;
      }
      if (anchorMismatch) {
        return {
          status: "rejected",
          duplicate: false,
          reason: "anchor_mismatch",
          overlayId,
          targetId: candidate.targetId,
          causalChain: [...candidate.causalChain],
          history: this.historyForOverlay(overlayId),
          ...base,
        };
      }
      invalidation = candidate;
      anchor = this.anchorOfRecord(candidate);
      history = this.historyForAnchor(anchor);
    } else {
      if (typeof input.scopeId !== "string" || input.scopeId.trim().length === 0) {
        return {
          status: "rejected",
          duplicate: false,
          reason: "invalid_input",
          ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
          causalChain: [],
          history: [],
          ...base,
        };
      }
      const scopeId = input.scopeId.trim();
      let candidates: CurationOverlayRecord[];
      let derivedAnchor: CurationAnchor | undefined;
      if (
        input.targetId !== undefined &&
        input.targetType !== undefined &&
        input.contentHash !== undefined
      ) {
        const target = normalizeTargetDescriptor(
          {
            scopeId,
            targetId: input.targetId,
            targetType: input.targetType,
            contentHash: input.contentHash,
            ...(input.claimKey !== undefined ? { claimKey: input.claimKey } : {}),
            ...(input.content !== undefined ? { content: input.content } : {}),
          },
          "restore",
        );
        derivedAnchor = anchorFromNormalized(target);
        anchor = derivedAnchor;
        candidates = this.historyForAnchor(derivedAnchor);
      } else if (input.targetId !== undefined) {
        const targetId = requireNonEmptyString(input.targetId, "targetId");
        const matched = this.recordsList.filter(
          (record) =>
            record.scopeId === scopeId &&
            record.targetId === targetId &&
            (input.targetType === undefined ||
              record.targetType === input.targetType) &&
            (input.claimKey === undefined ||
              record.claimKey === normalizeClaimKey(input.claimKey)),
        );
        if (matched.length === 0) {
          return {
            status: "rejected",
            duplicate: false,
            reason: "overlay_not_found",
            targetId,
            causalChain: [],
            history: [],
            ...base,
          };
        }
        const latest = matched[matched.length - 1]!;
        anchor = this.anchorOfRecord(latest);
        candidates = this.historyForAnchor(anchor);
      } else if (input.contentHash !== undefined && input.targetType !== undefined) {
        const target = normalizeTargetDescriptor(
          {
            scopeId,
            targetId: "anchor-only",
            targetType: input.targetType,
            contentHash: input.contentHash,
            ...(input.claimKey !== undefined ? { claimKey: input.claimKey } : {}),
          },
          "restore",
        );
        anchor = anchorFromNormalized(target);
        candidates = this.historyForAnchor(anchor);
      } else {
        return {
          status: "rejected",
          duplicate: false,
          reason: "invalid_input",
          causalChain: [],
          history: [],
          ...base,
        };
      }
      history = candidates;
      const restoredIds = restoredIdsOf(history);
      const activeInvalidations = history.filter(
        (record) =>
          record.kind === "soft_invalidate" && !restoredIds.has(record.id),
      );
      if (activeInvalidations.length === 0) {
        if (eventKey !== undefined) {
          const existing = [...history]
            .reverse()
            .find(
              (record) =>
                record.kind === "restore" && record.eventKey === eventKey,
            );
          if (existing) {
            const replayTargetId =
              input.targetId !== undefined && input.targetId.trim().length > 0
                ? input.targetId.trim()
                : existing.targetId;
            const existingFingerprint = overlayFingerprint({
              scopeId: existing.scopeId,
              anchorKey: existing.anchorKey,
              kind: existing.kind,
              targetId: existing.targetId,
              principalId: existing.principalId,
              eventKey: existing.eventKey,
              reason: existing.reason,
              restoresOverlayId: existing.restoresOverlayId,
            });
            const expectedFingerprint = overlayFingerprint({
              scopeId: existing.scopeId,
              anchorKey: existing.anchorKey,
              kind: "restore",
              targetId: replayTargetId,
              principalId,
              eventKey,
              reason,
              restoresOverlayId: existing.restoresOverlayId,
            });
            if (existingFingerprint === expectedFingerprint) {
              const restoredOverlay = existing.restoresOverlayId
                ? history.find(
                    (record) => record.id === existing.restoresOverlayId,
                  )
                : undefined;
              if (restoredOverlay) {
                const replayAnchor = anchor ?? this.anchorOfRecord(restoredOverlay);
                const replayProbe: CurationTombstoneProbe = {
                  scopeId: replayAnchor.scopeId,
                  targetIds: uniqueStrings([
                    replayTargetId,
                    ...history.map((record) => record.targetId),
                  ]),
                  contentHash: restoredOverlay.contentHash,
                  ...(restoredOverlay.claimKey !== undefined
                    ? { claimKey: restoredOverlay.claimKey }
                    : {}),
                  ...(content !== undefined ? { content } : {}),
                  valueHashes: uniqueStrings([
                    ...(restoredOverlay.valueKey !== undefined
                      ? [restoredOverlay.valueKey]
                      : []),
                    ...history.flatMap((record) =>
                      record.valueKey !== undefined ? [record.valueKey] : [],
                    ),
                    ...(input.valueKey !== undefined ? [input.valueKey] : []),
                    ...(input.value !== undefined ? [input.value] : []),
                    ...(content !== undefined ? [normalizeValueKey(content)] : []),
                  ]),
                  claimValueHashes: uniqueStrings([
                    ...(restoredOverlay.claimValueKey !== undefined
                      ? [restoredOverlay.claimValueKey]
                      : []),
                    ...history.flatMap((record) =>
                      record.claimValueKey !== undefined
                        ? [record.claimValueKey]
                        : [],
                    ),
                    ...(input.claimValueKey !== undefined
                      ? [input.claimValueKey]
                      : []),
                    ...(content !== undefined && restoredOverlay.claimKey !== undefined
                      ? [
                          normalizeClaimValueKey(
                            restoredOverlay.claimKey,
                            content,
                          ),
                        ]
                      : []),
                  ]),
                };
                const replayTombstone = this.findTombstoneMatch(replayProbe, {
                  ...(input.gateway !== undefined
                    ? { gateway: input.gateway }
                    : {}),
                  ...(input.tombstoneOracle !== undefined
                    ? { tombstoneOracle: input.tombstoneOracle }
                    : {}),
                  ...(input.tombstones !== undefined
                    ? { tombstones: input.tombstones }
                    : {}),
                });
                if (replayTombstone) {
                  return {
                    status: "rejected",
                    duplicate: false,
                    reason: "target_tombstoned",
                    overlayId: restoredOverlay.id,
                    targetId: replayTargetId,
                    tombstone: replayTombstone,
                    causalChain: [...existing.causalChain],
                    history,
                    ...base,
                  };
                }
                return {
                  status: "duplicate",
                  duplicate: true,
                  record: cloneOverlayRecord(existing),
                  restoredOverlayId: restoredOverlay.id,
                  restoredOverlay: cloneOverlayRecord(restoredOverlay),
                  targetId: existing.targetId,
                  causalChain: [...existing.causalChain],
                  history,
                  tombstoned: false,
                  ...base,
                };
              }
            }
            return {
              status: "rejected",
              duplicate: false,
              reason: "payload_conflict",
              ...(existing.restoresOverlayId !== undefined
                ? { overlayId: existing.restoresOverlayId }
                : {}),
              targetId: replayTargetId,
              causalChain: [...existing.causalChain],
              history,
              ...base,
            };
          }
        }
        const anyRestored = history.some(
          (record) => record.kind === "soft_invalidate" && restoredIds.has(record.id),
        );
        return {
          status: "rejected",
          duplicate: false,
          reason: anyRestored ? "already_restored" : "not_invalidated",
          ...(anchor !== undefined ? { targetId: input.targetId } : {}),
          causalChain:
            history.flatMap((record) => record.causalChain).length > 0
              ? [...new Set(history.flatMap((record) => record.causalChain))]
              : history.map((record) => record.id),
          history,
          ...base,
        };
      }
      invalidation = activeInvalidations[activeInvalidations.length - 1]!;
    }

    if (invalidation === undefined || anchor === undefined) {
      return {
        status: "rejected",
        duplicate: false,
        reason: "overlay_not_found",
        causalChain: [],
        history,
        ...base,
      };
    }

    const targetId =
      input.targetId !== undefined && input.targetId.trim().length > 0
        ? input.targetId.trim()
        : invalidation.targetId;
    const targetIds = uniqueStrings([
      invalidation.targetId,
      targetId,
      ...history.map((record) => record.targetId),
    ]);
    const probe: CurationTombstoneProbe = {
      scopeId: invalidation.scopeId,
      targetIds,
      contentHash: invalidation.contentHash,
      ...(invalidation.claimKey !== undefined
        ? { claimKey: invalidation.claimKey }
        : {}),
      ...(content !== undefined ? { content } : {}),
      valueHashes: uniqueStrings([
        ...(input.valueKey !== undefined ? [input.valueKey] : []),
        ...(input.value !== undefined ? [input.value] : []),
        ...(invalidation.valueKey !== undefined ? [invalidation.valueKey] : []),
        ...history.flatMap((record) =>
          record.valueKey !== undefined ? [record.valueKey] : [],
        ),
        ...(content !== undefined ? [normalizeValueKey(content)] : []),
      ]),
      claimValueHashes: uniqueStrings([
        ...(input.claimValueKey !== undefined ? [input.claimValueKey] : []),
        ...(invalidation.claimValueKey !== undefined
          ? [invalidation.claimValueKey]
          : []),
        ...history.flatMap((record) =>
          record.claimValueKey !== undefined ? [record.claimValueKey] : [],
        ),
        ...(content !== undefined && invalidation.claimKey !== undefined
          ? [normalizeClaimValueKey(invalidation.claimKey, content)]
          : []),
      ]),
    };
    const tombstone = this.findTombstoneMatch(probe, {
      ...(input.gateway !== undefined ? { gateway: input.gateway } : {}),
      ...(input.tombstoneOracle !== undefined
        ? { tombstoneOracle: input.tombstoneOracle }
        : {}),
      ...(input.tombstones !== undefined ? { tombstones: input.tombstones } : {}),
    });
    if (tombstone) {
      return {
        status: "rejected",
        duplicate: false,
        reason: "target_tombstoned",
        overlayId: invalidation.id,
        targetId,
        tombstone,
        causalChain: [...invalidation.causalChain],
        history,
        ...base,
      };
    }

    if (eventKey !== undefined) {
      const expectedId = curationOverlayId({
        scopeId: invalidation.scopeId,
        anchorKey: invalidation.anchorKey,
        kind: "restore",
        eventKey,
      });
      const existing = this.recordsList.find((record) => record.id === expectedId);
      if (existing) {
        const existingFingerprint = overlayFingerprint({
          scopeId: existing.scopeId,
          anchorKey: existing.anchorKey,
          kind: existing.kind,
          targetId: existing.targetId,
          principalId: existing.principalId,
          eventKey: existing.eventKey,
          reason: existing.reason,
          restoresOverlayId: existing.restoresOverlayId,
        });
        const expectedFingerprint = overlayFingerprint({
          scopeId: invalidation.scopeId,
          anchorKey: invalidation.anchorKey,
          kind: "restore",
          targetId,
          principalId,
          eventKey,
          reason,
          restoresOverlayId: invalidation.id,
        });
        if (
          existing.kind !== "restore" ||
          existing.restoresOverlayId !== invalidation.id ||
          existingFingerprint !== expectedFingerprint
        ) {
          return {
            status: "rejected",
            duplicate: false,
            reason: "payload_conflict",
            overlayId: invalidation.id,
            targetId,
            causalChain: [...existing.causalChain],
            history,
            ...base,
          };
        }
        const nextHistory = this.historyForAnchor(anchor);
        return {
          status: "duplicate",
          duplicate: true,
          record: cloneOverlayRecord(existing),
          restoredOverlayId: invalidation.id,
          restoredOverlay: cloneOverlayRecord(invalidation),
          targetId: existing.targetId,
          causalChain: [...existing.causalChain],
          history: nextHistory,
          tombstoned: false,
          ...base,
        };
      }
    }

    const restoredIds = restoredIdsOf(history);
    if (restoredIds.has(invalidation.id)) {
      return {
        status: "rejected",
        duplicate: false,
        reason: "already_restored",
        overlayId: invalidation.id,
        targetId: invalidation.targetId,
        causalChain: [...invalidation.causalChain],
        history,
        ...base,
      };
    }

    const restorePayloadTarget: NormalizedTarget = {
      scopeId: invalidation.scopeId,
      targetId,
      targetType: invalidation.targetType,
      contentHash: invalidation.contentHash,
      ...(invalidation.claimKey !== undefined
        ? { claimKey: invalidation.claimKey }
        : {}),
      ...(invalidation.valueKey !== undefined
        ? { valueKey: invalidation.valueKey }
        : {}),
      ...(invalidation.claimValueKey !== undefined
        ? { claimValueKey: invalidation.claimValueKey }
        : {}),
    };
    const record = this.buildOrReuse({
      kind: "restore",
      target: restorePayloadTarget,
      principalId,
      recordedAt,
      ...(eventKey !== undefined ? { eventKey } : {}),
      ...(reason !== undefined ? { reason } : {}),
      restoresOverlayId: invalidation.id,
      causalParentId: invalidation.id,
    });
    const nextHistory = this.historyForAnchor(anchor);
    return {
      status: "restored",
      duplicate: false,
      record,
      restoredOverlayId: invalidation.id,
      restoredOverlay: cloneOverlayRecord(invalidation),
      targetId: record.targetId,
      causalChain: [...record.causalChain],
      history: nextHistory,
      tombstoned: false,
      ...base,
    };
  }

  /**
   * Project one current record through all matching overlays. Matching uses the
   * content-hash + claim-key anchor, so a reindexed/reprocessed record with a
   * new target id still receives its overlay.
   */
  resolveRecord(
    record: CurationRecordDescriptor,
    options: CurationTombstoneCheckOptions = {},
  ): CurationProjection {
    const target = normalizeTargetDescriptor(record, "record");
    const anchor = anchorFromNormalized(target);
    const anchorKey = curationAnchorKey(anchor);
    const history = this.recordsList
      .filter(
        (entry) =>
          entry.scopeId === target.scopeId &&
          entry.targetType === target.targetType &&
          entry.anchorKey === anchorKey,
      )
      .sort((a, b) => a.sequence - b.sequence)
      .map(cloneOverlayRecord);
    const restoredIds = restoredIdsOf(history);
    let activeEdit: CurationOverlayRecord | undefined;
    const activeInvalidations: CurationOverlayRecord[] = [];
    let lastRestore: CurationOverlayRecord | undefined;
    for (const entry of history) {
      if (entry.kind === "soft_edit") activeEdit = entry;
      if (entry.kind === "restore") lastRestore = entry;
      if (entry.kind === "soft_invalidate" && !restoredIds.has(entry.id)) {
        activeInvalidations.push(entry);
      }
    }
    const activeInvalidation = activeInvalidations[activeInvalidations.length - 1];
    const probe: CurationTombstoneProbe = {
      scopeId: target.scopeId,
      targetIds: uniqueStrings([target.targetId, ...history.map((entry) => entry.targetId)]),
      contentHash: target.contentHash,
      ...(target.claimKey !== undefined ? { claimKey: target.claimKey } : {}),
      ...(target.content !== undefined ? { content: target.content } : {}),
      valueHashes: uniqueStrings([
        ...(target.valueKey !== undefined ? [target.valueKey] : []),
        ...history.flatMap((entry) =>
          entry.valueKey !== undefined ? [entry.valueKey] : [],
        ),
        ...(target.content !== undefined
          ? [normalizeValueKey(target.content)]
          : []),
      ]),
      claimValueHashes: uniqueStrings([
        ...(target.claimValueKey !== undefined ? [target.claimValueKey] : []),
        ...history.flatMap((entry) =>
          entry.claimValueKey !== undefined ? [entry.claimValueKey] : [],
        ),
        ...(target.content !== undefined && target.claimKey !== undefined
          ? [normalizeClaimValueKey(target.claimKey, target.content)]
          : []),
      ]),
    };
    const tombstone = this.findTombstoneMatch(probe, options);
    const hiddenByOverlay = activeInvalidation !== undefined;
    const tombstoned = tombstone !== undefined;
    const visible = !hiddenByOverlay && !tombstoned;
    return {
      scopeId: target.scopeId,
      targetId: target.targetId,
      targetType: target.targetType,
      ...(target.claimKey !== undefined ? { claimKey: target.claimKey } : {}),
      contentHash: target.contentHash,
      anchorKey,
      visible,
      hiddenByOverlay,
      tombstoned,
      ...(tombstone !== undefined ? { tombstone } : {}),
      ...(activeEdit?.displayText !== undefined
        ? {
            displayText: activeEdit.displayText,
            annotation: activeEdit.annotation ?? activeEdit.displayText,
          }
        : {}),
      ...(activeEdit?.originalQuote !== undefined
        ? {
            originalQuote: activeEdit.originalQuote,
            originalQuoteHash:
              activeEdit.originalQuoteHash ?? sha256Hex(activeEdit.originalQuote),
            verbatimQuotePreserved: true as const,
          }
        : {}),
      ...(visible
        ? {
            displayContent: activeEdit?.displayText ?? target.content,
          }
        : {}),
      ...(target.content !== undefined
        ? { verbatimContent: target.content }
        : {}),
      originalContentHash: target.contentHash,
      ...(activeEdit !== undefined ? { activeEditOverlayId: activeEdit.id } : {}),
      ...(activeInvalidation !== undefined
        ? { activeInvalidationOverlayId: activeInvalidation.id }
        : {}),
      ...(lastRestore !== undefined
        ? { lastRestoreOverlayId: lastRestore.id }
        : {}),
      causalChain: history.map((entry) => entry.id),
      history,
      standingChanged: false,
      evidenceMutated: false,
      policyMutated: false,
    };
  }

  /** Project a batch of records in input order. */
  resolveRecords(
    records: readonly CurationRecordDescriptor[],
    options: CurationTombstoneCheckOptions = {},
  ): CurationProjection[] {
    return records.map((record) => this.resolveRecord(record, options));
  }

  /** Default recall view: visible projections only, in input order. */
  filterDefaultRecall(
    records: readonly CurationRecordDescriptor[],
    options: CurationTombstoneCheckOptions = {},
  ): CurationProjection[] {
    return this.resolveRecords(records, options).filter((projection) => projection.visible);
  }

  /**
   * Verify overlays survive a reindex/reprocess pass by matching current
   * records through content-hash + claim-key anchors even when ids change.
   */
  reprocess(records: readonly CurationRecordDescriptor[]): CurationReprocessResult {
    const normalized = records.map((record) =>
      normalizeTargetDescriptor(record, "reprocess"),
    );
    const preserved: CurationReprocessMatch[] = [];
    const unmatched = new Set<string>();
    for (const entry of this.recordsList) {
      const match = normalized.find(
        (target) =>
          target.scopeId === entry.scopeId &&
          target.targetType === entry.targetType &&
          curationAnchorKey(anchorFromNormalized(target)) === entry.anchorKey,
      );
      if (!match) {
        unmatched.add(entry.id);
        continue;
      }
      preserved.push({
        overlayId: entry.id,
        kind: entry.kind,
        originalTargetId: entry.targetId,
        currentTargetId: match.targetId,
        matchedBy:
          match.targetId === entry.targetId
            ? "same_target_id"
            : "content_hash_and_claim_key",
      });
    }
    return {
      preserved,
      unmatchedOverlayIds: [...unmatched].sort(),
      projections: normalized.map((record) =>
        this.resolveRecord(record as CurationRecordDescriptor),
      ),
    };
  }

  snapshot(): CurationOverlaySnapshot {
    const records = this.recordsList.map(cloneOverlayRecord);
    const tombstones = this.tombstonesList.map(cloneTombstoneRecord);
    const payload = {
      schema: CURATION_OVERLAY_SCHEMA,
      records,
      tombstones,
    };
    return {
      ...payload,
      digest: sha256Hex(canonicalize(payload)),
    };
  }

  static fromSnapshot(
    snapshot: CurationOverlaySnapshot,
    options: Omit<CurationOverlayLedgerOptions, "tombstones"> = {},
  ): CurationOverlayLedger {
    if (!isRecord(snapshot)) {
      throw new TypeError("p65-curation-overlay: overlay snapshot must be an object");
    }
    const raw = snapshot as unknown as Record<string, unknown>;
    if (raw.schema !== CURATION_OVERLAY_SCHEMA) {
      throw new Error(
        `p65-curation-overlay: unsupported overlay snapshot schema ${JSON.stringify(raw.schema)}`,
      );
    }
    if (!Array.isArray(raw.records) || !Array.isArray(raw.tombstones)) {
      throw new Error("p65-curation-overlay: malformed overlay snapshot");
    }
    const records = raw.records as CurationOverlayRecord[];
    const tombstones = raw.tombstones as CurationTombstoneRecord[];
    const payload = {
      schema: CURATION_OVERLAY_SCHEMA,
      records,
      tombstones,
    };
    const expected = sha256Hex(canonicalize(payload));
    if (raw.digest !== expected) {
      throw new Error("p65-curation-overlay: overlay snapshot digest mismatch");
    }
    return CurationOverlayLedger.fromRecords(records, {
      ...options,
      tombstones,
    });
  }

  static fromRecords(
    records: readonly CurationOverlayRecord[],
    options: CurationOverlayLedgerOptions = {},
  ): CurationOverlayLedger {
    const ledger = new CurationOverlayLedger(options);
    const ordered = [...records].sort(
      (left, right) =>
        left.sequence - right.sequence ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
    for (const record of ordered) {
      if (!isRecord(record) || record.schema !== CURATION_OVERLAY_SCHEMA) {
        throw new Error("p65-curation-overlay: malformed overlay record");
      }
      ledger.recordsList.push(cloneOverlayRecord(record));
      if (record.sequence >= ledger.nextSequence) {
        ledger.nextSequence = record.sequence + 1;
      }
    }
    return ledger;
  }
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}
