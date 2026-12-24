/**
 * Wave 54 §6.1 — shared warning selection, compiled-skill revalidation and
 * review-only continuity feedback disposition.
 *
 * Positive and discriminating negative controls:
 *  - the existing compiled-skill freshness check drives warning input; a
 *    forgotten cited evidence item turns the check stale, a missing artifact is
 *    unknown, and malformed stale ids fail closed;
 *  - a sourced warning displays once per decision revision and action in a
 *    shared session; a new revision is visible again after dismissal;
 *  - an unsourced or self-asserted-only attempt does not burn the display slot;
 *  - unsafe guidance stays withheld even when the display is deduplicated, and
 *    no warning decision executes an action;
 *  - `outdated` feedback is review-only over the contract wire event, while
 *    duplicate delivery, changed payload, other scopes and inconsistent
 *    transport results are discriminated without any authority change.
 */

import { describe, expect, test } from "bun:test";

import { continuityFeedbackKey } from "../src/continuity-contract.ts";
import type {
  ContinuityFeedbackEvent,
  ContinuityFeedbackResult,
} from "../src/continuity-contract.ts";
import { generateKeypair } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  continuityFeedbackDisposition,
  disposeContinuityFeedbackResult,
  feedbackEventFromContinuity,
  isContinuityFeedbackKind,
  recordContinuityFeedback,
} from "../src/q54-feedback-disposition.ts";
import {
  emptyFeedbackLedger,
  warningDedupKey,
  type FeedbackLedger,
  type WarningCandidate,
  type WarningSource,
} from "../src/q54-feedback.ts";
import {
  dismissSharedWarning,
  emptySharedWarningState,
  markWarningSeen,
  revalidateCompiledSkill,
  revalidateSkillFreshness,
  selectSharedWarning,
  warningCandidateForAction,
} from "../src/q54-warnings.ts";
import {
  checkCompiledSkillFreshness,
  compileSkillFromGraph,
  type CompiledSkillArtifact,
} from "../src/skill-compiler.ts";

const NOW = 1_800_000_000_000;
const SCOPE = "scope-workshop";
const SESSION = "session-shared";
const DECISION = "decision-workshop-hours";
const REV_1 = "rev-1";
const REV_2 = "rev-2";
const ACTION = "book-workshop";
const HASH_A =
  "b7a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1";
const HASH_B =
  "c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9";

function source(overrides: Partial<WarningSource> = {}): WarningSource {
  return {
    scopeId: SCOPE,
    decisionId: DECISION,
    decisionRevision: REV_1,
    evidenceId: "ev_grant_project_a",
    contentHash: HASH_A,
    quote: "four hours",
    approved: true,
    selfAsserted: false,
    ...overrides,
  };
}

function candidate(overrides: Partial<WarningCandidate> = {}): WarningCandidate {
  return {
    scopeId: SCOPE,
    sessionId: SESSION,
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

function setupSkill() {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:q54-warnings", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "q54 warnings", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

async function compiledFixture(): Promise<{
  engine: CortexEngine;
  human: ReturnType<typeof generateKeypair>;
  scopeId: string;
  evidenceId: string;
  beliefId: string;
  artifact: CompiledSkillArtifact;
}> {
  const { engine, human, scopeId } = setupSkill();
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: "Project A may book the workshop for four hours.",
      sourceUri: "doc://q54-warning-handbook",
      sourceClass: "test",
    },
    human,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "workshop.project_a_hours",
      content: "Project A may book the workshop for four hours.",
      derivedFrom: [evidence.id],
      quotes: ["four hours"],
    },
    human,
  );
  const artifact = compileSkillFromGraph(engine, scopeId, {
    name: "Q54 Workshop Skill",
    description: "Compiled from signed workshop evidence for warning tests.",
    category: "core",
    compiledAt: NOW,
  });
  return {
    engine,
    human,
    scopeId,
    evidenceId: evidence.id,
    beliefId: belief.id,
    artifact,
  };
}

