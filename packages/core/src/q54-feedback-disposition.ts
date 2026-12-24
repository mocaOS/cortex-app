/**
 * Wave 54 §6.1 — review-only feedback disposition over the continuity contract.
 *
 * `q54-feedback.ts` owns the pure disposition table and scoped ledger. This
 * module adapts wire-level `ContinuityFeedbackEvent`/`ContinuityFeedbackResult`
 * values (camelCase `cortex/continuity@1`) to that ledger without changing
 * authority:
 *
 *  - `used`, `known`, `irrelevant`, `outdated` are accepted as scoped,
 *    idempotent events;
 *  - `outdated` opens exactly one review and is review-only;
 *  - feedback never changes standing, authorizes a decision or teaches a
 *    global rule;
 *  - duplicate delivery returns the original acknowledgment while a changed
 *    payload under the same key is rejected without touching the ledger;
 *  - the same key in another scope is independent.
 *
 * Pure: no clock, storage, transport or caller-input mutation.
 */

import {
  continuityFeedbackKey,
  type ContinuityFeedbackEvent,
  type ContinuityFeedbackKind,
  type ContinuityFeedbackResult,
} from "./continuity-contract.ts";
import {
  FEEDBACK_KINDS,
  feedbackDisposition,
  recordFeedbackEvent,
  type FeedbackDisposition,
  type FeedbackEvent,
  type FeedbackKind,
  type FeedbackLedger,
  type FeedbackRecordOutcome,
} from "./q54-feedback.ts";

/** Runtime guard mirroring the contract's four accepted feedback kinds. */
export function isContinuityFeedbackKind(
  value: unknown,
): value is ContinuityFeedbackKind {
  return (
    typeof value === "string" &&
    (FEEDBACK_KINDS as readonly string[]).includes(value)
  );
}

/** Shared review-only disposition row for a continuity feedback kind. */
export function continuityFeedbackDisposition(
  kind: ContinuityFeedbackKind,
): FeedbackDisposition {
  if (!isContinuityFeedbackKind(kind)) {
    throw new TypeError(`Unknown continuity feedback kind: ${String(kind)}`);
  }
  return feedbackDisposition(kind as FeedbackKind);
}

/**
 * Map a scoped continuity feedback event onto the q54 ledger event shape.
 *
 * The wire idempotency key (scope, session, turn, issuer, kind) becomes the
 * ledger `eventId`; the target reference becomes the decision revision
 * identity without copying any conclusion.
 */
export function feedbackEventFromContinuity(
  event: ContinuityFeedbackEvent,
): FeedbackEvent {
  return {
    eventId: continuityFeedbackKey(event),
    scopeId: event.scopeId,
    sessionId: event.sessionId,
    decisionId: event.target.beliefId ?? event.target.evidenceId,
    decisionRevision: event.target.contentHash,
    // The ledger fingerprint covers recipientId; carrying the target evidence
    // id there keeps a changed target under the same key a payload conflict.
    recipientId: event.target.evidenceId,
    actor: event.issuer,
    recordedAt: event.createdAt,
    kind: event.kind as FeedbackKind,
  };
}

/** Record one continuity feedback event into a pure ledger. */
export function recordContinuityFeedback(
  ledger: FeedbackLedger,
  event: ContinuityFeedbackEvent,
): FeedbackRecordOutcome {
  return recordFeedbackEvent(ledger, feedbackEventFromContinuity(event));
}

export interface ContinuityFeedbackDisposition {
  key: string;
  kind: ContinuityFeedbackKind;
  duplicate: boolean;
  reviewOpened: boolean;
  reviewId?: string;
  /** True only for an `outdated` report whose review opened. */
  reviewOnly: boolean;
  standingChanged: false;
  decisionAuthorized: false;
  globalRuleTaught: false;
  /** False when a transport result is inconsistent with the frozen rule. */
  accepted: boolean;
}

/**
 * Dispose a transport feedback result. `outdated` alone opens a review; all
 * three authority fields remain literal `false`. A result whose kind or review
 * flag disagrees with the rule is marked `accepted: false` (fail closed)
 * rather than granting authority.
 */
export function disposeContinuityFeedbackResult(
  kind: ContinuityFeedbackKind,
  result: ContinuityFeedbackResult,
): ContinuityFeedbackDisposition {
  if (!isContinuityFeedbackKind(kind)) {
    throw new TypeError(`Unknown continuity feedback kind: ${String(kind)}`);
  }
  const outdated = kind === "outdated";
  const consistent =
    result.kind === kind &&
    result.standingChanged === false &&
    (outdated ? result.reviewOpened : !result.reviewOpened);
  return {
    key: result.key,
    kind,
    duplicate: result.duplicate,
    reviewOpened: result.reviewOpened,
    ...(result.reviewId !== undefined ? { reviewId: result.reviewId } : {}),
    reviewOnly: outdated && result.reviewOpened,
    standingChanged: false,
    decisionAuthorized: false,
    globalRuleTaught: false,
    accepted: consistent,
  };
}
