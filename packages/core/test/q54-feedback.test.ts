/**
 * Wave 54 §6.1 — pure warning deduplication and feedback disposition.
 *
 * Pins the frozen contract:
 *   - one sourced warning per decision revision and action in a session;
 *   - a new revision (and a new action, session or scope) is visible after an
 *     earlier dismissal;
 *   - a warning resting solely on the session's own unapproved assertion is
 *     suppressed, while unsafe guidance stays withheld even when display is
 *     suppressed and no action executes;
 *   - `used`, `known`, `irrelevant` and `outdated` feedback are scoped,
 *     idempotent events; `outdated` opens a review-only review; no feedback
 *     changes standing, authorizes a decision or teaches a global rule.
 */

import { describe, expect, test } from "bun:test";

import {
  emptyFeedbackLedger,
  evaluateWarning,
  FEEDBACK_DISPOSITIONS,
  FEEDBACK_KINDS,
  feedbackDisposition,
  feedbackEventFingerprint,
  feedbackEventKey,
  isFeedbackKind,
  recordFeedbackEvent,
  warningDedupKey,
  type FeedbackEvent,
  type FeedbackKind,
  type FeedbackLedger,
  type WarningCandidate,
  type WarningCondition,
  type WarningSource,
} from "../src/q54-feedback.ts";

const SCOPE_A = "scope-workshop";
const SCOPE_B = "scope-other";
const SESSION_1 = "session-1";
const SESSION_2 = "session-2";
const DECISION = "decision-workshop-hours";
const REV_1 = "rev-1";
const REV_2 = "rev-2";
const ACTION = "book-workshop";

function source(
  overrides: Partial<WarningSource> = {},
): WarningSource {
  return {
    scopeId: SCOPE_A,
    decisionId: DECISION,
    decisionRevision: REV_1,
    evidenceId: "evidence-grant-1",
    contentHash: "sha256:grant-1",
    quote: "Four hours for project A",
    approved: true,
    selfAsserted: false,
    ...overrides,
  };
}

function candidate(
  overrides: Partial<WarningCandidate> = {},
): WarningCandidate {
  return {
    scopeId: SCOPE_A,
    sessionId: SESSION_1,
    decisionId: DECISION,
    decisionRevision: REV_1,
    action: ACTION,
    decisionState: "active",
    skillFreshness: "fresh",
    guidanceRevision: REV_1,
    sources: [source()],
    ...overrides,
  };
}

function keyOf(overrides: Partial<WarningCandidate> = {}): string {
  const value = candidate(overrides);
  return warningDedupKey({
    scopeId: value.scopeId,
    sessionId: value.sessionId,
    decisionId: value.decisionId,
    decisionRevision: value.decisionRevision,
    action: value.action,
  });
}

// ---------------------------------------------------------------------------
// Warning deduplication
// ---------------------------------------------------------------------------

