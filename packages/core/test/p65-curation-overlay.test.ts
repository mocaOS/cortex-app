/**
 * Wave 65 — presentation feedback and reversible curation overlays.
 *
 * Pins:
 *  - feedback idempotency by (scopeId, targetId, principalId, eventKey),
 *    payload-conflict rejection and bounded ranking in [0.65, 1.25];
 *  - feedback never mutates signed standing, evidence bytes or scope policy,
 *    and `outdated` emits a non-destructive review flag only;
 *  - soft edit preserves the exact verbatim quote; soft invalidate hides from
 *    default recall; restore is exact with full causal link history;
 *  - overlays survive reprocessing via content-hash + claim-key anchors;
 *  - tombstones dominate curation: a tombstoned record can never be restored.
 */

import { describe, expect, test } from "bun:test";

import { generateKeypair, normalizeClaimValueKey, normalizeValueKey, sha256Hex } from "../src/crypto.ts";
import { CortexEngine } from "../src/engine.ts";
import {
  computeFeedbackRankingMultiplier,
  createGatewayTombstoneOracle,
  curationAnchorKey,
  curationRecordFromBelief,
  curationRecordFromEvidence,
  CurationOverlayLedger,
  CURATION_OVERLAY_SCHEMA,
  DEFAULT_PRESENTATION_FEEDBACK_WEIGHTS,
  emptyPresentationFeedbackState,
  explainFeedbackRanking,
  FEEDBACK_MULTIPLIER_MAX,
  FEEDBACK_MULTIPLIER_MIN,
  listOutdatedReviewFlags,
  presentationFeedbackFingerprint,
  presentationFeedbackKey,
  PresentationFeedbackLedger,
  PRESENTATION_FEEDBACK_SCHEMA,
  recordPresentationFeedback,
  replayPresentationFeedback,
  snapshotPresentationFeedback,
  type CurationRecordDescriptor,
  type PresentationFeedbackEvent,
  type PresentationFeedbackState,
} from "../src/p65-curation-overlay.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope:p65-curation";
const OTHER_SCOPE = "scope:p65-other";
const CURATOR = "curator:p65";
const AGENT = "agent:p65-1";

function descriptor(overrides: Partial<CurationRecordDescriptor> = {}): CurationRecordDescriptor {
  return {
    scopeId: SCOPE,
    targetId: "belief-old",
    targetType: "belief",
    contentHash: sha256Hex("the billing cutover lands on 2027-01-15 with a dual-write window"),
    claimKey: "billing.cutover",
    content: "the billing cutover lands on 2027-01-15 with a dual-write window",
    ...overrides,
  };
}

function feedbackEvent(
  overrides: Partial<PresentationFeedbackEvent> = {},
): PresentationFeedbackEvent {
  return {
    scopeId: SCOPE,
    targetId: "belief-1",
    principalId: AGENT,
    eventKey: "evt-1",
    kind: "used",
    recordedAt: NOW,
    targetType: "belief",
    ...overrides,
  };
}

async function setupSignedRecords() {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:p65-curation", "human");
  const agent = generateKeypair("agent:p65-curation-1", "agent", "machine-p65", human.principalId);
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  const scope = engine.createScope({ name: "p65 curation scope", kind: "private" }, human);
  const content =
    "The billing cutover lands on 2027-01-15 with a dual-write window for all invoices.";
  const evidence = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content,
      sourceUri: "https://docs.example.com/billing-cutover",
      cryptoShred: true,
    },
    agent,
  );
  const belief = await engine.assertBelief(
    {
      scopeId: scope.id,
      kind: "fact",
      claimKey: "billing.cutover",
      content,
      derivedFrom: [evidence.id],
      quotes: ["dual-write window"],
    },
    agent,
  );
  return { engine, human, agent, scope, evidence, belief, content };
}

// ---------------------------------------------------------------------------
// Presentation feedback
// ---------------------------------------------------------------------------