function continuityFeedbackEvent(
  overrides: Partial<ContinuityFeedbackEvent> = {},
): ContinuityFeedbackEvent {
  return {
    schema: "cortex/continuity@1",
    scopeId: SCOPE,
    sessionId: SESSION,
    turnId: "turn-2",
    issuer: "bob",
    kind: "outdated",
    target: {
      scopeId: SCOPE,
      evidenceId: "ev_grant_project_a",
      contentHash: HASH_A,
      beliefId: "bel_project_a_grant",
    },
    createdAt: NOW - 500,
    ...overrides,
  };
}

function feedbackResult(
  overrides: Partial<ContinuityFeedbackResult> = {},
): ContinuityFeedbackResult {
  return {
    schema: "cortex/continuity@1",
    key: "feedback-key",
    duplicate: false,
    kind: "outdated",
    reviewOpened: true,
    reviewId: "review_0123456789abcdef",
    standingChanged: false,
    ...overrides,
  };
}

describe("q54 skill revalidation", () => {
  test("existing compiled-skill freshness maps to fresh, then stale after forget", async () => {
    const { engine, human, scopeId, evidenceId, beliefId, artifact } =
      await compiledFixture();

    const fresh = revalidateCompiledSkill(engine, scopeId, artifact);
    expect(fresh.freshness).toBe("fresh");
    expect(fresh.fresh).toBe(true);
    expect(fresh.revalidationRequired).toBe(false);
    expect(fresh.staleEvidenceIds).toEqual([]);
    expect(fresh.staleBeliefIds).toEqual([]);
    expect(fresh.checkedEvidence).toBeGreaterThan(0);
    expect(fresh.checkedBeliefs).toBeGreaterThan(0);

    engine.forget({ evidenceId, reason: "q54 erasure probe" }, human);
    const stale = revalidateCompiledSkill(engine, scopeId, artifact);
    expect(stale.freshness).toBe("stale");
    expect(stale.fresh).toBe(false);
    expect(stale.revalidationRequired).toBe(true);
    expect(stale.staleEvidenceIds).toContain(evidenceId);
    expect(stale.staleBeliefIds).toContain(beliefId);
    expect(stale.reasons.length).toBeGreaterThan(0);
    // Serializes as plain JSON with stable sorted ids.
    expect(JSON.parse(JSON.stringify(stale))).toEqual(stale);

    const live = checkCompiledSkillFreshness(engine, scopeId, artifact);
    expect(live.fresh).toBe(false);
  });

  test("missing artifacts are unknown, scope mismatches and malformed checks fail closed", async () => {
    const { engine, scopeId, artifact } = await compiledFixture();

    const missing = revalidateCompiledSkill(engine, scopeId, undefined);
    expect(missing.freshness).toBe("unknown");
    expect(missing.fresh).toBe(false);
    expect(missing.revalidationRequired).toBe(true);

    const missingCheck = revalidateSkillFreshness(null);
    expect(missingCheck.freshness).toBe("unknown");
    expect(missingCheck.revalidationRequired).toBe(true);

    const wrongScope = JSON.parse(JSON.stringify(artifact)) as CompiledSkillArtifact;
    wrongScope.scopeId = "scope-other";
    wrongScope.provenance.scopeId = "scope-other";
    const mismatch = revalidateCompiledSkill(engine, scopeId, wrongScope);
    expect(mismatch.freshness).toBe("stale");
    expect(mismatch.revalidationRequired).toBe(true);
    expect(mismatch.reasons.some((reason) => reason.includes("scope"))).toBe(true);

    const live = checkCompiledSkillFreshness(engine, scopeId, artifact);
    const malformed = revalidateSkillFreshness({
      ...live,
      fresh: true,
      staleEvidenceIds: ["ev_still_stale"],
    });
    expect(malformed.freshness).toBe("stale");
    expect(malformed.fresh).toBe(false);
    expect(malformed.staleEvidenceIds).toEqual(["ev_still_stale"]);

    const notBoolean = revalidateSkillFreshness({
      ...live,
      fresh: undefined as unknown as boolean,
    });
    expect(notBoolean.freshness).toBe("unknown");
    expect(notBoolean.revalidationRequired).toBe(true);
  });

  test("skill revalidation feeds warning selection without executing an action", async () => {
    const { engine, human, scopeId, evidenceId, artifact } =
      await compiledFixture();
    const frozenEngine = engine;
    frozenEngine.forget({ evidenceId, reason: "q54 stale guidance probe" }, human);
    const revalidation = revalidateCompiledSkill(engine, scopeId, artifact);
    expect(revalidation.freshness).toBe("stale");

    const input = {
      scopeId,
      sessionId: SESSION,
      decisionId: DECISION,
      decisionRevision: REV_1,
      action: ACTION,
      decisionState: "active" as const,
      skillFreshness: revalidation.freshness,
      guidanceRevision: REV_1,
      sources: [
        source({
          scopeId,
          evidenceId,
          approved: true,
          selfAsserted: false,
        }),
      ],
    };
    const built = warningCandidateForAction(input);
    expect(built.sources).not.toBe(input.sources);

    const first = selectSharedWarning(emptySharedWarningState(), built);
    expect(first.condition).toBe("skill_not_fresh");
    expect(first.display).toBe(true);
    expect(first.withholdGuidance).toBe(true);
    expect(first.actionExecuted).toBe(false);
    expect(first.decision.withholdGuidance).toBe(true);
    expect(first.decision.sources).toHaveLength(1);

    const second = selectSharedWarning(first.state, built);
    expect(second.display).toBe(false);
    expect(second.suppression).toBe("duplicate_revision_and_action");
    expect(second.withholdGuidance).toBe(true);
    expect(second.actionExecuted).toBe(false);
  });
});