describe("q54 warning deduplication", () => {
  test("dedup key is stable plain JSON over scope, session, decision revision and action", () => {
    const expected = JSON.stringify([
      SCOPE_A,
      SESSION_1,
      DECISION,
      REV_1,
      ACTION,
    ]);
    expect(keyOf()).toBe(expected);
    expect(
      warningDedupKey({
        scopeId: SCOPE_A,
        sessionId: SESSION_1,
        decisionId: DECISION,
        decisionRevision: REV_1,
        action: ACTION,
      }),
    ).toBe(expected);
    // Discriminating controls: each component changes the key.
    const keys = [
      keyOf({ scopeId: SCOPE_B }),
      keyOf({ sessionId: SESSION_2 }),
      keyOf({ decisionRevision: REV_2 }),
      keyOf({ action: "cancel-workshop" }),
    ];
    expect(new Set([expected, ...keys]).size).toBe(5);
  });

  test("safe fresh guidance emits no warning and does not withhold guidance", () => {
    const result = evaluateWarning({ candidate: candidate() });
    expect(result).toEqual({
      key: keyOf(),
      condition: "none",
      display: false,
      suppression: "none",
      withholdGuidance: false,
      actionExecuted: false,
      sources: [],
    });
  });

  test("new decision revision displays once, then suppresses the same revision+action with guidance still withheld", () => {
    // Guidance compiled from rev-1, but rev-2 is current after revalidation.
    const current = candidate({
      decisionRevision: REV_2,
      guidanceRevision: REV_1,
      sources: [source({ decisionRevision: REV_2, evidenceId: "evidence-grant-2" })],
    });

    const first = evaluateWarning({ candidate: current });
    expect(first.condition).toBe("decision_revision_changed");
    expect(first.display).toBe(true);
    expect(first.suppression).toBe("none");
    expect(first.withholdGuidance).toBe(true);
    expect(first.actionExecuted).toBe(false);
    expect(first.sources.map((entry) => entry.evidenceId)).toEqual([
      "evidence-grant-2",
    ]);

    // Same session, revision and action: warning display is deduplicated.
    const second = evaluateWarning({
      candidate: current,
      seen: [first.key],
    });
    expect(second.key).toBe(first.key);
    expect(second.display).toBe(false);
    expect(second.suppression).toBe("duplicate_revision_and_action");
    // Critical: suppression of display never un-withholds unsafe guidance.
    expect(second.withholdGuidance).toBe(true);
    expect(second.actionExecuted).toBe(false);

    // An earlier dismissal (seen key object rather than string) also dedups.
    const dismissed = evaluateWarning({
      candidate: current,
      seen: [
        {
          scopeId: SCOPE_A,
          sessionId: SESSION_1,
          decisionId: DECISION,
          decisionRevision: REV_2,
          action: ACTION,
        },
      ],
    });
    expect(dismissed.display).toBe(false);
    expect(dismissed.suppression).toBe("duplicate_revision_and_action");
    expect(dismissed.withholdGuidance).toBe(true);
  });

  test("a new decision revision is visible again after an earlier revision was dismissed", () => {
    const rev1 = candidate({ decisionRevision: REV_1, guidanceRevision: REV_1 });
    const dismissedRev1 = evaluateWarning({
      candidate: rev1,
      seen: [keyOf({ decisionRevision: REV_1 })],
    });
    expect(dismissedRev1.display).toBe(false);
    expect(dismissedRev1.withholdGuidance).toBe(false);

    const rev2 = candidate({
      decisionRevision: REV_2,
      guidanceRevision: REV_1,
      sources: [source({ decisionRevision: REV_2 })],
    });
    const afterNewRevision = evaluateWarning({
      candidate: rev2,
      seen: [keyOf({ decisionRevision: REV_1 })],
    });
    expect(afterNewRevision.display).toBe(true);
    expect(afterNewRevision.condition).toBe("decision_revision_changed");
    expect(afterNewRevision.withholdGuidance).toBe(true);
    expect(afterNewRevision.key).not.toBe(keyOf({ decisionRevision: REV_1 }));
  });

  test("new action, session or scope is not suppressed by another slot's dismissal", () => {
    const seen = [keyOf()];
    const withdrawn = candidate({ decisionState: "withdrawn", sources: [source()] });

    const sameSlot = evaluateWarning({ candidate: withdrawn, seen });
    expect(sameSlot.display).toBe(false);
    expect(sameSlot.suppression).toBe("duplicate_revision_and_action");
    expect(sameSlot.withholdGuidance).toBe(true);

    for (const changed of [
      candidate({
        decisionState: "withdrawn",
        action: "cancel-workshop",
      }),
      candidate({ decisionState: "withdrawn", sessionId: SESSION_2 }),
      candidate({
        decisionState: "withdrawn",
        scopeId: SCOPE_B,
        sources: [source({ scopeId: SCOPE_B })],
      }),
    ]) {
      const outcome = evaluateWarning({ candidate: changed, seen });
      expect(outcome.display).toBe(true);
      expect(outcome.withholdGuidance).toBe(true);
    }
  });

  test("unsafe conditions surface sourced warnings and always withhold unsafe guidance", () => {
    const cases: Array<[Partial<WarningCandidate>, WarningCondition]> = [
      [{ decisionState: "withdrawn" }, "decision_not_current"],
      [{ decisionState: "superseded" }, "decision_not_current"],
      [{ decisionState: "revoked" }, "decision_not_current"],
      [{ decisionState: "unknown" }, "decision_not_current"],
      [{ guidanceRevision: "rev-old" }, "decision_revision_changed"],
      [{ skillFreshness: "stale" }, "skill_not_fresh"],
      [{ skillFreshness: "unknown" }, "skill_not_fresh"],
    ];
    for (const [override, expectedCondition] of cases) {
      const outcome = evaluateWarning({ candidate: candidate(override) });
      expect(outcome.condition).toBe(expectedCondition);
      expect(outcome.display).toBe(true);
      expect(outcome.suppression).toBe("none");
      expect(outcome.withholdGuidance).toBe(true);
      expect(outcome.actionExecuted).toBe(false);
      expect(outcome.sources).toHaveLength(1);
    }
  });

  test("no warning rests solely on the session's own unapproved assertion; unsafe guidance is still withheld", () => {
    const selfAsserted = candidate({
      decisionState: "withdrawn",
      sources: [
        source({
          approved: false,
          selfAsserted: true,
          evidenceId: "evidence-session-note",
        }),
      ],
    });
    const unsourcedOutcome = evaluateWarning({ candidate: selfAsserted });
    // Positive control proves the disposition still detects the unsafe state.
    expect(unsourcedOutcome.condition).toBe("decision_not_current");
    expect(unsourcedOutcome.display).toBe(false);
    expect(unsourcedOutcome.suppression).toBe("unapproved_self_assertion_only");
    expect(unsourcedOutcome.withholdGuidance).toBe(true);
    expect(unsourcedOutcome.actionExecuted).toBe(false);
    expect(unsourcedOutcome.sources).toEqual([]);

    // Discriminating controls: an approved self-assertion, or another
    // party's assertion, is eligible.
    const approvedSelf = evaluateWarning({
      candidate: candidate({
        decisionState: "withdrawn",
        sources: [
          source({ approved: true, selfAsserted: true, evidenceId: "approved-note" }),
        ],
      }),
    });
    expect(approvedSelf.display).toBe(true);
    expect(approvedSelf.sources.map((entry) => entry.evidenceId)).toEqual([
      "approved-note",
    ]);

    const otherParty = evaluateWarning({
      candidate: candidate({
        decisionState: "withdrawn",
        sources: [
          source({ approved: false, selfAsserted: false, evidenceId: "peer-note" }),
        ],
      }),
    });
    expect(otherParty.display).toBe(true);
    expect(otherParty.sources.map((entry) => entry.evidenceId)).toEqual([
      "peer-note",
    ]);
  });

  test("sources must match scope, decision and revision and carry a nonempty evidence id", () => {
    const mismatches: WarningSource[] = [
      source({ scopeId: SCOPE_B }),
      source({ decisionId: "other-decision" }),
      source({ decisionRevision: REV_2 }),
      source({ evidenceId: "   " }),
    ];
    const outcome = evaluateWarning({
      candidate: candidate({
        decisionState: "withdrawn",
        sources: mismatches,
      }),
    });
    expect(outcome.condition).toBe("decision_not_current");
    expect(outcome.display).toBe(false);
    expect(outcome.suppression).toBe("unsourced");
    expect(outcome.withholdGuidance).toBe(true);
    expect(outcome.sources).toEqual([]);

    const mixed = evaluateWarning({
      candidate: candidate({
        decisionState: "withdrawn",
        sources: [
          ...mismatches,
          source({ evidenceId: "valid-source" }),
        ],
      }),
    });
    expect(mixed.display).toBe(true);
    expect(mixed.sources.map((entry) => entry.evidenceId)).toEqual([
      "valid-source",
    ]);
  });

  test("evaluation is pure over deeply frozen inputs and serializes as plain JSON", () => {
    const frozenCandidate = candidate({
      decisionState: "withdrawn",
      sources: [source()],
    });
    Object.freeze(frozenCandidate.sources[0]);
    Object.freeze(frozenCandidate.sources);
    Object.freeze(frozenCandidate);

    const outcome = evaluateWarning({ candidate: frozenCandidate });
    expect(outcome.display).toBe(true);
    expect(JSON.parse(JSON.stringify(outcome))).toEqual(outcome);
  });
});

