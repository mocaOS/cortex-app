/**
 * Wave 54 §6.1 — pure warning deduplication and feedback disposition.
 *
 * Contracts pinned here (specification §6.1):
 *
 * 1. Before a consequential action, at most one sourced warning is surfaced
 *    per decision revision and action in a session. A new decision revision
 *    (or action, session or scope) is visible again after an earlier
 *    dismissal. A warning cannot rest solely on the session's own unapproved
 *    assertion. Unsafe guidance is withheld even when the warning display is
 *    deduplicated or unsourced, and no action is executed.
 *
 * 2. Feedback events accept `used`, `known`, `irrelevant` and `outdated` as
 *    scoped, idempotent events. `outdated` opens a review and is review-only.
 *    Feedback never changes standing, authorizes a decision or teaches a
 *    global rule.
 *
 * Everything is pure and deterministic: no clock, storage, transport or
 * mutation of caller inputs. Timestamps are caller-supplied UTC milliseconds.
 * All inputs and outputs are plain JSON-serializable values.
 */

// ---------------------------------------------------------------------------
// Part 1 — Warning deduplication
// ---------------------------------------------------------------------------

/** Decision lifecycle after revalidation, before a consequential action. */
export type WarningDecisionState =
  | "active"
  | "superseded"
  | "withdrawn"
  | "revoked"
  | "unknown";

/** Freshness of the compiled skill or guidance checked before the action. */
export type SkillFreshness = "fresh" | "stale" | "unknown";

/**
 * A source that can justify surfacing a warning. A decision-bearing source is
 * eligible when it is approved or when it is not merely the session's own
 * assertion, and when it matches the candidate's scope, decision and revision.
 */
export interface WarningSource {
  scopeId: string;
  decisionId: string;
  decisionRevision: string;
  evidenceId: string;
  contentHash?: string;
  quote?: string;
  /** True when the source rests on an accepted or approved record. */
  approved: boolean;
  /** True when the source is only the current session's assertion. */
  selfAsserted: boolean;
}

/** Candidate warning evaluated immediately before a consequential action. */
export interface WarningCandidate {
  scopeId: string;
  sessionId: string;
  decisionId: string;
  decisionRevision: string;
  action: string;
  decisionState: WarningDecisionState;
  skillFreshness: SkillFreshness;
  /** Decision revision the current compiled guidance was built from. */
  guidanceRevision: string;
  sources: readonly WarningSource[];
}

/** Identity of one warning display slot: scope, session, revision and action. */
export interface WarningDedupKey {
  scopeId: string;
  sessionId: string;
  decisionId: string;
  decisionRevision: string;
  action: string;
}

/** Stable key for the at-most-once warning display slot. */
export function warningDedupKey(key: WarningDedupKey): string {
  return JSON.stringify([
    key.scopeId,
    key.sessionId,
    key.decisionId,
    key.decisionRevision,
    key.action,
  ]);
}

/** Why the candidate's guidance is unsafe, or `none` when it is fresh. */
export type WarningCondition =
  | "none"
  | "decision_not_current"
  | "decision_revision_changed"
  | "skill_not_fresh";

/** Why a warning is not displayed, or `none` when it is displayed. */
export type WarningSuppression =
  | "none"
  | "duplicate_revision_and_action"
  | "unapproved_self_assertion_only"
  | "unsourced";

export interface WarningCheckInput {
  candidate: WarningCandidate;
  /**
   * Warning keys already displayed or dismissed in this session. Accepts
   * `warningDedupKey` strings or plain key objects.
   */
  seen?: readonly (string | WarningDedupKey)[];
}

export interface WarningDecision {
  /** This candidate's deduplication slot. */
  key: string;
  condition: WarningCondition;
  /** True exactly when the warning should be shown now. */
  display: boolean;
  suppression: WarningSuppression;
  /**
   * True whenever the guidance is unsafe, independent of whether the warning
   * is displayed, deduplicated or unsourced.
   */
  withholdGuidance: boolean;
  /** No action execution is ever implied by a warning decision. */
  actionExecuted: false;
  /** Eligible sources supporting the warning (empty when not unsafe). */
  sources: readonly WarningSource[];
}

function matchesCandidate(
  source: WarningSource,
  candidate: WarningCandidate,
): boolean {
  return (
    source.scopeId === candidate.scopeId &&
    source.decisionId === candidate.decisionId &&
    source.decisionRevision === candidate.decisionRevision &&
    source.evidenceId.trim().length > 0
  );
}

function isEligibleSource(
  source: WarningSource,
  candidate: WarningCandidate,
): boolean {
  if (!matchesCandidate(source, candidate)) return false;
  return source.approved || !source.selfAsserted;
}

function unsafeCondition(candidate: WarningCandidate): WarningCondition {
  // A non-active decision controls even when the compiled skill claims fresh.
  if (candidate.decisionState !== "active") return "decision_not_current";
  // The decision moved past the revision the guidance was compiled from.
  if (candidate.guidanceRevision !== candidate.decisionRevision) {
    return "decision_revision_changed";
  }
  if (candidate.skillFreshness !== "fresh") return "skill_not_fresh";
  return "none";
}

