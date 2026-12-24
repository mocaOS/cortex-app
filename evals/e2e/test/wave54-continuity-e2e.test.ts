/**
 * Wave 54 §6.1 — cross-client continuity lifecycle end-to-end (contract seam).
 *
 * Two local clients — Pi (`pi` = alice) and Hermes (`hermes` = bob) — share the
 * frozen `ContinuityTransport` contract, local drivers and q54 warning/feedback
 * modules. Both directions (`pi -> hermes`, `hermes -> pi`) exercise:
 *
 *  - exact replay, changed payload under the same key, interrupted append with
 *    lost acknowledgment, ordered recovery and bounded missing-cursor resume;
 *  - explicit delivery acknowledgment, read-only resume (no cursor write),
 *    redelivery display deduplicated by revision and a new revision visible
 *    after earlier dismissal;
 *  - recipient and sender grant revocation with no source leakage, then
 *    reauthorization;
 *  - offline recovery: last verified revision shown, high-impact advice
 *    withheld, tombstones applied before resume, stale cursor revalidation and
 *    existing compiled-skill freshness driving shared warning selection;
 *  - review-only `outdated` feedback over the wire, idempotent replay, changed
 *    payload conflict, other kinds, scope checks and no authority mutation;
 *  - an older daemon yielding typed `unsupported`, never an implicit verified
 *    answer.
 *
 * The fake transport is the shared contract test double at the pure seam; no
 * sockets, provider calls, real daemon or environment input are used.
 */

import { describe, expect, test } from "bun:test";

import {
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_SCHEMA,
  continuityFeedbackKey,
  type ContinuityCheckpoint,
  type ContinuityFeedbackEvent,
  type ContinuityOutcome,
  type ContinuitySourceRef,
} from "../../../packages/core/src/continuity-contract.ts";
import { generateKeypair } from "../../../packages/core/src/crypto.ts";
import { CortexEngine } from "../../../packages/core/src/engine.ts";
import {
  continuityFeedbackDisposition,
  disposeContinuityFeedbackResult,
  recordContinuityFeedback,
} from "../../../packages/core/src/q54-feedback-disposition.ts";
import { emptyFeedbackLedger } from "../../../packages/core/src/q54-feedback.ts";
import {
  emptySharedWarningState,
  revalidateCompiledSkill,
  selectSharedWarning,
  warningCandidateForAction,
} from "../../../packages/core/src/q54-warnings.ts";
import {
  compileSkillFromGraph,
  type CompiledSkillArtifact,
} from "../../../packages/core/src/skill-compiler.ts";
import {
  FIXTURE_PUBLIC_KEYS,
} from "../../../packages/core/test/continuity-contract-fixtures.ts";
import {
  FakeContinuityTransport,
  type FakeContinuityTransportOptions,
} from "../../../packages/core/test/continuity-contract-fake.ts";
import {
  LocalContinuityClient,
  type LocalActor,
} from "./wave54-local-drivers.ts";

const NOW = 1_800_000_000_000;
const SCOPE_ID = "scope-workshop";
const SESSION_ID = "sess_p54_e2e_workshop";
const DECISION_ID = "decision-workshop-hours";
const ACTION = "book-workshop";
const SHARED_SESSION = "shared-session-workshop";
const HASH_A =
  "b7a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1";
const HASH_B =
  "c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9";

const DIRECTIONS = [
  {
    name: "pi->hermes",
    senderRole: "pi",
    recipientRole: "hermes",
    senderActor: "alice",
    recipientActor: "bob",
  },
  {
    name: "hermes->pi",
    senderRole: "hermes",
    recipientRole: "pi",
    senderActor: "bob",
    recipientActor: "alice",
  },
] as const satisfies ReadonlyArray<{
  name: string;
  senderRole: "pi" | "hermes";
  recipientRole: "pi" | "hermes";
  senderActor: LocalActor;
  recipientActor: LocalActor;
}>;

function okResult<T>(outcome: ContinuityOutcome<T>): T {
  if (outcome.status !== "ok") {
    throw new Error(`expected ok outcome, got ${JSON.stringify(outcome)}`);
  }
  return outcome.result;
}

function rejected<T>(
  outcome: ContinuityOutcome<T>,
): Extract<ContinuityOutcome<T>, { status: "rejected" }> {
  if (outcome.status !== "rejected") {
    throw new Error(`expected rejected outcome, got ${JSON.stringify(outcome)}`);
  }
  return outcome;
}

function makeTransport(
  scopeId: string,
  now: () => number = () => NOW,
  options: Partial<FakeContinuityTransportOptions> = {},
): FakeContinuityTransport {
  return new FakeContinuityTransport({
    now,
    grants: { [scopeId]: ["alice", "bob"] },
    publicKeys: { ...FIXTURE_PUBLIC_KEYS },
    ...options,
  });
}