describe("q54 shared warning selection", () => {
  test("safe fresh guidance emits no warning and leaves the session state unchanged", () => {
    const state = emptySharedWarningState();
    const selected = selectSharedWarning(state, candidate());
    expect(selected.condition).toBe("none");
    expect(selected.display).toBe(false);
    expect(selected.suppression).toBe("none");
    expect(selected.withholdGuidance).toBe(false);
    expect(selected.actionExecuted).toBe(false);
    expect(selected.state).toEqual(state);
    expect(selected.state).not.toBe(state);
  });

  test("one sourced warning per revision and action; new revision visible after dismissal", () => {
    const state = emptySharedWarningState();
    const withdrawn = candidate({ decisionState: "withdrawn" });

    const first = selectSharedWarning(state, withdrawn);
    expect(first.display).toBe(true);
    expect(first.withholdGuidance).toBe(true);
    expect(first.actionExecuted).toBe(false);
    expect(first.state.seen).toEqual([first.decision.key]);
    expect(first.decision.key).toBe(
      warningDedupKey({
        scopeId: SCOPE,
        sessionId: SESSION,
        decisionId: DECISION,
        decisionRevision: REV_1,
        action: ACTION,
      }),
    );

    const duplicate = selectSharedWarning(first.state, withdrawn);
    expect(duplicate.display).toBe(false);
    expect(duplicate.suppression).toBe("duplicate_revision_and_action");
    expect(duplicate.withholdGuidance).toBe(true);
    expect(duplicate.state.seen).toEqual(first.state.seen);

    const dismissed = dismissSharedWarning(
      emptySharedWarningState(),
      {
        scopeId: SCOPE,
        sessionId: SESSION,
        decisionId: DECISION,
        decisionRevision: REV_1,
        action: ACTION,
      },
    );
    const suppressed = selectSharedWarning(dismissed, withdrawn);
    expect(suppressed.display).toBe(false);
    expect(suppressed.withholdGuidance).toBe(true);

    // A new decision revision is visible again after the earlier dismissal.
    const rev2 = candidate({
      decisionRevision: REV_2,
      guidanceRevision: REV_1,
      sources: [source({ decisionRevision: REV_2, evidenceId: "ev_rev_2" })],
    });
    const afterRevision = selectSharedWarning(dismissed, rev2);
    expect(afterRevision.display).toBe(true);
    expect(afterRevision.condition).toBe("decision_revision_changed");
    expect(afterRevision.withholdGuidance).toBe(true);
    expect(afterRevision.decision.key).not.toBe(first.decision.key);

    // New action, session and scope are also independent slots.
    for (const changed of [
      candidate({ decisionState: "withdrawn", action: "cancel-workshop" }),
      candidate({ decisionState: "withdrawn", sessionId: "session-2" }),
      candidate({
        decisionState: "withdrawn",
        scopeId: "scope-other",
        sources: [source({ scopeId: "scope-other" })],
      }),
    ]) {
      const outcome = selectSharedWarning(first.state, changed);
      expect(outcome.display).toBe(true);
      expect(outcome.withholdGuidance).toBe(true);
    }
  });

  test("unsourced and self-asserted-only attempts do not consume the display slot", () => {
    const selfAsserted = candidate({
      decisionState: "withdrawn",
      sources: [source({ approved: false, selfAsserted: true })],
    });
    const suppressed = selectSharedWarning(emptySharedWarningState(), selfAsserted);
    expect(suppressed.display).toBe(false);
    expect(suppressed.suppression).toBe("unapproved_self_assertion_only");
    expect(suppressed.withholdGuidance).toBe(true);
    expect(suppressed.actionExecuted).toBe(false);
    expect(suppressed.state.seen).toEqual([]);

    const unsourced = selectSharedWarning(emptySharedWarningState(), candidate({
      decisionState: "withdrawn",
      sources: [],
    }));
    expect(unsourced.display).toBe(false);
    expect(unsourced.suppression).toBe("unsourced");
    expect(unsourced.withholdGuidance).toBe(true);
    expect(unsourced.state.seen).toEqual([]);

    // A later approved source in the same session slot still surfaces once.
    const sourced = candidate({ decisionState: "withdrawn" });
    const afterSuppressed = selectSharedWarning(suppressed.state, sourced);
    expect(afterSuppressed.display).toBe(true);
    expect(afterSuppressed.withholdGuidance).toBe(true);
    expect(afterSuppressed.decision.sources).toHaveLength(1);
    expect(afterSuppressed.state.seen).toHaveLength(1);
  });

  test("selection is pure over frozen inputs and plain JSON serializable", () => {
    const frozenState = Object.freeze({
      seen: Object.freeze([]) as unknown as string[],
    });
    const built = candidate({ decisionState: "revoked" });
    Object.freeze(built.sources[0]);
    Object.freeze(built.sources);
    Object.freeze(built);
    const before = JSON.stringify({ frozenState, built });

    const selected = selectSharedWarning(frozenState, built);
    expect(selected.display).toBe(true);
    expect(selected.withholdGuidance).toBe(true);
    expect(selected.actionExecuted).toBe(false);
    expect(frozenState.seen).toEqual([]);
    expect(JSON.stringify({ frozenState, built })).toBe(before);
    expect(JSON.parse(JSON.stringify(selected))).toEqual(selected);
  });

  test("explicitly marking a seen slot suppresses it without changing other revisions", () => {
    const key = warningDedupKey({
      scopeId: SCOPE,
      sessionId: SESSION,
      decisionId: DECISION,
      decisionRevision: REV_1,
      action: ACTION,
    });
    const state = markWarningSeen(emptySharedWarningState(), key);
    const seenTwice = markWarningSeen(state, key);
    expect(seenTwice).toEqual({ seen: [key] });
    expect(state).toEqual({ seen: [key] });

    const withdrawn = candidate({ decisionState: "withdrawn" });
    const suppressed = selectSharedWarning(state, withdrawn);
    expect(suppressed.display).toBe(false);
    expect(suppressed.withholdGuidance).toBe(true);

    const nextRevision = candidate({
      decisionState: "withdrawn",
      decisionRevision: REV_2,
      sources: [source({ decisionRevision: REV_2 })],
    });
    expect(selectSharedWarning(state, nextRevision).display).toBe(true);
  });
});