/**
 * Evaluates one consequential-action warning against the session's already
 * displayed/dismissed keys.
 *
 * - Safe guidance (active decision, matching revision, fresh skill) returns
 *   `condition: "none"`, no display and `withholdGuidance: false`.
 * - Unsafe guidance always sets `withholdGuidance: true`, even when the
 *   warning display is suppressed by deduplication or lacks an eligible
 *   source.
 * - An unsafe candidate whose only matching source is the session's own
 *   unapproved assertion is suppressed as `unapproved_self_assertion_only`;
 *   another party's assertion or an approved source is sufficient.
 * - A previously displayed/dismissed key suppresses only the same scope,
 *   session, decision revision and action. A new decision revision, action,
 *   session or scope displays again.
 */
export function evaluateWarning(input: WarningCheckInput): WarningDecision {
  const { candidate } = input;
  const key = warningDedupKey({
    scopeId: candidate.scopeId,
    sessionId: candidate.sessionId,
    decisionId: candidate.decisionId,
    decisionRevision: candidate.decisionRevision,
    action: candidate.action,
  });
  const condition = unsafeCondition(candidate);

  if (condition === "none") {
    return {
      key,
      condition,
      display: false,
      suppression: "none",
      withholdGuidance: false,
      actionExecuted: false,
      sources: [],
    };
  }

  const eligible = candidate.sources.filter((source) =>
    isEligibleSource(source, candidate),
  );

  if (eligible.length === 0) {
    const hasRejectedSelfAssertion = candidate.sources.some(
      (source) =>
        matchesCandidate(source, candidate) &&
        source.selfAsserted &&
        !source.approved,
    );
    return {
      key,
      condition,
      display: false,
      suppression: hasRejectedSelfAssertion
        ? "unapproved_self_assertion_only"
        : "unsourced",
      withholdGuidance: true,
      actionExecuted: false,
      sources: [],
    };
  }

  const seenKeys = new Set(
    (input.seen ?? []).map((entry) =>
      typeof entry === "string" ? entry : warningDedupKey(entry),
    ),
  );
  if (seenKeys.has(key)) {
    return {
      key,
      condition,
      display: false,
      suppression: "duplicate_revision_and_action",
      withholdGuidance: true,
      actionExecuted: false,
      sources: eligible,
    };
  }

  return {
    key,
    condition,
    display: true,
    suppression: "none",
    withholdGuidance: true,
    actionExecuted: false,
    sources: eligible,
  };
}

// ---------------------------------------------------------------------------
// Part 2 — Feedback disposition
// ---------------------------------------------------------------------------

export const FEEDBACK_KINDS = [
  "used",
  "known",
  "irrelevant",
  "outdated",
] as const;

export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

/**
 * Disposition of one feedback kind. The three `false` authority fields are
 * literal: feedback never changes standing, authorizes a decision or teaches a
 * global rule. `outdated` alone opens a review, and that review is its entire
 * effect.
 */
export interface FeedbackDisposition {
  kind: FeedbackKind;
  accepted: true;
  opensReview: boolean;
  reviewOnly: boolean;
  standingChanged: false;
  decisionAuthorized: false;
  globalRuleTaught: false;
}

function freezeDisposition(
  kind: FeedbackKind,
  opensReview: boolean,
): FeedbackDisposition {
  return Object.freeze({
    kind,
    accepted: true as const,
    opensReview,
    reviewOnly: opensReview,
    standingChanged: false as const,
    decisionAuthorized: false as const,
    globalRuleTaught: false as const,
  });
}

/** Static disposition table for the four accepted feedback kinds. */
export const FEEDBACK_DISPOSITIONS: Readonly<
  Record<FeedbackKind, FeedbackDisposition>
> = Object.freeze({
  used: freezeDisposition("used", false),
  known: freezeDisposition("known", false),
  irrelevant: freezeDisposition("irrelevant", false),
  outdated: freezeDisposition("outdated", true),
});

export function isFeedbackKind(value: unknown): value is FeedbackKind {
  return (
    typeof value === "string" &&
    (FEEDBACK_KINDS as readonly string[]).includes(value)
  );
}

/** Returns the frozen disposition row for a feedback kind. */
export function feedbackDisposition(kind: FeedbackKind): FeedbackDisposition {
  if (!isFeedbackKind(kind)) {
    throw new TypeError(`Unknown feedback kind: ${String(kind)}`);
  }
  return FEEDBACK_DISPOSITIONS[kind];
}

/** Scoped feedback event accepted by the pure ledger. */
export interface FeedbackEvent {
  /** Caller-issued idempotency key, unique within a scope. */
  eventId: string;
  scopeId: string;
  sessionId: string;
  /** Optional recipient whose session recorded the feedback. */
  recipientId?: string;
  decisionId: string;
  decisionRevision: string;
  /** Principal that reported the feedback. */
  actor: string;
  /** UTC milliseconds. */
  recordedAt: number;
  kind: FeedbackKind;
}

