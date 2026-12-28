/**
 * Wave 95 — governance feedback persists content-free audit and review-only
 * `outdated` handoff through the existing q54 disposition and p65 feedback
 * ledger. Feedback never changes belief standing, approves a belief or teaches
 * a global rule; only `outdated` opens a review item.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";
import {
  feedbackDisposition,
  isFeedbackKind,
  type FeedbackKind,
} from "./q54-feedback.ts";

export type GovernanceFeedbackKind = FeedbackKind;

export interface GovernanceFeedbackInput {
  scopeId: string;
  targetId: string;
  kind: GovernanceFeedbackKind;
  note?: string;
}

export interface GovernanceFeedbackResult {
  recorded: true;
  standingChanged: false;
  reviewOpened: boolean;
  reviewId?: string;
}

/** Existing audit type used for scoped continuity/governance feedback. */
export const GOVERNANCE_FEEDBACK_AUDIT_ENTRY = "continuity.feedback" as const;

/**
 * Record one scoped feedback signal and an idempotent-friendly audit entry.
 *
 * The note is never persisted raw: its digest contributes to the audit
 * payload hash. The stored p65 feedback event carries only scope, target,
 * principal, kind and timing. A unique per-scope event key lets repeated
 * `used` ratings accumulate as feedback without elevating standing or
 * creating approvals.
 */
export function recordGovernanceFeedback(
  engine: CortexEngine,
  input: GovernanceFeedbackInput,
  signer: PrincipalKeypair,
): GovernanceFeedbackResult {
  const { scopeId, targetId, kind } = input;
  if (!isFeedbackKind(kind)) {
    throw new TypeError(`Unknown governance feedback kind: ${String(kind)}`);
  }
  if (typeof scopeId !== "string" || scopeId.trim().length === 0) {
    throw new TypeError("governance feedback requires a non-empty scopeId");
  }
  if (typeof targetId !== "string" || targetId.trim().length === 0) {
    throw new TypeError("governance feedback requires a non-empty targetId");
  }
  if (input.note !== undefined && typeof input.note !== "string") {
    throw new TypeError("governance feedback note must be a string");
  }
  const principalId = signer.principalId;
  if (typeof principalId !== "string" || principalId.trim().length === 0) {
    throw new TypeError("governance feedback requires a signing principal");
  }

  // Fail closed on unregistered/forged callers, missing scopes, unauthorized
  // principals and cross-scope target references before any write.
  const principal = engine.getPrincipal(principalId);
  if (principal === undefined) {
    throw new CortexError("principal.not_registered", `principal ${principalId} must be registered`);
  }
  if (principal.publicKeyPem !== signer.publicKeyPem) {
    throw new CortexError("principal.key_mismatch", "signer public key does not match registry");
  }
  const scope = engine.getScope(scopeId);
  if (scope === undefined) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`);
  }
  const ownerPrincipalId = principal.ownerPrincipalId ?? principalId;
  const ownerAuthorized =
    scope.createdBy === principalId ||
    scope.createdBy === ownerPrincipalId ||
    scope.createdBy === "system";
  const grantAuthorized = (() => {
    try {
      return engine.hasContinuityGrant(scopeId, principalId);
    } catch {
      return false;
    }
  })();
  if (!ownerAuthorized && !grantAuthorized) {
    throw new CortexError("feedback.unauthorized", "principal is not authorized for scope");
  }
  const target = engine.getBelief(targetId) ?? engine.getEvidence(targetId);
  if (target !== undefined && target.scopeId !== scopeId) {
    throw new CortexError("feedback.scope_mismatch", "feedback target belongs to another scope");
  }

  const disposition = feedbackDisposition(kind);
  const recordedAt = engine.now();
  const noteDigest =
    input.note !== undefined ? sha256Hex(input.note) : undefined;
  const payloadHash = sha256Hex(
    canonicalize({
      scopeId,
      targetId,
      kind,
      principalId,
      recordedAt,
      ...(noteDigest !== undefined ? { noteDigest } : {}),
    }),
  );

  const outcome = engine.writeGateway.transaction(() => {
    const state = engine.getPresentationFeedbackState(scopeId);
    const eventKey = `p95:${kind}:${state.entries.length + 1}`;
    const result = engine.recordPresentationFeedback({
      scopeId,
      targetId,
      principalId,
      eventKey,
      kind,
      recordedAt,
    });
    if (result.status === "rejected") {
      throw new Error(
        `governance feedback rejected: ${result.reason}`,
      );
    }
    const reviewId = result.review?.reviewId;
    engine.writeGateway.appendAudit(signer, {
      scopeId,
      entryType: GOVERNANCE_FEEDBACK_AUDIT_ENTRY,
      targetId,
      payloadHash,
      metadata: {
        kind,
        principalId,
        feedbackKey: result.key,
        reviewOpened: disposition.opensReview && reviewId !== undefined,
        ...(reviewId !== undefined ? { reviewId } : {}),
      },
      createdAt: recordedAt,
    });
    return { result, reviewId };
  });

  const reviewOpened =
    disposition.opensReview && outcome.reviewId !== undefined;
  return {
    recorded: true,
    standingChanged: false,
    reviewOpened,
    ...(reviewOpened ? { reviewId: outcome.reviewId as string } : {}),
  };
}