describe("p65 presentation feedback", () => {
  test("records each kind idempotently by the four-tuple key and rejects payload conflicts", () => {
    let state = emptyPresentationFeedbackState();
    const kinds = ["used", "known", "irrelevant", "outdated"] as const;
    for (let i = 0; i < kinds.length; i += 1) {
      const kind = kinds[i]!;
      const event = feedbackEvent({ eventKey: `evt-${kind}`, kind, targetId: "belief-1" });
      const outcome = recordPresentationFeedback(state, event);
      expect(outcome.status).toBe("accepted");
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      expect(outcome.duplicate).toBe(false);
      expect(outcome.key).toBe(
        JSON.stringify([SCOPE, "belief-1", AGENT, `evt-${kind}`]),
      );
      expect(outcome.standingChanged).toBe(false);
      expect(outcome.evidenceMutated).toBe(false);
      expect(outcome.policyMutated).toBe(false);
      state = outcome.state;
    }
    expect(state.entries).toHaveLength(4);
    expect(state.reviews).toHaveLength(1);
    expect(state.reviews[0]?.kind).toBe("outdated");
    expect(state.reviews[0]?.status).toBe("open");
    expect(state.reviews[0]?.reviewOnly).toBe(true);
    expect(state.reviews[0]?.withdrawalFabricated).toBe(false);
    expect(state.reviews[0]?.verification).toBe("human_or_workflow_required");

    const replay = feedbackEvent({ eventKey: "evt-used", kind: "used" });
    const duplicate = recordPresentationFeedback(state, replay);
    expect(duplicate.status).toBe("duplicate");
    if (duplicate.status !== "duplicate") throw new Error("expected duplicate");
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.state).toBe(state);
    expect(duplicate.event).toEqual(replay);
    expect(state.entries).toHaveLength(4);

    const conflict = recordPresentationFeedback(state, {
      ...replay,
      kind: "irrelevant",
    });
    expect(conflict.status).toBe("rejected");
    if (conflict.status !== "rejected") throw new Error("expected rejected");
    expect(conflict.reason).toBe("payload_conflict");
    expect(conflict.state).toBe(state);
    expect(state.entries).toHaveLength(4);

    const outdatedReplay = recordPresentationFeedback(
      state,
      feedbackEvent({ eventKey: "evt-outdated", kind: "outdated" }),
    );
    expect(outdatedReplay.status).toBe("duplicate");
    if (outdatedReplay.status !== "duplicate") throw new Error("expected duplicate");
    expect(outdatedReplay.review?.reviewId).toBe(state.reviews[0]?.reviewId);
    expect(state.reviews).toHaveLength(1);
  });

  test("the same event key is independent across scope, target and principal", () => {
    let state = emptyPresentationFeedbackState();
    const variants = [
      feedbackEvent(),
      feedbackEvent({ scopeId: OTHER_SCOPE }),
      feedbackEvent({ targetId: "belief-2" }),
      feedbackEvent({ principalId: "human:p65-curation" }),
    ];
    for (const event of variants) {
      const outcome = recordPresentationFeedback(state, event);
      expect(outcome.status).toBe("accepted");
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      state = outcome.state;
    }
    expect(state.entries).toHaveLength(4);
    expect(new Set(state.entries.map((entry) => entry.key)).size).toBe(4);
  });

  test("rejects malformed or unknown signal kinds without mutating state", () => {
    const state = emptyPresentationFeedbackState();
    const unknown = recordPresentationFeedback(state, {
      ...feedbackEvent(),
      kind: "stale" as PresentationFeedbackEvent["kind"],
    });
    expect(unknown.status).toBe("rejected");
    if (unknown.status !== "rejected") throw new Error("expected rejected");
    expect(unknown.reason).toBe("unknown_feedback_kind");
    expect(unknown.state).toBe(state);

    const invalid = recordPresentationFeedback(state, {
      ...feedbackEvent(),
      recordedAt: Number.NaN,
    });
    expect(invalid.status).toBe("rejected");
    if (invalid.status !== "rejected") throw new Error("expected rejected");
    expect(invalid.reason).toBe("invalid_event");
    expect(invalid.state).toBe(state);
  });

  test("ranking multiplier is bounded to [0.65, 1.25] and neutral without feedback", () => {
    const empty = emptyPresentationFeedbackState();
    expect(computeFeedbackRankingMultiplier(empty, SCOPE, "belief-1")).toBe(1);
    expect(FEEDBACK_MULTIPLIER_MIN).toBe(0.65);
    expect(FEEDBACK_MULTIPLIER_MAX).toBe(1.25);

    let positive = emptyPresentationFeedbackState();
    for (let i = 0; i < 40; i += 1) {
      const outcome = recordPresentationFeedback(
        positive,
        feedbackEvent({ eventKey: `used-${i}`, kind: "used" }),
      );
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      positive = outcome.state;
    }
    const positiveExplain = explainFeedbackRanking(positive, {
      scopeId: SCOPE,
      targetId: "belief-1",
    });
    expect(positiveExplain.multiplier).toBe(FEEDBACK_MULTIPLIER_MAX);
    expect(positiveExplain.clamped).toBe(true);
    expect(positiveExplain.counts.used).toBe(40);
    expect(positiveExplain.multiplier).toBeLessThanOrEqual(FEEDBACK_MULTIPLIER_MAX);
    expect(positiveExplain.multiplier).toBeGreaterThanOrEqual(FEEDBACK_MULTIPLIER_MIN);

    let negative = emptyPresentationFeedbackState();
    for (let i = 0; i < 40; i += 1) {
      const outcome = recordPresentationFeedback(
        negative,
        feedbackEvent({ eventKey: `irrelevant-${i}`, kind: "irrelevant" }),
      );
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      negative = outcome.state;
    }
    const negativeExplain = explainFeedbackRanking(negative, {
      scopeId: SCOPE,
      targetId: "belief-1",
    });
    expect(negativeExplain.multiplier).toBe(FEEDBACK_MULTIPLIER_MIN);
    expect(negativeExplain.clamped).toBe(true);
    expect(negativeExplain.multiplier).toBeGreaterThanOrEqual(FEEDBACK_MULTIPLIER_MIN);

    // Extreme custom weights still clamp to the fixed bounds.
    expect(
      computeFeedbackRankingMultiplier(positive, SCOPE, "belief-1", {
        weights: { used: 100 },
      }),
    ).toBe(1.25);
    expect(
      computeFeedbackRankingMultiplier(negative, SCOPE, "belief-1", {
        weights: { irrelevant: -100 },
      }),
    ).toBe(0.65);
    expect(DEFAULT_PRESENTATION_FEEDBACK_WEIGHTS.used).toBeGreaterThan(0);
    expect(DEFAULT_PRESENTATION_FEEDBACK_WEIGHTS.irrelevant).toBeLessThan(0);
  });

  test("multiplier responds to signals, optional principal filter and outdated review state", () => {
    let state = emptyPresentationFeedbackState();
    const add = (event: PresentationFeedbackEvent): void => {
      const outcome = recordPresentationFeedback(state, event);
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      state = outcome.state;
    };
    add(feedbackEvent({ eventKey: "u1", kind: "used", principalId: "p1" }));
    add(feedbackEvent({ eventKey: "u2", kind: "used", principalId: "p2" }));
    add(feedbackEvent({ eventKey: "o1", kind: "outdated", principalId: "p1" }));

    const aggregate = explainFeedbackRanking(state, { scopeId: SCOPE, targetId: "belief-1" });
    expect(aggregate.counts.used).toBe(2);
    expect(aggregate.counts.outdated).toBe(1);
    expect(aggregate.multiplier).toBeCloseTo(1 + 2 * 0.12 - 0.12, 6);
    expect(aggregate.openOutdatedReviews).toBe(1);
    expect(aggregate.standingChanged).toBe(false);

    const onlyP1 = explainFeedbackRanking(state, {
      scopeId: SCOPE,
      targetId: "belief-1",
      principalId: "p1",
    });
    expect(onlyP1.counts.used).toBe(1);
    expect(onlyP1.counts.outdated).toBe(1);
    expect(onlyP1.multiplier).toBe(1.0);

    const onlyP2 = computeFeedbackRankingMultiplier(state, {
      scopeId: SCOPE,
      targetId: "belief-1",
      principalId: "p2",
    });
    expect(onlyP2).toBeCloseTo(1.12, 6);

    const flags = listOutdatedReviewFlags(state, { scopeId: SCOPE, targetId: "belief-1" });
    expect(flags).toHaveLength(1);
    expect(flags[0]?.withdrawalFabricated).toBe(false);
    expect(flags[0]?.standingChanged).toBe(false);
    expect(flags[0]?.evidenceMutated).toBe(false);
    expect(flags[0]?.policyMutated).toBe(false);
  });

  test("snapshot replay is deterministic and tamper-evident", () => {
    const outcome = recordPresentationFeedback(
      emptyPresentationFeedbackState(),
      feedbackEvent({ eventKey: "snap-1", kind: "known" }),
    );
    if (outcome.status !== "accepted") throw new Error("expected accepted");
    const snapshot = snapshotPresentationFeedback(outcome.state);
    expect(snapshot.schema).toBe(PRESENTATION_FEEDBACK_SCHEMA);
    expect(snapshot.digest).toMatch(/^[0-9a-f]{64}$/u);
    const replayed = replayPresentationFeedback(snapshot);
    expect(replayed).toEqual(outcome.state);
    expect(presentationFeedbackFingerprint(replayed.entries[0]!.event)).toBe(
      presentationFeedbackFingerprint(outcome.state.entries[0]!.event),
    );
    expect(presentationFeedbackKey(replayed.entries[0]!.event)).toBe(
      outcome.key,
    );

    const tampered = {
      ...snapshot,
      entries: snapshot.entries.map((entry) => ({
        ...entry,
        event: { ...entry.event, targetId: "belief-tampered" },
      })),
    };
    expect(() => replayPresentationFeedback(tampered)).toThrow(/digest mismatch/u);
    expect(() =>
      replayPresentationFeedback({
        ...snapshot,
        schema: "cortex/presentation-feedback@9" as typeof PRESENTATION_FEEDBACK_SCHEMA,
      }),
    ).toThrow(/unsupported feedback snapshot schema/u);
  });

  test("PresentationFeedbackLedger wrapper records, ranks and snapshots", () => {
    const ledger = new PresentationFeedbackLedger();
    const first = ledger.record(feedbackEvent({ eventKey: "wrap-1", kind: "used" }));
    expect(first.status).toBe("accepted");
    const second = ledger.record(feedbackEvent({ eventKey: "wrap-1", kind: "used" }));
    expect(second.status).toBe("duplicate");
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.rankingMultiplier(SCOPE, "belief-1")).toBeCloseTo(1.12, 6);
    const restored = PresentationFeedbackLedger.fromSnapshot(ledger.snapshot());
    expect(restored.state).toEqual(ledger.state);
  });

  test("feedback never mutates signed standing, evidence bytes or policy authority", async () => {
    const fx = await setupSignedRecords();
    const beliefBefore = JSON.stringify(fx.engine.getBelief(fx.belief.id));
    const evidenceBefore = JSON.stringify(fx.engine.getEvidence(fx.evidence.id));
    const scopeBefore = JSON.stringify(fx.engine.getScope(fx.scope.id));
    expect(fx.engine.getBelief(fx.belief.id)?.standing).toBe("accepted");

    let state: PresentationFeedbackState = emptyPresentationFeedbackState();
    const target = curationRecordFromBelief(fx.belief);
    for (const [index, kind] of (
      ["used", "known", "irrelevant", "outdated"] as const
    ).entries()) {
      const outcome = recordPresentationFeedback(
        state,
        feedbackEvent({
          scopeId: fx.scope.id,
          targetId: fx.belief.id,
          principalId: fx.agent.principalId,
          eventKey: `signed-${index}`,
          kind,
          targetType: "belief",
        }),
      );
      expect(outcome.status).toBe("accepted");
      if (outcome.status !== "accepted") throw new Error("expected accepted");
      expect(outcome.standingChanged).toBe(false);
      expect(outcome.evidenceMutated).toBe(false);
      expect(outcome.policyMutated).toBe(false);
      state = outcome.state;
    }

    const multiplier = computeFeedbackRankingMultiplier(state, {
      scopeId: fx.scope.id,
      targetId: fx.belief.id,
    });
    expect(multiplier).toBeGreaterThanOrEqual(FEEDBACK_MULTIPLIER_MIN);
    expect(multiplier).toBeLessThanOrEqual(FEEDBACK_MULTIPLIER_MAX);

    // Outdated is review-only: it did not hide the signed record either.
    const ledger = new CurationOverlayLedger({ now: () => NOW });
    expect(ledger.resolveRecord(target).visible).toBe(true);
    expect(listOutdatedReviewFlags(state, { scopeId: fx.scope.id })).toEqual([
      expect.objectContaining({
        status: "open",
        reviewOnly: true,
        withdrawalFabricated: false,
        standingChanged: false,
      }),
    ]);

    expect(JSON.stringify(fx.engine.getBelief(fx.belief.id))).toBe(beliefBefore);
    expect(JSON.stringify(fx.engine.getEvidence(fx.evidence.id))).toBe(evidenceBefore);
    expect(JSON.stringify(fx.engine.getScope(fx.scope.id))).toBe(scopeBefore);
    expect(fx.engine.getBelief(fx.belief.id)?.standing).toBe("accepted");
  });
});