function refFor(
  scopeId: string,
  evidenceId = "ev_handbook_workshop_hours",
  contentHash = HASH_A,
  beliefId: string | undefined = "bel_workshop_default_hours",
): ContinuitySourceRef {
  return {
    scopeId,
    evidenceId,
    contentHash,
    ...(beliefId !== undefined ? { beliefId } : {}),
  };
}

interface TurnSpec {
  scopeId: string;
  sessionId: string;
  checkpointId: string;
  turnId: string;
  sender: LocalActor;
  recipient: LocalActor;
  sequence: number;
  priorSequence: number;
  sourceRefs?: ContinuitySourceRef[];
  unresolvedSettings?: string[];
  lastAcknowledgedRevision?: number | null;
  createdAt?: number;
}

function unsignedTurn(
  spec: TurnSpec,
): Omit<ContinuityCheckpoint, "signature"> {
  return {
    schema: CONTINUITY_SCHEMA,
    checkpointId: spec.checkpointId,
    scopeId: spec.scopeId,
    sessionId: spec.sessionId,
    turnId: spec.turnId,
    sender: spec.sender,
    recipient: spec.recipient,
    sequence: spec.sequence,
    priorSequence: spec.priorSequence,
    sourceRefs: (spec.sourceRefs ?? [refFor(spec.scopeId)]).map((ref) => ({
      ...ref,
    })),
    unresolvedSettings: [...(spec.unresolvedSettings ?? [])],
    lastAcknowledgedRevision: spec.lastAcknowledgedRevision ?? null,
    actor: spec.sender,
    createdAt: spec.createdAt ?? NOW - 1000,
    captureCommitment: null,
  };
}

function makeClient(
  role: "pi" | "hermes",
  transport: FakeContinuityTransport,
  options: {
    scopeId?: string;
    sessionId?: string;
    now?: () => number;
  } = {},
): LocalContinuityClient {
  return new LocalContinuityClient({
    role,
    transport,
    scopeId: options.scopeId ?? SCOPE_ID,
    sessionId: options.sessionId ?? SESSION_ID,
    now: options.now ?? (() => NOW),
  });
}

interface SkillFixture {
  engine: CortexEngine;
  human: ReturnType<typeof generateKeypair>;
  scopeId: string;
  evidence: Awaited<ReturnType<CortexEngine["recordEvidence"]>>;
  belief: Awaited<ReturnType<CortexEngine["assertBelief"]>>;
  artifact: CompiledSkillArtifact;
}

async function makeSkillFixture(name: string, clock: () => number): Promise<SkillFixture> {
  const engine = new CortexEngine({ now: clock });
  const human = generateKeypair(`human:${name}`, "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: `wave54 ${name}`, kind: "private" }, human);
  const evidence = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: "Project A may book the workshop for four hours.",
      sourceUri: "doc://wave54-workshop-handbook",
      sourceClass: "test",
    },
    human,
  );
  const belief = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "workshop.project_a_hours",
      content: "Project A may book the workshop for four hours.",
      derivedFrom: [evidence.id],
      quotes: ["four hours"],
    },
    human,
  );
  const artifact = compileSkillFromGraph(engine, scope.id, {
    name: `Wave 54 ${name} Skill`,
    description: "Compiled from signed workshop evidence for continuity resume.",
    category: "core",
    compiledAt: NOW,
  });
  return { engine, human, scopeId: scope.id, evidence, belief, artifact };
}