export interface FeedbackKey {
  scopeId: string;
  eventId: string;
}

/** Idempotency key: event id scoped to exactly one scope. */
export function feedbackEventKey(key: FeedbackKey): string {
  return JSON.stringify([key.scopeId, key.eventId]);
}

/**
 * Canonical content fingerprint for conflict detection on a reused key.
 * Property order in the caller's object does not affect the fingerprint.
 */
export function feedbackEventFingerprint(event: FeedbackEvent): string {
  return JSON.stringify([
    event.scopeId,
    event.eventId,
    event.sessionId,
    event.recipientId ?? null,
    event.decisionId,
    event.decisionRevision,
    event.actor,
    event.recordedAt,
    event.kind,
  ]);
}

/** Review-only artifact opened by an accepted `outdated` report. */
export interface FeedbackReview {
  scopeId: string;
  decisionId: string;
  decisionRevision: string;
  sourceEventId: string;
  reason: "outdated_report";
  status: "open";
  reviewOnly: true;
}

/** Stored acknowledgement for an accepted feedback event. */
export interface FeedbackEntry {
  key: string;
  fingerprint: string;
  event: FeedbackEvent;
  disposition: FeedbackDisposition;
  review?: FeedbackReview;
}

/** Pure immutable ledger state; plain JSON-serializable array of entries. */
export interface FeedbackLedger {
  readonly entries: readonly FeedbackEntry[];
}

export function emptyFeedbackLedger(): FeedbackLedger {
  return { entries: [] };
}

export type FeedbackRejectionReason =
  | "payload_conflict"
  | "unknown_feedback_kind";

export interface FeedbackAcceptedOutcome {
  status: "accepted";
  duplicate: false;
  key: string;
  event: FeedbackEvent;
  disposition: FeedbackDisposition;
  review?: FeedbackReview;
  ledger: FeedbackLedger;
}

export interface FeedbackDuplicateOutcome {
  status: "duplicate";
  duplicate: true;
  key: string;
  /** Original stored event and acknowledgement. */
  event: FeedbackEvent;
  disposition: FeedbackDisposition;
  review?: FeedbackReview;
  /** Unchanged ledger (same entries as the input ledger). */
  ledger: FeedbackLedger;
}

export interface FeedbackRejectedOutcome {
  status: "rejected";
  duplicate: false;
  reason: FeedbackRejectionReason;
  key: string;
  /** Incoming event that was rejected. */
  event: FeedbackEvent;
  /** Unchanged ledger (same entries as the input ledger). */
  ledger: FeedbackLedger;
}

export type FeedbackRecordOutcome =
  | FeedbackAcceptedOutcome
  | FeedbackDuplicateOutcome
  | FeedbackRejectedOutcome;

function buildReview(event: FeedbackEvent): FeedbackReview {
  return {
    scopeId: event.scopeId,
    decisionId: event.decisionId,
    decisionRevision: event.decisionRevision,
    sourceEventId: event.eventId,
    reason: "outdated_report",
    status: "open",
    reviewOnly: true,
  };
}

/**
 * Records one scoped feedback event into a pure ledger.
 *
 * - A new `(scopeId, eventId)` is accepted with its table disposition; an
 *   `outdated` event also opens one review-only review.
 * - The same key with identical content returns the original acknowledgement
 *   without adding an entry or reopening a review.
 * - The same key with different content is rejected as `payload_conflict`.
 * - The same `eventId` in another scope is independent.
 * - An unknown runtime kind is rejected without changing the ledger.
 *
 * The input ledger and event are never mutated.
 */
export function recordFeedbackEvent(
  ledger: FeedbackLedger,
  event: FeedbackEvent,
): FeedbackRecordOutcome {
  const key = feedbackEventKey({
    scopeId: event.scopeId,
    eventId: event.eventId,
  });
  const fingerprint = feedbackEventFingerprint(event);
  const existing = ledger.entries.find((entry) => entry.key === key);

  if (existing) {
    if (existing.fingerprint === fingerprint) {
      return {
        status: "duplicate",
        duplicate: true,
        key,
        event: existing.event,
        disposition: existing.disposition,
        ...(existing.review ? { review: existing.review } : {}),
        ledger,
      };
    }
    return {
      status: "rejected",
      duplicate: false,
      reason: "payload_conflict",
      key,
      event,
      ledger,
    };
  }

  if (!isFeedbackKind(event.kind)) {
    return {
      status: "rejected",
      duplicate: false,
      reason: "unknown_feedback_kind",
      key,
      event,
      ledger,
    };
  }

  const disposition = feedbackDisposition(event.kind);
  const review = disposition.opensReview ? buildReview(event) : undefined;
  const entry: FeedbackEntry = {
    key,
    fingerprint,
    event,
    disposition,
    ...(review ? { review } : {}),
  };
  const nextLedger: FeedbackLedger = {
    entries: [...ledger.entries, entry],
  };

  return {
    status: "accepted",
    duplicate: false,
    key,
    event,
    disposition,
    ...(review ? { review } : {}),
    ledger: nextLedger,
  };
}