// ---------------------------------------------------------------------------
// Reversible curation overlays
// ---------------------------------------------------------------------------

describe("p65 reversible curation overlays", () => {
  test("soft_edit preserves the original verbatim quote and original content", () => {
    const target = descriptor();
    const ledger = new CurationOverlayLedger({ now: () => NOW });
    const quote = "  dual-write window  ";
    const edit = ledger.softEdit({
      ...target,
      principalId: CURATOR,
      displayText: "Billing cutover: dual-write window shown for annotators",
      originalQuote: quote,
      recordedAt: NOW,
      eventKey: "edit-1",
    });
    expect(edit.kind).toBe("soft_edit");
    expect(edit.displayText).toBe("Billing cutover: dual-write window shown for annotators");
    expect(edit.annotation).toBe(edit.displayText);
    expect(edit.originalQuote).toBe(quote);
    expect(edit.originalQuoteHash).toBe(sha256Hex(quote));
    expect(edit.verbatimQuotePreserved).toBe(true);
    expect(edit.reversible).toBe(true);
    expect(edit.standingChanged).toBe(false);
    expect(edit.evidenceMutated).toBe(false);
    expect(edit.policyMutated).toBe(false);

    const projection = ledger.resolveRecord(target);
    expect(projection.visible).toBe(true);
    expect(projection.hiddenByOverlay).toBe(false);
    expect(projection.displayText).toBe(edit.displayText);
    expect(projection.displayContent).toBe(edit.displayText);
    expect(projection.verbatimQuotePreserved).toBe(true);
    expect(projection.originalQuote).toBe(quote);
    expect(projection.originalQuoteHash).toBe(sha256Hex(quote));
    expect(projection.verbatimContent).toBe(target.content);
    expect(projection.originalContentHash).toBe(target.contentHash);
    expect(projection.standingChanged).toBe(false);
    expect(projection.evidenceMutated).toBe(false);
    expect(projection.policyMutated).toBe(false);

    const replay = ledger.softEdit({
      ...target,
      principalId: CURATOR,
      displayText: edit.displayText!,
      originalQuote: quote,
      recordedAt: NOW + 5,
      eventKey: "edit-1",
    });
    expect(replay.id).toBe(edit.id);
    expect(ledger.size).toBe(1);
    expect(() =>
      ledger.softEdit({
        ...target,
        principalId: CURATOR,
        displayText: "different annotation",
        originalQuote: quote,
        recordedAt: NOW,
        eventKey: "edit-1",
      }),
    ).toThrow(/conflicts/u);
    expect(ledger.size).toBe(1);
  });

  test("soft_invalidate hides from default recall and restore roundtrips exactly with causal history", () => {
    const target = descriptor();
    const sibling = descriptor({
      targetId: "belief-sibling",
      claimKey: "billing.sibling",
      contentHash: sha256Hex("a sibling belief that stays visible"),
      content: "a sibling belief that stays visible",
    });
    const ledger = new CurationOverlayLedger({ now: () => NOW });
    const quote = "dual-write window";
    const edit = ledger.softEdit({
      ...target,
      principalId: CURATOR,
      annotation: "Annotated billing cutover",
      originalQuote: quote,
      recordedAt: NOW,
      eventKey: "edit-rt",
    });
    const invalidation = ledger.softInvalidate({
      ...target,
      principalId: CURATOR,
      reason: "temporarily too noisy for the default view",
      recordedAt: NOW + 1,
      eventKey: "invalidate-rt",
    });
    expect(invalidation.kind).toBe("soft_invalidate");
    expect(invalidation.reversible).toBe(true);

    const hidden = ledger.resolveRecord(target);
    expect(hidden.visible).toBe(false);
    expect(hidden.hiddenByOverlay).toBe(true);
    expect(hidden.tombstoned).toBe(false);
    expect(hidden.activeInvalidationOverlayId).toBe(invalidation.id);
    expect(hidden.activeEditOverlayId).toBe(edit.id);
    expect(hidden.displayContent).toBeUndefined();
    expect(ledger.filterDefaultRecall([target, sibling]).map((p) => p.targetId)).toEqual([
      "belief-sibling",
    ]);

    // Rejections leave the ledger unchanged.
    expect(
      ledger.restore({
        overlayId: edit.id,
        principalId: CURATOR,
        recordedAt: NOW + 2,
      }).status,
    ).toBe("rejected");
    const notInvalidated = ledger.restore({
      overlayId: edit.id,
      principalId: CURATOR,
      recordedAt: NOW + 2,
    });
    expect(notInvalidated.status).toBe("rejected");
    if (notInvalidated.status === "rejected") {
      expect(notInvalidated.reason).toBe("not_invalidated");
    }
    const missing = ledger.restore({
      overlayId: "ov_missing",
      principalId: CURATOR,
      recordedAt: NOW + 2,
    });
    expect(missing.status).toBe("rejected");
    if (missing.status === "rejected") expect(missing.reason).toBe("overlay_not_found");
    const wrongScope = ledger.restore({
      overlayId: invalidation.id,
      scopeId: OTHER_SCOPE,
      principalId: CURATOR,
      recordedAt: NOW + 2,
    });
    expect(wrongScope.status).toBe("rejected");
    if (wrongScope.status === "rejected") expect(wrongScope.reason).toBe("scope_mismatch");
    const wrongAnchor = ledger.restore({
      overlayId: invalidation.id,
      contentHash: sha256Hex("different content"),
      principalId: CURATOR,
      recordedAt: NOW + 2,
    });
    expect(wrongAnchor.status).toBe("rejected");
    if (wrongAnchor.status === "rejected") expect(wrongAnchor.reason).toBe("anchor_mismatch");
    expect(ledger.size).toBe(2);

    const restored = ledger.restore({
      overlayId: invalidation.id,
      principalId: CURATOR,
      reason: "curator restored default visibility",
      recordedAt: NOW + 3,
      eventKey: "restore-rt",
    });
    expect(restored.status).toBe("restored");
    if (restored.status !== "restored") throw new Error("expected restored");
    expect(restored.duplicate).toBe(false);
    expect(restored.restoredOverlayId).toBe(invalidation.id);
    expect(restored.restoredOverlay).toEqual(invalidation);
    expect(restored.record.kind).toBe("restore");
    expect(restored.record.restoresOverlayId).toBe(invalidation.id);
    expect(restored.record.causalParentId).toBe(invalidation.id);
    expect(restored.causalChain).toEqual([edit.id, invalidation.id, restored.record.id]);
    expect(restored.history.map((entry) => entry.id)).toEqual([
      edit.id,
      invalidation.id,
      restored.record.id,
    ]);
    expect(restored.tombstoned).toBe(false);
    expect(restored.standingChanged).toBe(false);
    expect(restored.evidenceMutated).toBe(false);
    expect(restored.policyMutated).toBe(false);
    expect(ledger.causalChainFor(restored.record.id)).toEqual([
      edit.id,
      invalidation.id,
      restored.record.id,
    ]);
    expect(ledger.historyForOverlay(restored.record.id).map((entry) => entry.kind)).toEqual([
      "soft_edit",
      "soft_invalidate",
      "restore",
    ]);

    const visible = ledger.resolveRecord(target);
    expect(visible.visible).toBe(true);
    expect(visible.hiddenByOverlay).toBe(false);
    expect(visible.lastRestoreOverlayId).toBe(restored.record.id);
    expect(visible.activeEditOverlayId).toBe(edit.id);
    expect(visible.displayText).toBe(edit.displayText);
    expect(visible.originalQuote).toBe(quote);
    expect(visible.verbatimContent).toBe(target.content);
    expect(ledger.filterDefaultRecall([target, sibling]).map((p) => p.targetId)).toEqual([
      "belief-old",
      "belief-sibling",
    ]);

    const duplicate = ledger.restore({
      overlayId: invalidation.id,
      principalId: CURATOR,
      reason: "curator restored default visibility",
      recordedAt: NOW + 4,
      eventKey: "restore-rt",
    });
    expect(duplicate.status).toBe("duplicate");
    if (duplicate.status !== "duplicate") throw new Error("expected duplicate");
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.record.id).toBe(restored.record.id);
    expect(duplicate.causalChain).toEqual(restored.causalChain);
    expect(ledger.size).toBe(3);

    const already = ledger.restore({
      overlayId: invalidation.id,
      principalId: CURATOR,
      recordedAt: NOW + 5,
    });
    expect(already.status).toBe("rejected");
    if (already.status === "rejected") expect(already.reason).toBe("already_restored");
    expect(ledger.size).toBe(3);
  });

  test("overlays survive reprocessing through content-hash + claim-key anchors", () => {
    const original = descriptor({ targetId: "belief-old" });
    const ledger = new CurationOverlayLedger({ now: () => NOW });
    const edit = ledger.softEdit({
      ...original,
      principalId: CURATOR,
      displayText: "Reprocess-safe annotation",
      originalQuote: original.content!,
      recordedAt: NOW,
      eventKey: "edit-reprocess",
    });
    const invalidation = ledger.softInvalidate({
      ...original,
      principalId: CURATOR,
      reason: "hidden while the source is re-ingested",
      recordedAt: NOW + 1,
      eventKey: "invalidate-reprocess",
    });

    const reprocessed: CurationRecordDescriptor = {
      scopeId: SCOPE,
      targetId: "belief-new",
      targetType: "belief",
      contentHash: original.contentHash,
      claimKey: original.claimKey,
      content: original.content,
    };
    const hiddenNew = ledger.resolveRecord(reprocessed);
    expect(hiddenNew.visible).toBe(false);
    expect(hiddenNew.hiddenByOverlay).toBe(true);
    expect(hiddenNew.activeEditOverlayId).toBe(edit.id);
    expect(hiddenNew.activeInvalidationOverlayId).toBe(invalidation.id);
    expect(hiddenNew.history.map((entry) => entry.id)).toEqual([edit.id, invalidation.id]);

    const result = ledger.reprocess([reprocessed]);
    expect(result.preserved.map((entry) => entry.overlayId)).toEqual([
      edit.id,
      invalidation.id,
    ]);
    for (const entry of result.preserved) {
      expect(entry.originalTargetId).toBe("belief-old");
      expect(entry.currentTargetId).toBe("belief-new");
      expect(entry.matchedBy).toBe("content_hash_and_claim_key");
    }
    expect(result.unmatchedOverlayIds).toEqual([]);
    expect(result.projections[0]?.hiddenByOverlay).toBe(true);
    expect(result.projections[0]?.visible).toBe(false);

    // Discriminating anchors: a changed claim key, content hash or scope does not match.
    expect(
      ledger.resolveRecord({ ...reprocessed, targetId: "belief-new", claimKey: "billing.other" })
        .visible,
    ).toBe(true);
    expect(
      ledger.resolveRecord({
        ...reprocessed,
        targetId: "belief-new",
        contentHash: sha256Hex("changed content"),
      }).visible,
    ).toBe(true);
    expect(
      ledger.resolveRecord({ ...reprocessed, targetId: "belief-new", scopeId: OTHER_SCOPE })
        .visible,
    ).toBe(true);
    expect(
      ledger.resolveRecord({ ...reprocessed, targetId: "belief-new", claimKey: "billing.other" })
        .hiddenByOverlay,
    ).toBe(false);

    const restored = ledger.restore({
      scopeId: SCOPE,
      targetId: "belief-new",
      targetType: "belief",
      contentHash: original.contentHash,
      claimKey: original.claimKey,
      content: original.content,
      principalId: CURATOR,
      recordedAt: NOW + 2,
      eventKey: "restore-reprocess",
    });
    expect(restored.status).toBe("restored");
    if (restored.status !== "restored") throw new Error("expected restored");
    expect(restored.targetId).toBe("belief-new");
    expect(restored.causalChain).toEqual([edit.id, invalidation.id, restored.record.id]);

    const visible = ledger.resolveRecord(reprocessed);
    expect(visible.visible).toBe(true);
    expect(visible.hiddenByOverlay).toBe(false);
    expect(visible.displayText).toBe("Reprocess-safe annotation");
    expect(visible.originalQuote).toBe(original.content);

    const anyRestore = restored.status === "restored" ? restored.record : undefined;
    const snapshot = ledger.snapshot();
    expect(snapshot.schema).toBe(CURATION_OVERLAY_SCHEMA);
    expect(snapshot.records.map((entry) => entry.id)).toEqual([
      edit.id,
      invalidation.id,
      anyRestore!.id,
    ]);
    const replayed = CurationOverlayLedger.fromSnapshot(snapshot);
    expect(replayed.resolveRecord(reprocessed).visible).toBe(true);
    expect(replayed.resolveRecord(reprocessed).displayText).toBe("Reprocess-safe annotation");
    expect(replayed.entries).toEqual(ledger.entries);

    const tampered = {
      ...snapshot,
      records: snapshot.records.map((entry, index) =>
        index === 0 ? { ...entry, displayText: "tampered" } : entry,
      ),
    };
    expect(() => CurationOverlayLedger.fromSnapshot(tampered)).toThrow(/digest mismatch/u);
  });

  test("tombstones dominate curation: value/claim tombstones block restore for reindexed ids", () => {
    const original = descriptor({
      targetId: "belief-old",
      content: "The billing cutover lands on 2027-01-15 with a dual-write window for all invoices.",
    });
    const makeLedger = (tombstones: Array<{ scopeId: string; valueHash?: string; targetId?: string; id?: string; reason?: string }>) =>
      new CurationOverlayLedger({ now: () => NOW, tombstones });
    const ledger = makeLedger([
      {
        id: "ts_value",
        scopeId: SCOPE,
        valueHash: normalizeValueKey(original.content!),
        reason: "forgotten value",
      },
    ]);
    const invalidation = ledger.softInvalidate({
      ...original,
      principalId: CURATOR,
      reason: "hidden pending restore",
      recordedAt: NOW,
      eventKey: "inv-value",
    });
    const valueBlocked = ledger.restore({
      scopeId: SCOPE,
      targetId: "belief-reprocessed",
      targetType: "belief",
      contentHash: original.contentHash,
      claimKey: original.claimKey,
      content: original.content,
      principalId: CURATOR,
      recordedAt: NOW + 1,
    });
    expect(valueBlocked.status).toBe("rejected");
    if (valueBlocked.status === "rejected") {
      expect(valueBlocked.reason).toBe("target_tombstoned");
      expect(valueBlocked.tombstone?.matchedBy).toBe("value_key");
      expect(valueBlocked.tombstone?.tombstoneId).toBe("ts_value");
    }
    expect(ledger.size).toBe(1);
    const blockedProjection = ledger.resolveRecord({
      ...original,
      targetId: "belief-reprocessed",
    });
    expect(blockedProjection.visible).toBe(false);
    expect(blockedProjection.tombstoned).toBe(true);
    expect(blockedProjection.tombstone?.matchedBy).toBe("value_key");

    const claimLedger = makeLedger([
      {
        id: "ts_claim",
        scopeId: SCOPE,
        valueHash: normalizeClaimValueKey(original.claimKey!, original.content!),
        reason: "forgotten claim value",
      },
    ]);
    const claimInv = claimLedger.softInvalidate({
      ...original,
      principalId: CURATOR,
      reason: "hidden pending restore",
      recordedAt: NOW,
      eventKey: "inv-claim",
    });
    const claimBlocked = claimLedger.restore({
      overlayId: claimInv.id,
      content: original.content,
      principalId: CURATOR,
      recordedAt: NOW + 1,
    });
    expect(claimBlocked.status).toBe("rejected");
    if (claimBlocked.status === "rejected") {
      expect(claimBlocked.reason).toBe("target_tombstoned");
      expect(claimBlocked.tombstone?.matchedBy).toBe("claim_value_key");
      expect(claimBlocked.tombstone?.tombstoneId).toBe("ts_claim");
    }

    // Positive control: a tombstone in another scope does not block restore.
    const otherScopeLedger = makeLedger([
      {
        id: "ts_other_scope",
        scopeId: OTHER_SCOPE,
        valueHash: normalizeValueKey(original.content!),
      },
    ]);
    const otherInv = otherScopeLedger.softInvalidate({
      ...original,
      principalId: CURATOR,
      reason: "hidden pending restore",
      recordedAt: NOW,
      eventKey: "inv-other",
    });
    const allowed = otherScopeLedger.restore({
      overlayId: otherInv.id,
      content: original.content,
      principalId: CURATOR,
      recordedAt: NOW + 1,
    });
    expect(allowed.status).toBe("restored");
    expect(otherScopeLedger.resolveRecord(original).visible).toBe(true);
  });

  test("real forget/tombstone blocks curation restore; edited signed records stay untouched", async () => {
    const fx = await setupSignedRecords();
    const beliefBefore = JSON.stringify(fx.engine.getBelief(fx.belief.id));
    const evidenceBefore = JSON.stringify(fx.engine.getEvidence(fx.evidence.id));
    const scopeBefore = JSON.stringify(fx.engine.getScope(fx.scope.id));
    const target = curationRecordFromBelief(fx.belief);
    const ledger = new CurationOverlayLedger({
      now: () => NOW,
      gateway: fx.engine.writeGateway,
    });
    const oracle = createGatewayTombstoneOracle(fx.engine.writeGateway);
    expect(oracle({ scopeId: fx.scope.id, targetIds: [fx.belief.id], contentHash: fx.belief.contentHash })).toBeUndefined();

    const edit = ledger.softEdit({
      ...target,
      principalId: CURATOR,
      displayText: "Display-only annotation",
      originalQuote: "dual-write window",
      recordedAt: NOW,
      eventKey: "signed-edit",
    });
    const invalidation = ledger.softInvalidate({
      ...target,
      principalId: CURATOR,
      reason: "temporarily hide from default recall",
      recordedAt: NOW + 1,
      eventKey: "signed-invalid",
    });

    expect(JSON.stringify(fx.engine.getBelief(fx.belief.id))).toBe(beliefBefore);
    expect(JSON.stringify(fx.engine.getEvidence(fx.evidence.id))).toBe(evidenceBefore);
    expect(JSON.stringify(fx.engine.getScope(fx.scope.id))).toBe(scopeBefore);
    expect(ledger.resolveRecord(target).visible).toBe(false);

    fx.engine.forget(
      {
        scopeId: fx.scope.id,
        beliefId: fx.belief.id,
        reason: "permanent forget",
        cryptoShred: true,
      },
      fx.human,
    );
    expect(fx.engine.getBelief(fx.belief.id)?.standing).toBe("retracted");

    const blocked = ledger.restore({
      overlayId: invalidation.id,
      principalId: CURATOR,
      content: fx.content,
      recordedAt: NOW + 2,
    });
    expect(blocked.status).toBe("rejected");
    if (blocked.status === "rejected") {
      expect(blocked.reason).toBe("target_tombstoned");
      expect(blocked.tombstone?.matchedBy).toBe("target_id");
      expect(blocked.history.map((entry) => entry.id)).toEqual([
        edit.id,
        invalidation.id,
      ]);
    }
    expect(ledger.size).toBe(2);
    expect(ledger.historyForOverlay(invalidation.id).map((entry) => entry.kind)).toEqual([
      "soft_edit",
      "soft_invalidate",
    ]);

    const projection = ledger.resolveRecord(target);
    expect(projection.tombstoned).toBe(true);
    expect(projection.visible).toBe(false);
    expect(projection.tombstone?.matchedBy).toBe("target_id");
    expect(projection.standingChanged).toBe(false);
    expect(projection.evidenceMutated).toBe(false);
    expect(projection.policyMutated).toBe(false);

    // Also proves evidence descriptors work with content-hash anchors.
    const evidenceTarget = curationRecordFromEvidence(fx.evidence);
    const evidenceLedger = new CurationOverlayLedger({ now: () => NOW });
    const evidenceInv = evidenceLedger.softInvalidate({
      ...evidenceTarget,
      principalId: CURATOR,
      reason: "hide an evidence preview",
      recordedAt: NOW,
      eventKey: "evidence-inv",
    });
    expect(evidenceLedger.resolveRecord(evidenceTarget).hiddenByOverlay).toBe(true);
    const evidenceRestore = evidenceLedger.restore({
      overlayId: evidenceInv.id,
      principalId: CURATOR,
      recordedAt: NOW + 1,
    });
    expect(evidenceRestore.status).toBe("restored");
    expect(evidenceLedger.resolveRecord(evidenceTarget).visible).toBe(true);
    expect(curationAnchorKey({
      scopeId: evidenceTarget.scopeId,
      targetType: "evidence",
      contentHash: evidenceTarget.contentHash,
    })).toContain("evidence");
  });
});