describe("wave54 cross-client continuity e2e", () => {
  for (const direction of DIRECTIONS) {
    test(`replay, changed payload, lost ack, redelivery and revocation ${direction.name}`, async () => {
      let clock = NOW;
      const transport = makeTransport(SCOPE_ID, () => clock);
      const sender = makeClient(direction.senderRole, transport, {
        now: () => clock,
      });
      const receiver = makeClient(direction.recipientRole, transport, {
        now: () => clock,
      });
      expect(sender.principal).toBe(direction.senderActor);
      expect(receiver.principal).toBe(direction.recipientActor);

      const caps = await sender.capabilities();
      expect(caps.status).toBe("ok");
      if (caps.status === "ok") {
        expect(caps.capabilities.schema).toBe(CONTINUITY_SCHEMA);
        expect(caps.capabilities.events).toContain("checkpoint.append");
      }

      const turn1 = unsignedTurn({
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        checkpointId: "chk_1",
        turnId: "turn_1",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 1,
        priorSequence: 0,
        sourceRefs: [refFor(SCOPE_ID)],
        unresolvedSettings: ["workshop.project_b_allocation"],
        createdAt: NOW - 10_000,
      });
      const first = okResult(await sender.append(turn1));
      expect(first.duplicate).toBe(false);
      expect(first.ack.revision).toBe(1);
      expect(first.ack.sequence).toBe(1);

      const retry = okResult(await sender.append(turn1));
      expect(retry.duplicate).toBe(true);
      expect(retry.ack).toEqual(first.ack);
      let snapshot = transport.snapshot();
      expect(snapshot.checkpoints).toHaveLength(1);
      expect(snapshot.acknowledgments).toHaveLength(1);
      expect(snapshot.headRevisions[`${SCOPE_ID}/${SESSION_ID}`]).toBe(1);

      // Same (scope, session, turn, sender) key, changed signed payload.
      const changed = unsignedTurn({
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        checkpointId: "chk_1_changed",
        turnId: "turn_1",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 1,
        priorSequence: 0,
        sourceRefs: [refFor(SCOPE_ID, "ev_other_grant", HASH_B, "bel_other")],
        unresolvedSettings: ["workshop.changed_payload"],
        createdAt: NOW - 10_000,
      });
      const conflict = rejected(await sender.append(changed));
      expect(conflict.code).toBe("continuity.payload_conflict");
      expect(conflict.retryable).toBe(false);
      expect(conflict.details?.key).toBe(first.ack.key);
      snapshot = transport.snapshot();
      expect(snapshot.checkpoints).toHaveLength(1);
      expect(snapshot.checkpoints[0]!.contentHash).toBe(first.ack.contentHash);
      expect(
        snapshot.checkpoints[0]!.checkpoint.sourceRefs[0]!.evidenceId,
      ).toBe("ev_handbook_workshop_hours");
      expect(okResult(await sender.append(turn1)).ack).toEqual(first.ack);

      // Commit succeeds, acknowledgment is lost, and the same retry recovers.
      const turn2 = unsignedTurn({
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        checkpointId: "chk_2",
        turnId: "turn_2",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 2,
        priorSequence: 1,
        sourceRefs: [refFor(SCOPE_ID, "ev_grant_project_a", HASH_B, "bel_project_a_grant")],
        unresolvedSettings: ["workshop.project_a_allowance"],
        lastAcknowledgedRevision: 1,
        createdAt: NOW - 2000,
      });
      transport.interruptNextAppendAfterCommit();
      const lost = rejected(await sender.append(turn2));
      expect(lost.code).toBe("continuity.interrupted");
      expect(lost.retryable).toBe(true);
      expect(lost.details?.committedRevision).toBe(2);
      expect(transport.headRevision(SCOPE_ID, SESSION_ID)).toBe(2);
      const recovered = okResult(await sender.append(turn2));
      expect(recovered.duplicate).toBe(true);
      expect(recovered.ack.revision).toBe(2);
      expect(transport.snapshot().checkpoints).toHaveLength(2);
      const earlyRetry = okResult(await sender.append(turn1));
      expect(earlyRetry.duplicate).toBe(true);
      expect(earlyRetry.ack).toEqual(first.ack);

      // Missing cursor: bounded revalidation is a read (no cursor write) and
      // repeated redelivery is display-deduplicated by revision.
      const beforeRead = transport.snapshot();
      const missing = okResult(await receiver.resume(clock));
      expect(missing.revalidation).toEqual({
        required: true,
        reason: "missing_cursor",
        bounded: true,
      });
      expect(missing.truncated).toBe(false);
      expect(missing.acknowledgedRevision).toBe(0);
      expect(missing.acknowledgedCursor).toBeNull();
      expect(missing.checkpoints.map((entry) => entry.checkpointId)).toEqual([
        "chk_1",
        "chk_2",
      ]);
      expect(missing.unresolvedSettings).toEqual([
        "workshop.project_b_allocation",
        "workshop.project_a_allowance",
      ]);
      expect(receiver.newlyDisplayed.map((entry) => entry.checkpointId)).toEqual([
        "chk_1",
        "chk_2",
      ]);
      expect(receiver.redeliveredCheckpoints).toEqual([]);
      expect(transport.snapshot()).toEqual(beforeRead);
      expect(receiver.lastVerifiedRevision).toBe(0);

      const redelivered = okResult(await receiver.resume(clock));
      expect(redelivered).toEqual(missing);
      expect(receiver.newlyDisplayed).toEqual([]);
      expect(
        receiver.redeliveredCheckpoints.map((entry) => entry.checkpointId),
      ).toEqual(["chk_1", "chk_2"]);
      expect(transport.snapshot()).toEqual(beforeRead);

      const notDelivered = rejected(await receiver.acknowledge(2, false, clock));
      expect(notDelivered.code).toBe("continuity.not_delivered");
      expect(notDelivered.retryable).toBe(true);
      expect(transport.snapshot().cursors).toHaveLength(0);
      expect(receiver.lastVerifiedRevision).toBe(0);

      const ack1 = okResult(await receiver.acknowledge(1, true, clock));
      expect(ack1.advanced).toBe(true);
      expect(ack1.revision).toBe(1);
      expect(ack1.cursor).toEqual({ revision: 1, verifiedAt: clock });
      expect(receiver.lastVerifiedRevision).toBe(1);
      expect(receiver.lastVerifiedAt).toBe(clock);

      const fromCursor1 = okResult(await receiver.resume(clock));
      expect(fromCursor1.revalidation).toEqual({ required: false, bounded: false });
      expect(fromCursor1.checkpoints.map((entry) => entry.checkpointId)).toEqual([
        "chk_2",
      ]);
      // Revision 2 was displayed before the crash; raw redelivery is safe and
      // deduplicated in the display.
      expect(receiver.newlyDisplayed).toEqual([]);
      expect(
        receiver.redeliveredCheckpoints.map((entry) => entry.checkpointId),
      ).toEqual(["chk_2"]);

      const ack2 = okResult(await receiver.acknowledge(2, true, clock));
      expect(ack2.advanced).toBe(true);
      expect(ack2.revision).toBe(2);
      expect(receiver.lastVerifiedRevision).toBe(2);
      const drained = okResult(await receiver.resume(clock));
      expect(drained.checkpoints).toEqual([]);
      expect(receiver.newlyDisplayed).toEqual([]);

      // A new decision revision is visible after the earlier revision was dismissed/acked.
      clock += 1;
      const turn3 = unsignedTurn({
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        checkpointId: "chk_3",
        turnId: "turn_3",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 3,
        priorSequence: 2,
        sourceRefs: [refFor(SCOPE_ID)],
        unresolvedSettings: ["workshop.new_decision"],
        lastAcknowledgedRevision: 2,
        createdAt: clock,
      });
      const appended3 = okResult(await sender.append(turn3));
      expect(appended3.ack.revision).toBe(3);
      const visibleNew = okResult(await receiver.resume(clock));
      expect(visibleNew.revalidation.required).toBe(false);
      expect(visibleNew.checkpoints.map((entry) => entry.checkpointId)).toEqual([
        "chk_3",
      ]);
      expect(receiver.newlyDisplayed.map((entry) => entry.checkpointId)).toEqual([
        "chk_3",
      ]);

      // Revocation denies resume/ack without leaking content; rejected calls
      // write nothing (no silent cursor advance, grant or background write).
      const beforeRevoke = transport.snapshot();
      transport.revoke(SCOPE_ID, receiver.principal);
      const wrongRecipient = rejected(await receiver.resume(clock));
      expect(wrongRecipient.code).toBe("continuity.wrong_recipient");
      expect(JSON.stringify(wrongRecipient)).not.toContain(
        "ev_handbook_workshop_hours",
      );
      expect(JSON.stringify(wrongRecipient)).not.toContain("workshop.new_decision");
      const revokedAck = rejected(await receiver.acknowledge(3, true, clock));
      expect(revokedAck.code).toBe("continuity.wrong_recipient");
      transport.revoke(SCOPE_ID, sender.principal);
      const turn4 = unsignedTurn({
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        checkpointId: "chk_4",
        turnId: "turn_4",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 4,
        priorSequence: 3,
        sourceRefs: [refFor(SCOPE_ID)],
        lastAcknowledgedRevision: 3,
        createdAt: clock + 1,
      });
      const unauthorized = rejected(await sender.append(turn4));
      expect(unauthorized.code).toBe("continuity.unauthorized");
      expect(transport.snapshot()).toEqual(beforeRevoke);
      expect(receiver.lastVerifiedRevision).toBe(2);

      transport.grant(SCOPE_ID, receiver.principal);
      transport.grant(SCOPE_ID, sender.principal);
      const afterRestore = okResult(await receiver.resume(clock));
      expect(afterRestore.checkpoints.map((entry) => entry.checkpointId)).toEqual([
        "chk_3",
      ]);
      const ack3 = okResult(await receiver.acknowledge(3, true, clock));
      expect(ack3.advanced).toBe(true);
      expect(receiver.lastVerifiedRevision).toBe(3);
      const appended4 = okResult(await sender.append(turn4));
      expect(appended4.ack.revision).toBe(4);
    });

    test(`review-only feedback disposition ${direction.name}`, async () => {
      const transport = makeTransport(SCOPE_ID);
      const sender = makeClient(direction.senderRole, transport);
      const receiver = makeClient(direction.recipientRole, transport);
      const sourceRef = refFor(SCOPE_ID);
      const turn1 = unsignedTurn({
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        checkpointId: "chk_feedback_1",
        turnId: "turn_feedback_1",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 1,
        priorSequence: 0,
        sourceRefs: [sourceRef],
      });
      okResult(await sender.append(turn1));
      const beforeFeedback = transport.snapshot();

      const outdatedEvent = receiver.feedbackEvent({
        turnId: "turn_feedback_1",
        kind: "outdated",
        target: sourceRef,
        createdAt: NOW - 500,
      });
      const first = okResult(await receiver.reportFeedback(outdatedEvent));
      expect(first.duplicate).toBe(false);
      expect(first.reviewOpened).toBe(true);
      expect(first.reviewId).toMatch(/^review_[0-9a-f]{16}$/u);
      expect(first.standingChanged).toBe(false);
      const disposition = disposeContinuityFeedbackResult("outdated", first);
      expect(disposition).toMatchObject({
        accepted: true,
        kind: "outdated",
        duplicate: false,
        reviewOpened: true,
        reviewOnly: true,
        reviewId: first.reviewId,
        standingChanged: false,
        decisionAuthorized: false,
        globalRuleTaught: false,
      });
      expect(continuityFeedbackDisposition("outdated").reviewOnly).toBe(true);

      let ledger = emptyFeedbackLedger();
      const recorded = recordContinuityFeedback(ledger, outdatedEvent);
      expect(recorded.status).toBe("accepted");
      if (recorded.status !== "accepted") throw new Error("expected accepted");
      expect(recorded.review).toEqual({
        scopeId: SCOPE_ID,
        decisionId: "bel_workshop_default_hours",
        decisionRevision: HASH_A,
        sourceEventId: continuityFeedbackKey(outdatedEvent),
        reason: "outdated_report",
        status: "open",
        reviewOnly: true,
      });
      expect(recorded.disposition.reviewOnly).toBe(true);
      expect(recorded.disposition.standingChanged).toBe(false);
      expect(recorded.disposition.decisionAuthorized).toBe(false);
      expect(recorded.disposition.globalRuleTaught).toBe(false);
      ledger = recorded.ledger;

      const duplicate = okResult(await receiver.reportFeedback(outdatedEvent));
      expect(duplicate.duplicate).toBe(true);
      expect(duplicate.reviewId).toBe(first.reviewId);
      expect(duplicate.standingChanged).toBe(false);
      const duplicateLedger = recordContinuityFeedback(ledger, outdatedEvent);
      expect(duplicateLedger.status).toBe("duplicate");
      if (duplicateLedger.status !== "duplicate") throw new Error("expected duplicate");
      expect(duplicateLedger.review).toEqual(recorded.review);
      expect(duplicateLedger.ledger.entries).toHaveLength(1);

      const changedEvent = receiver.feedbackEvent({
        turnId: "turn_feedback_1",
        kind: "outdated",
        target: { ...sourceRef, evidenceId: "ev_changed_target" },
        createdAt: outdatedEvent.createdAt,
      });
      const conflict = rejected(await receiver.reportFeedback(changedEvent));
      expect(conflict.code).toBe("continuity.payload_conflict");
      const ledgerConflict = recordContinuityFeedback(ledger, changedEvent);
      expect(ledgerConflict.status).toBe("rejected");
      if (ledgerConflict.status !== "rejected") throw new Error("expected rejected");
      expect(ledgerConflict.reason).toBe("payload_conflict");
      expect(ledgerConflict.ledger).toBe(ledger);

      for (const kind of ["used", "known", "irrelevant"] as const) {
        const event = receiver.feedbackEvent({
          turnId: "turn_feedback_1",
          kind,
          target: sourceRef,
          createdAt: NOW - 400,
        });
        const result = okResult(await receiver.reportFeedback(event));
        expect(result.duplicate).toBe(false);
        expect(result.reviewOpened).toBe(false);
        expect(result.standingChanged).toBe(false);
        expect("reviewId" in result).toBe(false);
        const kindDisposition = disposeContinuityFeedbackResult(kind, result);
        expect(kindDisposition.accepted).toBe(true);
        expect(kindDisposition.reviewOnly).toBe(false);
        const outcome = recordContinuityFeedback(ledger, event);
        expect(outcome.status).toBe("accepted");
        if (outcome.status !== "accepted") throw new Error("expected accepted");
        expect(outcome.review).toBeUndefined();
        expect(outcome.disposition.opensReview).toBe(false);
        ledger = outcome.ledger;
      }
      expect(ledger.entries).toHaveLength(4);

      const wrongPrincipal = rejected(
        await transport.feedback({
          schema: CONTINUITY_SCHEMA,
          principal: sender.principal,
          event: outdatedEvent,
        }),
      );
      expect(wrongPrincipal.code).toBe("continuity.unauthorized");
      const crossScopeEvent: ContinuityFeedbackEvent = {
        ...outdatedEvent,
        target: { ...outdatedEvent.target, scopeId: "scope-other" },
      };
      const crossScope = rejected(
        await transport.feedback({
          schema: CONTINUITY_SCHEMA,
          principal: receiver.principal,
          event: crossScopeEvent,
        }),
      );
      expect(crossScope.code).toBe("continuity.scope_mismatch");

      const afterFeedback = transport.snapshot();
      expect(afterFeedback.checkpoints).toHaveLength(1);
      expect(afterFeedback.checkpoints).toEqual(beforeFeedback.checkpoints);
      expect(afterFeedback.headRevisions).toEqual(beforeFeedback.headRevisions);
      expect(afterFeedback.cursors).toEqual(beforeFeedback.cursors);
      expect(afterFeedback.feedbacks).toHaveLength(4);
      expect(afterFeedback.reviews).toHaveLength(1);
      expect(afterFeedback.reviews[0]!.target.evidenceId).toBe(sourceRef.evidenceId);
    });

    test(`offline recovery, tombstone-before-resume and skill revalidation ${direction.name}`, async () => {
      let clock = NOW;
      const fixture = await makeSkillFixture(direction.name, () => clock);
      const { engine, human, scopeId, evidence, belief, artifact } = fixture;
      const transport = makeTransport(scopeId, () => clock);
      const sender = makeClient(direction.senderRole, transport, {
        scopeId,
        sessionId: `sess_${direction.senderRole}_offline`,
        now: () => clock,
      });
      const receiver = makeClient(direction.recipientRole, transport, {
        scopeId,
        sessionId: `sess_${direction.recipientRole}_offline`,
        now: () => clock,
      });

      const sourceRef: ContinuitySourceRef = {
        scopeId,
        evidenceId: evidence.id,
        contentHash: evidence.contentHash,
        beliefId: belief.id,
      };
      const turn1 = unsignedTurn({
        scopeId,
        sessionId: receiver.sessionId,
        checkpointId: "chk_skill_1",
        turnId: "turn_skill_1",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 1,
        priorSequence: 0,
        sourceRefs: [sourceRef],
        unresolvedSettings: ["workshop.project_b_allocation"],
        createdAt: clock - 1000,
      });
      okResult(await sender.append(turn1));
      const firstResume = okResult(await receiver.resume(clock));
      expect(firstResume.checkpoints.map((entry) => entry.checkpointId)).toEqual([
        "chk_skill_1",
      ]);
      const ack1 = okResult(await receiver.acknowledge(1, true, clock));
      expect(ack1.revision).toBe(1);
      expect(receiver.lastVerifiedRevision).toBe(1);
      expect(receiver.visibleResolvedSourceRefs()).toEqual([sourceRef]);

      const warningSource = {
        scopeId,
        decisionId: DECISION_ID,
        decisionRevision: "rev-1",
        evidenceId: evidence.id,
        contentHash: evidence.contentHash,
        quote: "four hours",
        approved: true,
        selfAsserted: false,
      };
      let warningState = emptySharedWarningState();
      const fresh = revalidateCompiledSkill(engine, scopeId, artifact);
      expect(fresh.freshness).toBe("fresh");
      expect(fresh.revalidationRequired).toBe(false);
      const safe = selectSharedWarning(
        warningState,
        warningCandidateForAction({
          scopeId,
          sessionId: SHARED_SESSION,
          decisionId: DECISION_ID,
          decisionRevision: "rev-1",
          action: ACTION,
          decisionState: "active",
          skillFreshness: fresh.freshness,
          guidanceRevision: "rev-1",
          sources: [warningSource],
        }),
      );
      expect(safe.condition).toBe("none");
      expect(safe.display).toBe(false);
      expect(safe.withholdGuidance).toBe(false);
      expect(safe.actionExecuted).toBe(false);
      expect(safe.state).toEqual(warningState);

      // Offline interval: client shows only its last verified revision and
      // withholds high-impact advice. Erasure and a new decision happen live.
      receiver.setOnline(false);
      const offlineStart = receiver.offlineView();
      expect(offlineStart.online).toBe(false);
      expect(offlineStart.lastVerifiedRevision).toBe(1);
      expect(offlineStart.lastVerifiedAt).toBe(NOW);
      expect(offlineStart.highImpactAdviceWithheld).toBe(true);

      const forgotten = engine.forget(
        { evidenceId: evidence.id, reason: "wave54 offline erasure" },
        human,
      );
      expect(forgotten.retractedEvidenceIds).toContain(evidence.id);
      expect(forgotten.retractedBeliefIds).toContain(belief.id);
      receiver.queueTombstones([
        { kind: "evidence", id: evidence.id },
        { kind: "belief", id: belief.id },
      ]);

      const turn2 = unsignedTurn({
        scopeId,
        sessionId: receiver.sessionId,
        checkpointId: "chk_skill_2",
        turnId: "turn_skill_2",
        sender: sender.principal,
        recipient: receiver.principal,
        sequence: 2,
        priorSequence: 1,
        sourceRefs: [sourceRef],
        unresolvedSettings: ["workshop.review_after_erasure"],
        lastAcknowledgedRevision: 1,
        createdAt: clock,
      });
      const appended2 = okResult(await sender.append(turn2));
      expect(appended2.ack.revision).toBe(2);
      expect(transport.headRevision(scopeId, receiver.sessionId)).toBe(2);
      const offlineDuring = receiver.offlineView();
      expect(offlineDuring.lastVerifiedRevision).toBe(1);
      expect(offlineDuring.highImpactAdviceWithheld).toBe(true);
      expect(offlineDuring.pendingTombstones).toHaveLength(2);

      // Stay offline past the cursor freshness window, then reconnect:
      // tombstones are applied before resume; cursor revalidation is bounded.
      clock += CONTINUITY_CURSOR_MAX_AGE_MS + 1;
      const beforeReconnect = transport.snapshot();
      const reconnected = okResult(
        await receiver.reconnectAndResume(clock),
      );
      expect(reconnected.revalidation).toEqual({
        required: true,
        reason: "stale_cursor",
        bounded: true,
      });
      expect(reconnected.truncated).toBe(false);
      expect(reconnected.headRevision).toBe(2);
      expect(reconnected.acknowledgedRevision).toBe(1);
      expect(reconnected.checkpoints.map((entry) => entry.checkpointId)).toEqual([
        "chk_skill_2",
      ]);
      expect(receiver.newlyDisplayed.map((entry) => entry.checkpointId)).toEqual([
        "chk_skill_2",
      ]);
      expect(receiver.lastVerifiedRevision).toBe(1);
      expect(transport.snapshot()).toEqual(beforeReconnect);
      const log = receiver.eventLog;
      const evidenceTombstoneIndex = log.indexOf(
        `tombstone:evidence:${evidence.id}`,
      );
      const beliefTombstoneIndex = log.indexOf(`tombstone:belief:${belief.id}`);
      const reconnectResumeIndex = log.lastIndexOf("resume");
      expect(evidenceTombstoneIndex).toBeGreaterThanOrEqual(0);
      expect(beliefTombstoneIndex).toBeGreaterThan(evidenceTombstoneIndex);
      expect(reconnectResumeIndex).toBeGreaterThan(beliefTombstoneIndex);
      expect(receiver.visibleResolvedSourceRefs()).toEqual([]);
      const offlineAfterReconnect = receiver.offlineView();
      expect(offlineAfterReconnect.appliedTombstones).toEqual([
        `evidence:${evidence.id}`,
        `belief:${belief.id}`,
      ]);
      expect(
        offlineAfterReconnect.cachedCheckpoints.every(
          (checkpoint) => checkpoint.sourceRefs.length === 0,
        ),
      ).toBe(true);

      const ack2 = okResult(await receiver.acknowledge(2, true, clock));
      expect(ack2.revision).toBe(2);
      expect(receiver.lastVerifiedRevision).toBe(2);

      // Existing compiled-skill freshness now reports the erased support stale
      // and drives the shared one-warning-per-revision-and-action selection.
      const stale = revalidateCompiledSkill(engine, scopeId, artifact);
      expect(stale.freshness).toBe("stale");
      expect(stale.revalidationRequired).toBe(true);
      expect(stale.staleEvidenceIds).toContain(evidence.id);
      expect(stale.staleBeliefIds).toContain(belief.id);

      const staleCandidate = warningCandidateForAction({
        scopeId,
        sessionId: SHARED_SESSION,
        decisionId: DECISION_ID,
        decisionRevision: "rev-1",
        action: ACTION,
        decisionState: "active",
        skillFreshness: stale.freshness,
        guidanceRevision: "rev-1",
        sources: [warningSource],
      });
      const warning = selectSharedWarning(warningState, staleCandidate);
      expect(warning.condition).toBe("skill_not_fresh");
      expect(warning.display).toBe(true);
      expect(warning.withholdGuidance).toBe(true);
      expect(warning.actionExecuted).toBe(false);
      expect(warning.decision.sources).toHaveLength(1);
      warningState = warning.state;

      const duplicateWarning = selectSharedWarning(warningState, staleCandidate);
      expect(duplicateWarning.display).toBe(false);
      expect(duplicateWarning.suppression).toBe("duplicate_revision_and_action");
      expect(duplicateWarning.withholdGuidance).toBe(true);
      expect(duplicateWarning.actionExecuted).toBe(false);

      const newRevisionCandidate = warningCandidateForAction({
        scopeId,
        sessionId: SHARED_SESSION,
        decisionId: DECISION_ID,
        decisionRevision: "rev-2",
        action: ACTION,
        decisionState: "active",
        skillFreshness: stale.freshness,
        guidanceRevision: "rev-2",
        sources: [
          {
            ...warningSource,
            decisionRevision: "rev-2",
            evidenceId: `ev_superseding_${direction.senderRole}`,
          },
        ],
      });
      const newRevisionWarning = selectSharedWarning(
        warningState,
        newRevisionCandidate,
      );
      expect(newRevisionWarning.display).toBe(true);
      expect(newRevisionWarning.condition).toBe("skill_not_fresh");
      expect(newRevisionWarning.withholdGuidance).toBe(true);
      expect(newRevisionWarning.decision.key).not.toBe(warning.decision.key);

      // Corrected evidence compiles fresh again; the shared warning clears and
      // safe guidance is no longer withheld.
      clock += 1;
      const correctedEvidence = await engine.recordEvidence(
        {
          scopeId,
          content: "Project A may book the workshop for two hours.",
          sourceUri: "doc://wave54-workshop-correction",
          sourceClass: "test",
        },
        human,
      );
      await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "workshop.project_a_hours",
          content: "Project A may book the workshop for two hours.",
          derivedFrom: [correctedEvidence.id],
          quotes: ["two hours"],
        },
        human,
      );
      const correctedArtifact = compileSkillFromGraph(engine, scopeId, {
        name: `Wave 54 ${direction.name} Skill Corrected`,
        description: "Compiled from corrected signed evidence after erasure.",
        category: "core",
        compiledAt: clock,
      });
      const correctedFresh = revalidateCompiledSkill(
        engine,
        scopeId,
        correctedArtifact,
      );
      expect(correctedFresh.freshness).toBe("fresh");
      const correctedOutcome = selectSharedWarning(
        newRevisionWarning.state,
        warningCandidateForAction({
          scopeId,
          sessionId: SHARED_SESSION,
          decisionId: DECISION_ID,
          decisionRevision: "rev-2",
          action: ACTION,
          decisionState: "active",
          skillFreshness: correctedFresh.freshness,
          guidanceRevision: "rev-2",
          sources: [
            {
              ...warningSource,
              decisionRevision: "rev-2",
              evidenceId: correctedEvidence.id,
              contentHash: correctedEvidence.contentHash,
              quote: "two hours",
            },
          ],
        }),
      );
      expect(correctedOutcome.condition).toBe("none");
      expect(correctedOutcome.display).toBe(false);
      expect(correctedOutcome.withholdGuidance).toBe(false);
      expect(correctedOutcome.actionExecuted).toBe(false);

      // Nothing typed the warning or feedback slots executed an action.
      const finalSnapshot = transport.snapshot();
      expect(finalSnapshot.checkpoints).toHaveLength(2);
      expect(finalSnapshot.headRevisions[`${scopeId}/${receiver.sessionId}`]).toBe(2);
      expect(
        receiver.eventLog.filter((entry) => entry.startsWith("append")),
      ).toEqual([]);
      expect(engine.getEvidence(evidence.id)?.status).not.toBe("active");
    });
  }

  test("both local drivers treat an older daemon as typed unsupported, never verified", async () => {
    const transport = new FakeContinuityTransport({
      now: () => NOW,
      grants: { [SCOPE_ID]: ["alice", "bob"] },
      publicKeys: { ...FIXTURE_PUBLIC_KEYS },
      daemon: "older-daemon",
    });
    for (const role of ["pi", "hermes"] as const) {
      const client = new LocalContinuityClient({
        role,
        transport,
        scopeId: SCOPE_ID,
        sessionId: "sess_old_daemon",
        now: () => NOW,
      });
      expect(await client.capabilities()).toEqual({
        status: "unsupported",
        reason: "older_daemon",
        supportedSchema: CONTINUITY_SCHEMA,
      });
      const body = unsignedTurn({
        scopeId: SCOPE_ID,
        sessionId: "sess_old_daemon",
        checkpointId: `chk_old_${role}`,
        turnId: `turn_old_${role}`,
        sender: client.principal,
        recipient: client.recipient,
        sequence: 1,
        priorSequence: 0,
      });
      expect(await client.append(body)).toMatchObject({
        status: "unsupported",
        reason: "older_daemon",
      });
      expect(await client.resume(NOW)).toMatchObject({
        status: "unsupported",
        reason: "older_daemon",
      });
      const event = client.feedbackEvent({
        turnId: "turn_old",
        kind: "used",
        target: refFor(SCOPE_ID),
        createdAt: NOW,
      });
      expect(await client.reportFeedback(event)).toMatchObject({
        status: "unsupported",
        reason: "older_daemon",
      });
    }
    const snapshot = transport.snapshot();
    expect(snapshot.checkpoints).toEqual([]);
    expect(snapshot.acknowledgments).toEqual([]);
    expect(snapshot.feedbacks).toEqual([]);
    expect(snapshot.reviews).toEqual([]);
    expect(snapshot.cursors).toEqual([]);
  });
});