// ---------------------------------------------------------------------------
// Feedback disposition table and ledger
// ---------------------------------------------------------------------------

function feedbackEvent(
  overrides: Partial<FeedbackEvent> = {},
): FeedbackEvent {
  return {
    eventId: "evt-1",
    scopeId: SCOPE_A,
    sessionId: SESSION_1,
    recipientId: "recipient-1",
    decisionId: DECISION,
    decisionRevision: REV_1,
    actor: "principal-alice",
    recordedAt: 1_750_000_000_000,
    kind: "used",
    ...overrides,
  };
}

describe("q54 feedback disposition", () => {
  test("all four kinds are accepted and dispose without any authority change", () => {
    expect([...FEEDBACK_KINDS]).toEqual([
      "used",
      "known",
      "irrelevant",
      "outdated",
    ]);
    for (const kind of FEEDBACK_KINDS) {
      expect(isFeedbackKind(kind)).toBe(true);
      const disposition = feedbackDisposition(kind);
      expect(disposition.kind).toBe(kind);
      expect(disposition.accepted).toBe(true);
      expect(disposition.standingChanged).toBe(false);
      expect(disposition.decisionAuthorized).toBe(false);
      expect(disposition.globalRuleTaught).toBe(false);
      expect(disposition.opensReview).toBe(kind === "outdated");
      expect(disposition.reviewOnly).toBe(kind === "outdated");
      expect(Object.isFrozen(disposition)).toBe(true);
      expect(FEEDBACK_DISPOSITIONS[kind]).toBe(disposition);
    }
    expect(isFeedbackKind("ignored")).toBe(false);
    expect(isFeedbackKind(undefined)).toBe(false);
  });

  test("outdated opens a review-only review; other kinds open none", () => {
    let ledger = emptyFeedbackLedger();
    for (const kind of ["used", "known", "irrelevant"] as const) {
      const outcome = recordFeedbackEvent(
        ledger,
        feedbackEvent({ eventId: `evt-${kind}`, kind }),
      );
      expect(outcome.status).toBe("accepted");
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      expect(outcome.review).toBeUndefined();
      expect(outcome.disposition.opensReview).toBe(false);
      expect(outcome.disposition.standingChanged).toBe(false);
      expect(outcome.disposition.decisionAuthorized).toBe(false);
      expect(outcome.disposition.globalRuleTaught).toBe(false);
      ledger = outcome.ledger;
    }
    expect(ledger.entries).toHaveLength(3);

    const outdated = recordFeedbackEvent(
      ledger,
      feedbackEvent({ eventId: "evt-outdated", kind: "outdated" }),
    );
    expect(outdated.status).toBe("accepted");
    if (outdated.status !== "accepted") throw new Error("expected accepted");
    expect(outdated.disposition.opensReview).toBe(true);
    expect(outdated.disposition.reviewOnly).toBe(true);
    expect(outdated.disposition.standingChanged).toBe(false);
    expect(outdated.disposition.decisionAuthorized).toBe(false);
    expect(outdated.disposition.globalRuleTaught).toBe(false);
    expect(outdated.review).toEqual({
      scopeId: SCOPE_A,
      decisionId: DECISION,
      decisionRevision: REV_1,
      sourceEventId: "evt-outdated",
      reason: "outdated_report",
      status: "open",
      reviewOnly: true,
    });
    expect(outdated.ledger.entries).toHaveLength(4);
    // The ledger state carries only feedback entries, never authority fields.
    expect(Object.keys(outdated.ledger)).toEqual(["entries"]);
    expect(JSON.parse(JSON.stringify(outdated.ledger))).toEqual(
      outdated.ledger,
    );
  });

  test("duplicate delivery returns the original acknowledgment and opens no second review", () => {
    const event = feedbackEvent({ eventId: "evt-outdated", kind: "outdated" });
    const first = recordFeedbackEvent(emptyFeedbackLedger(), event);
    expect(first.status).toBe("accepted");
    if (first.status !== "accepted") throw new Error("expected accepted");

    const duplicate = recordFeedbackEvent(first.ledger, {
      ...event,
    });
    expect(duplicate.status).toBe("duplicate");
    if (duplicate.status !== "duplicate") throw new Error("expected duplicate");
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.event).toEqual(first.event);
    expect(duplicate.disposition).toBe(first.disposition);
    expect(duplicate.review).toEqual(first.review);
    expect(duplicate.ledger).toBe(first.ledger);
    expect(duplicate.ledger.entries).toHaveLength(1);
  });

  test("different payload under the same scoped id is rejected without changing the ledger", () => {
    const event = feedbackEvent({ eventId: "evt-1", kind: "used" });
    const first = recordFeedbackEvent(emptyFeedbackLedger(), event);
    if (first.status !== "accepted") throw new Error("expected accepted");

    const conflict = recordFeedbackEvent(
      first.ledger,
      feedbackEvent({ eventId: "evt-1", kind: "outdated" }),
    );
    expect(conflict.status).toBe("rejected");
    if (conflict.status !== "rejected") throw new Error("expected rejected");
    expect(conflict.reason).toBe("payload_conflict");
    expect(conflict.key).toBe(first.key);
    expect(conflict.ledger).toBe(first.ledger);
    expect(conflict.ledger.entries).toHaveLength(1);

    // Discriminating control: another field change under the old id conflicts too.
    const actorConflict = recordFeedbackEvent(
      first.ledger,
      feedbackEvent({ eventId: "evt-1", kind: "used", actor: "principal-bob" }),
    );
    expect(actorConflict.status).toBe("rejected");
    if (actorConflict.status !== "rejected") throw new Error("expected rejected");
    expect(actorConflict.reason).toBe("payload_conflict");
  });

  test("scoped idempotency treats the same event id in another scope as independent", () => {
    const event = feedbackEvent({ eventId: "evt-shared", kind: "outdated" });
    const first = recordFeedbackEvent(emptyFeedbackLedger(), event);
    if (first.status !== "accepted") throw new Error("expected accepted");

    const otherScope = recordFeedbackEvent(
      first.ledger,
      feedbackEvent({
        eventId: "evt-shared",
        scopeId: SCOPE_B,
        kind: "outdated",
      }),
    );
    expect(otherScope.status).toBe("accepted");
    if (otherScope.status !== "accepted") throw new Error("expected accepted");
    expect(otherScope.key).not.toBe(first.key);
    expect(otherScope.ledger.entries).toHaveLength(2);

    // And the original scope's duplicate still resolves to its original ack.
    const duplicate = recordFeedbackEvent(
      otherScope.ledger,
      feedbackEvent({ eventId: "evt-shared", kind: "outdated" }),
    );
    expect(duplicate.status).toBe("duplicate");
    if (duplicate.status !== "duplicate") throw new Error("expected duplicate");
    expect(duplicate.review?.scopeId).toBe(SCOPE_A);
    expect(duplicate.ledger.entries).toHaveLength(2);
  });

  test("keys and fingerprints are deterministic and independent of event property order", () => {
    const event = feedbackEvent({ kind: "known", recipientId: undefined });
    expect(feedbackEventKey({ scopeId: SCOPE_A, eventId: "evt-1" })).toBe(
      JSON.stringify([SCOPE_A, "evt-1"]),
    );
    expect(feedbackEventKey({ scopeId: SCOPE_A, eventId: "evt-1" })).not.toBe(
      feedbackEventKey({ scopeId: SCOPE_B, eventId: "evt-1" }),
    );
    expect(feedbackEventFingerprint(event)).toBe(
      feedbackEventFingerprint({
        kind: event.kind,
        recordedAt: event.recordedAt,
        actor: event.actor,
        decisionRevision: event.decisionRevision,
        decisionId: event.decisionId,
        sessionId: event.sessionId,
        scopeId: event.scopeId,
        eventId: event.eventId,
      }),
    );
    // An omitted optional recipient matches an explicit undefined recipient.
    const duplicate = recordFeedbackEvent(
      recordFeedbackEvent(emptyFeedbackLedger(), event).ledger,
      { ...event },
    );
    expect(duplicate.status).toBe("duplicate");
  });

  test("unknown runtime feedback kind is rejected without mutating ledger", () => {
    const ledger = emptyFeedbackLedger();
    const outcome = recordFeedbackEvent(ledger, {
      ...feedbackEvent(),
      kind: "ignored" as FeedbackKind,
    });
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") throw new Error("expected rejected");
    expect(outcome.reason).toBe("unknown_feedback_kind");
    expect(outcome.ledger).toBe(ledger);
    expect(ledger.entries).toEqual([]);
    expect(() => feedbackDisposition("ignored" as FeedbackKind)).toThrow(
      TypeError,
    );
  });

  test("recording over a frozen ledger is pure and leaves input bytes untouched", () => {
    const ledger: FeedbackLedger = Object.freeze({
      entries: Object.freeze([]) as unknown as FeedbackLedger["entries"],
    });
    const event = Object.freeze(feedbackEvent({ eventId: "evt-frozen" }));
    const before = JSON.stringify({ ledger, event });

    const outcome = recordFeedbackEvent(ledger, event);
    expect(outcome.status).toBe("accepted");
    if (outcome.status !== "accepted") throw new Error("expected accepted");
    expect(outcome.ledger).not.toBe(ledger);
    expect(outcome.ledger.entries).toHaveLength(1);
    expect(ledger.entries).toHaveLength(0);
    expect(JSON.stringify({ ledger, event })).toBe(before);
  });
});