describe("q54 review-only continuity feedback disposition", () => {
  test("wire event maps to a scoped ledger event with deterministic keys", () => {
    const event = continuityFeedbackEvent();
    const mapped = feedbackEventFromContinuity(event);
    expect(mapped.eventId).toBe(continuityFeedbackKey(event));
    expect(mapped.scopeId).toBe(SCOPE);
    expect(mapped.sessionId).toBe(SESSION);
    expect(mapped.decisionId).toBe("bel_project_a_grant");
    expect(mapped.decisionRevision).toBe(HASH_A);
    expect(mapped.actor).toBe("bob");
    expect(mapped.recordedAt).toBe(event.createdAt);
    expect(mapped.kind).toBe("outdated");

    const evidenceOnly = continuityFeedbackEvent({
      target: {
        scopeId: SCOPE,
        evidenceId: "ev_only",
        contentHash: HASH_B,
      },
    });
    expect(feedbackEventFromContinuity(evidenceOnly).decisionId).toBe("ev_only");
  });

  test("outdated opens one review-only review and other kinds open none", () => {
    let ledger: FeedbackLedger = emptyFeedbackLedger();
    for (const kind of ["used", "known", "irrelevant"] as const) {
      const outcome = recordContinuityFeedback(
        ledger,
        continuityFeedbackEvent({ kind, turnId: `turn-${kind}` }),
      );
      expect(outcome.status).toBe("accepted");
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      expect(outcome.review).toBeUndefined();
      expect(outcome.disposition.opensReview).toBe(false);
      expect(outcome.disposition.reviewOnly).toBe(false);
      expect(outcome.disposition.standingChanged).toBe(false);
      expect(outcome.disposition.decisionAuthorized).toBe(false);
      expect(outcome.disposition.globalRuleTaught).toBe(false);
      ledger = outcome.ledger;
    }

    const outdated = recordContinuityFeedback(
      ledger,
      continuityFeedbackEvent({ kind: "outdated" }),
    );
    expect(outdated.status).toBe("accepted");
    if (outdated.status !== "accepted") throw new Error("expected accepted");
    expect(outdated.review).toEqual({
      scopeId: SCOPE,
      decisionId: "bel_project_a_grant",
      decisionRevision: HASH_A,
      sourceEventId: continuityFeedbackKey(continuityFeedbackEvent()),
      reason: "outdated_report",
      status: "open",
      reviewOnly: true,
    });
    expect(outdated.disposition.opensReview).toBe(true);
    expect(outdated.disposition.reviewOnly).toBe(true);
    expect(outdated.disposition.standingChanged).toBe(false);
    expect(outdated.disposition.decisionAuthorized).toBe(false);
    expect(outdated.disposition.globalRuleTaught).toBe(false);
    expect(outdated.ledger.entries).toHaveLength(4);
  });

  test("duplicate delivery, changed payload, cross-scope and frozen inputs", () => {
    const event = continuityFeedbackEvent();
    const first = recordContinuityFeedback(emptyFeedbackLedger(), event);
    if (first.status !== "accepted") throw new Error("expected accepted");

    const duplicate = recordContinuityFeedback(first.ledger, {
      ...event,
      target: { ...event.target },
    });
    expect(duplicate.status).toBe("duplicate");
    if (duplicate.status !== "duplicate") throw new Error("expected duplicate");
    expect(duplicate.review).toEqual(first.review);
    expect(duplicate.ledger).toBe(first.ledger);
    expect(duplicate.ledger.entries).toHaveLength(1);

    const changed = continuityFeedbackEvent({
      target: { ...event.target, evidenceId: "ev_other" },
    });
    const conflict = recordContinuityFeedback(first.ledger, changed);
    expect(conflict.status).toBe("rejected");
    if (conflict.status !== "rejected") throw new Error("expected rejected");
    expect(conflict.reason).toBe("payload_conflict");
    expect(conflict.ledger).toBe(first.ledger);

    const otherKind = recordContinuityFeedback(
      first.ledger,
      continuityFeedbackEvent({ kind: "known" }),
    );
    expect(otherKind.status).toBe("accepted");
    if (otherKind.status !== "accepted") throw new Error("expected accepted");
    expect(otherKind.review).toBeUndefined();
    expect(otherKind.ledger.entries).toHaveLength(2);

    const otherScope = recordContinuityFeedback(
      first.ledger,
      continuityFeedbackEvent({
        scopeId: "scope-other",
        target: { ...event.target, scopeId: "scope-other" },
      }),
    );
    expect(otherScope.status).toBe("accepted");
    if (otherScope.status !== "accepted") throw new Error("expected accepted");
    expect(otherScope.ledger.entries).toHaveLength(2);

    const frozenLedger: FeedbackLedger = Object.freeze({
      entries: Object.freeze([]) as unknown as FeedbackLedger["entries"],
    });
    const frozenEvent = Object.freeze(continuityFeedbackEvent());
    const before = JSON.stringify({ frozenLedger, frozenEvent });
    const recorded = recordContinuityFeedback(frozenLedger, frozenEvent);
    expect(recorded.status).toBe("accepted");
    expect(frozenLedger.entries).toEqual([]);
    expect(JSON.stringify({ frozenLedger, frozenEvent })).toBe(before);
  });

  test("disposition table and transport results stay review-only and fail closed", () => {
    for (const kind of ["used", "known", "irrelevant", "outdated"] as const) {
      expect(isContinuityFeedbackKind(kind)).toBe(true);
      const disposition = continuityFeedbackDisposition(kind);
      expect(disposition.accepted).toBe(true);
      expect(disposition.standingChanged).toBe(false);
      expect(disposition.decisionAuthorized).toBe(false);
      expect(disposition.globalRuleTaught).toBe(false);
      expect(disposition.opensReview).toBe(kind === "outdated");
      expect(disposition.reviewOnly).toBe(kind === "outdated");
    }
    expect(isContinuityFeedbackKind("ignored")).toBe(false);
    expect(() =>
      continuityFeedbackDisposition("ignored" as "used"),
    ).toThrow(TypeError);

    const outdated = disposeContinuityFeedbackResult(
      "outdated",
      feedbackResult(),
    );
    expect(outdated).toMatchObject({
      accepted: true,
      kind: "outdated",
      reviewOpened: true,
      reviewOnly: true,
      reviewId: "review_0123456789abcdef",
      standingChanged: false,
      decisionAuthorized: false,
      globalRuleTaught: false,
    });

    const used = disposeContinuityFeedbackResult(
      "used",
      feedbackResult({
        kind: "used",
        reviewOpened: false,
        reviewId: undefined,
      }),
    );
    expect(used.accepted).toBe(true);
    expect(used.reviewOnly).toBe(false);
    expect(used.reviewOpened).toBe(false);
    expect("reviewId" in used).toBe(false);

    // Discriminating negative controls: inconsistent results never gain authority.
    const missingReview = disposeContinuityFeedbackResult(
      "outdated",
      feedbackResult({ reviewOpened: false, reviewId: undefined }),
    );
    expect(missingReview.accepted).toBe(false);
    expect(missingReview.reviewOnly).toBe(false);

    const unexpectedReview = disposeContinuityFeedbackResult(
      "known",
      feedbackResult({ kind: "known", reviewOpened: true }),
    );
    expect(unexpectedReview.accepted).toBe(false);
    expect(unexpectedReview.reviewOnly).toBe(false);

    const wrongKind = disposeContinuityFeedbackResult(
      "outdated",
      feedbackResult({ kind: "known" }),
    );
    expect(wrongKind.accepted).toBe(false);
  });
});
