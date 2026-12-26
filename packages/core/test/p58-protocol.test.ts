/**
 * Wave 58 §5 (spec 24 §5) — transport-neutral handoff protocol tests.
 *
 * Focused controls for:
 *  - portable, content-free task keys across working directories and remote forms;
 *  - scoped recipient grants: wrong recipient, expired/bounded TTL, sender !=
 *    recipient, named target principal and no approval-authority transfer;
 *  - revoked access hides evidence;
 *  - explicit acknowledgment, JSON cursor persistence, crash-before-ack safe
 *    redelivery without duplicate warnings;
 *  - at-most-once warning per five-tuple and a fresh warning after dismissal
 *    when decisionRevision changes;
 *  - old-daemon degradation on HTTP 404/501 or missing capability flag with no
 *    mutation and no secret leakage.
 */

import { describe, expect, test } from "bun:test";

import {
  CONTINUITY_EVENT_TYPES,
  CONTINUITY_SCHEMA,
} from "../src/continuity-contract.ts";
import {
  HANDOFF_DELIVERY_STATE_VERSION,
  LEGACY_DAEMON_UNSUPPORTED_REASON,
  PORTABLE_TASK_KEY_PREFIX,
  RECIPIENT_GRANT_DEFAULT_TTL_MS,
  RECIPIENT_GRANT_MAX_TTL_MS,
  RECIPIENT_GRANT_SCHEMA,
  advanceDeliveryCursor,
  createHandoffDeliveryState,
  createRecipientGrantRequest,
  derivePortableTaskKey,
  handoffWarningDedupKey,
  negotiateContinuityCapabilities,
  normalizePortableTaskKeyParts,
  planRedeliveryOnCrash,
  readHandoffCursor,
  shouldEmitChangeWarning,
  validateRecipientGrant,
  type HandoffAcknowledgeEvent,
  type HandoffDeliveryState,
  type HandoffDeliverEvent,
  type HandoffDismissWarningEvent,
  type HandoffSourceRef,
  type HandoffWarningQuery,
} from "../src/p58-handoff-protocol.ts";

const NOW = 1_800_000_000_000;
const SCOPE = "scope-workshop";
const OTHER_SCOPE = "scope-other";
const ALICE = "alice";
const BOB = "bob";
const CAROL = "carol";
const ACTION = "apply_exception";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function reload<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeTaskKey(overrides: Partial<Parameters<typeof derivePortableTaskKey>[0]> = {}): string {
  return derivePortableTaskKey({
    repoRootOrRemote: "https://github.com/org/repo.git",
    branchOrTaskSlug: "feature/handoff",
    scopeId: SCOPE,
    ...overrides,
  });
}

const TASK_KEY = makeTaskKey();

function sourceRef(
  evidenceId = "ev_handoff_1",
  overrides: Partial<HandoffSourceRef> = {},
): HandoffSourceRef {
  return {
    scopeId: SCOPE,
    evidenceId,
    contentHash: "a".repeat(64),
    beliefId: "belief_handoff_1",
    ...overrides,
  };
}

describe("p58 portable task key", () => {
  test("portable task key is identical across two cwds, remote spellings and is content-free", () => {
    const fromRepoRoot = deepFreeze({
      repoRootOrRemote: ".",
      cwd: "/work/project",
      branchOrTaskSlug: "refs/heads/feature/Handoff",
      scopeId: SCOPE,
    });
    const fromNestedCwd = deepFreeze({
      repoRootOrRemote: "../..",
      cwd: "/work/project/packages/core",
      branchOrTaskSlug: "feature//Handoff/",
      scopeId: SCOPE,
    });
    const beforeRoot = JSON.stringify(fromRepoRoot);
    const beforeNested = JSON.stringify(fromNestedCwd);

    const keyFromRoot = derivePortableTaskKey(fromRepoRoot);
    const keyFromNested = derivePortableTaskKey(fromNestedCwd);
    expect(keyFromNested).toBe(keyFromRoot);
    expect(derivePortableTaskKey(fromRepoRoot)).toBe(keyFromRoot);
    expect(keyFromRoot).toMatch(/^cortex\/task-key@1:[0-9a-f]{64}$/u);
    expect(keyFromRoot.startsWith(PORTABLE_TASK_KEY_PREFIX)).toBe(true);
    expect(normalizePortableTaskKeyParts(fromRepoRoot)).toEqual({
      repoKind: "local",
      repo: "/work/project",
      branchOrTaskSlug: "feature/Handoff",
      scopeId: SCOPE,
    });
    for (const raw of ["/work/project", "packages", "feature", "Handoff", SCOPE]) {
      expect(keyFromRoot).not.toContain(raw);
    }
    expect(JSON.stringify(fromRepoRoot)).toBe(beforeRoot);
    expect(JSON.stringify(fromNestedCwd)).toBe(beforeNested);

    const https = derivePortableTaskKey({
      repoRootOrRemote:
        "https://user:secret-token@github.com/Org/Repo.git?ref=main#frag",
      branchOrTaskSlug: "feature/Handoff",
      scopeId: SCOPE,
    });
    const scp = derivePortableTaskKey({
      repoRootOrRemote: "git@github.com:org/repo.git",
      branchOrTaskSlug: "refs/heads/feature/Handoff",
      scopeId: SCOPE,
    });
    const ssh = derivePortableTaskKey({
      repoRootOrRemote: "ssh://git@github.com:22/Org/Repo",
      branchOrTaskSlug: "feature//Handoff/",
      scopeId: SCOPE,
    });
    expect(scp).toBe(https);
    expect(ssh).toBe(https);
    expect(https).not.toContain("secret-token");
    expect(https).not.toContain("github");

    const otherScopeKey = derivePortableTaskKey({
      repoRootOrRemote: "https://github.com/org/repo.git",
      branchOrTaskSlug: "feature/handoff",
      scopeId: OTHER_SCOPE,
    });
    const otherBranchKey = derivePortableTaskKey({
      repoRootOrRemote: "https://github.com/org/repo.git",
      branchOrTaskSlug: "feature/other",
      scopeId: SCOPE,
    });
    const otherRepoKey = derivePortableTaskKey({
      repoRootOrRemote: "https://github.com/org/other.git",
      branchOrTaskSlug: "feature/handoff",
      scopeId: SCOPE,
    });
    expect(otherScopeKey).not.toBe(https);
    expect(otherBranchKey).not.toBe(https);
    expect(otherRepoKey).not.toBe(https);

    expect(() =>
      derivePortableTaskKey({
        repoRootOrRemote: "   ",
        branchOrTaskSlug: "feature/handoff",
        scopeId: SCOPE,
      }),
    ).toThrow();
    expect(() =>
      derivePortableTaskKey({
        repoRootOrRemote: "https://github.com/org/repo.git",
        branchOrTaskSlug: "   ",
        scopeId: SCOPE,
      }),
    ).toThrow();
    expect(() =>
      derivePortableTaskKey({
        repoRootOrRemote: "https://github.com/org/repo.git",
        branchOrTaskSlug: "feature/handoff",
        scopeId: "*",
      }),
    ).toThrow();
  });
});

function makeGrant(overrides: Record<string, unknown> = {}) {
  return createRecipientGrantRequest({
    scopeId: SCOPE,
    senderPrincipalId: ALICE,
    recipientPrincipalId: BOB,
    taskKey: TASK_KEY,
    now: NOW,
    ttlMs: 60_000,
    ...overrides,
  } as Parameters<typeof createRecipientGrantRequest>[0]);
}

describe("p58 scoped recipient grants", () => {
  test("grant payload names explicit recipient, bounds TTL and never transfers approval authority", () => {
    const frozenInput = deepFreeze({
      scopeId: SCOPE,
      senderPrincipalId: ALICE,
      recipientPrincipalId: BOB,
      taskKey: TASK_KEY,
      now: NOW,
      ttlMs: 60_000,
      approvalAuthorityTransferred: true,
    });
    const before = JSON.stringify(frozenInput);
    const grant = makeGrant({ approvalAuthorityTransferred: true });
    expect(grant.schema).toBe(RECIPIENT_GRANT_SCHEMA);
    expect(grant.senderPrincipalId).toBe(ALICE);
    expect(grant.recipientPrincipalId).toBe(BOB);
    expect(grant.scopeId).toBe(SCOPE);
    expect(grant.taskKey).toBe(TASK_KEY);
    expect(grant.issuedAt).toBe(NOW);
    expect(grant.expiresAt).toBe(NOW + 60_000);
    expect(grant.ttlMs).toBe(60_000);
    expect(grant.approvalAuthorityTransferred).toBe(false);
    expect(grant.approvalAuthority).toBe("sender_retained");
    expect(grant.purpose).toBe("handoff_delivery_only");
    expect(grant.canApprove).toBe(false);
    expect(grant.grantId).toMatch(/^rgrant_[0-9a-f]{32}$/u);
    expect(JSON.parse(JSON.stringify(grant))).toEqual(grant);
    expect(JSON.stringify(frozenInput)).toBe(before);
    expect(Object.isFrozen(grant)).toBe(false);

    const frozenGrant = deepFreeze(reload(grant));
    const context = deepFreeze({
      now: NOW + 1_000,
      scopeId: SCOPE,
      taskKey: TASK_KEY,
      recipientPrincipalId: BOB,
    });
    const valid = validateRecipientGrant(frozenGrant, context);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.grant.recipientPrincipalId).toBe(BOB);
      expect(valid.approvalAuthorityTransferred).toBe(false);
      expect(valid.transfersApprovalAuthority).toBe(false);
      expect(valid.expiresAt).toBe(NOW + 60_000);
    }
    expect(validateRecipientGrant(frozenGrant, NOW + 1_000).ok).toBe(true);

    const namedTarget = createRecipientGrantRequest({
      scopeId: SCOPE,
      sender: ALICE,
      targetPrincipalId: BOB,
      now: NOW,
      ttlMs: 60_000,
    });
    expect(namedTarget.recipientPrincipalId).toBe(BOB);
    expect(namedTarget.senderPrincipalId).toBe(ALICE);

    const defaultTtl = createRecipientGrantRequest({
      scopeId: SCOPE,
      senderPrincipalId: ALICE,
      recipientPrincipalId: BOB,
      now: NOW,
    });
    expect(defaultTtl.ttlMs).toBe(RECIPIENT_GRANT_DEFAULT_TTL_MS);
    expect(defaultTtl.ttlMs).toBeLessThanOrEqual(RECIPIENT_GRANT_MAX_TTL_MS);

    const viaExpiresAt = createRecipientGrantRequest({
      scopeId: SCOPE,
      senderPrincipalId: ALICE,
      recipientPrincipalId: BOB,
      now: NOW,
      expiresAt: NOW + 30_000,
    });
    expect(viaExpiresAt.ttlMs).toBe(30_000);
    expect(viaExpiresAt.expiresAt).toBe(NOW + 30_000);

    expect(() =>
      createRecipientGrantRequest({
        scopeId: SCOPE,
        senderPrincipalId: ALICE,
        recipientPrincipalId: ALICE,
        now: NOW,
        ttlMs: 60_000,
      }),
    ).toThrow();
    expect(() =>
      createRecipientGrantRequest({
        scopeId: SCOPE,
        senderPrincipalId: ALICE,
        now: NOW,
        ttlMs: 60_000,
      }),
    ).toThrow();
    expect(() =>
      createRecipientGrantRequest({
        scopeId: SCOPE,
        senderPrincipalId: ALICE,
        recipientPrincipalId: BOB,
        targetPrincipalId: CAROL,
        now: NOW,
        ttlMs: 60_000,
      }),
    ).toThrow();
    expect(() =>
      createRecipientGrantRequest({
        scopeId: "*",
        senderPrincipalId: ALICE,
        recipientPrincipalId: BOB,
        now: NOW,
        ttlMs: 60_000,
      }),
    ).toThrow();
    expect(() =>
      createRecipientGrantRequest({
        scopeId: SCOPE,
        senderPrincipalId: ALICE,
        recipientPrincipalId: BOB,
        now: NOW,
        ttlMs: RECIPIENT_GRANT_MAX_TTL_MS + 1,
      }),
    ).toThrow();
    expect(() =>
      createRecipientGrantRequest({
        scopeId: SCOPE,
        senderPrincipalId: ALICE,
        recipientPrincipalId: BOB,
        now: NOW,
        ttlMs: 0,
      }),
    ).toThrow();
    expect(() =>
      createRecipientGrantRequest({
        scopeId: SCOPE,
        senderPrincipalId: ALICE,
        recipientPrincipalId: BOB,
        now: NOW,
        expiresAt: NOW + RECIPIENT_GRANT_MAX_TTL_MS + 1,
      }),
    ).toThrow();
    expect(() =>
      createRecipientGrantRequest({
        scopeId: SCOPE,
        senderPrincipalId: ALICE,
        recipientPrincipalId: BOB,
        now: NOW,
        ttlMs: 60_000,
        expiresAt: NOW + 30_000,
      }),
    ).toThrow();
  });

  test("wrong recipient, scope/task mismatch, expired grant and tampering are rejected", () => {
    const grant = makeGrant();
    const wrongRecipient = validateRecipientGrant(grant, {
      now: NOW + 1_000,
      scopeId: SCOPE,
      recipientPrincipalId: CAROL,
    });
    expect(wrongRecipient).toMatchObject({
      ok: false,
      reason: "wrong_recipient",
      code: "wrong_recipient",
    });
    expect(
      validateRecipientGrant(grant, {
        now: NOW + 1_000,
        callerPrincipalId: ALICE,
      }),
    ).toMatchObject({ ok: false, reason: "wrong_recipient" });
    expect(
      validateRecipientGrant(grant, {
        now: NOW + 1_000,
        scopeId: OTHER_SCOPE,
        recipientPrincipalId: BOB,
      }),
    ).toMatchObject({ ok: false, reason: "scope_mismatch" });
    expect(
      validateRecipientGrant(grant, {
        now: NOW + 1_000,
        taskKey: makeTaskKey({ branchOrTaskSlug: "feature/other" }),
        recipientPrincipalId: BOB,
      }),
    ).toMatchObject({ ok: false, reason: "task_mismatch" });

    // Half-open validity window: valid at expiresAt - 1, expired at expiresAt.
    expect(
      validateRecipientGrant(grant, {
        now: NOW + 60_000 - 1,
        recipientPrincipalId: BOB,
      }).ok,
    ).toBe(true);
    expect(
      validateRecipientGrant(grant, {
        now: NOW + 60_000,
        recipientPrincipalId: BOB,
      }),
    ).toMatchObject({ ok: false, reason: "expired", code: "expired" });
    expect(
      validateRecipientGrant(grant, {
        now: NOW - 1,
        recipientPrincipalId: BOB,
      }),
    ).toMatchObject({ ok: false, reason: "not_yet_valid" });

    const transferred = validateRecipientGrant(
      deepFreeze({ ...grant, approvalAuthorityTransferred: true }),
      { now: NOW + 1_000, recipientPrincipalId: BOB },
    );
    expect(transferred).toMatchObject({
      ok: false,
      reason: "approval_authority_transferred",
    });
    const canApprove = validateRecipientGrant(
      deepFreeze({ ...grant, canApprove: true }),
      { now: NOW + 1_000, recipientPrincipalId: BOB },
    );
    expect(canApprove).toMatchObject({
      ok: false,
      reason: "approval_authority_transferred",
    });
    const changedRecipient = validateRecipientGrant(
      deepFreeze({ ...grant, recipientPrincipalId: CAROL }),
      { now: NOW + 1_000, recipientPrincipalId: CAROL },
    );
    expect(changedRecipient).toMatchObject({
      ok: false,
      reason: "invalid_grant",
    });
    const changedTtl = validateRecipientGrant(
      deepFreeze({
        ...grant,
        ttlMs: RECIPIENT_GRANT_MAX_TTL_MS + 1,
        expiresAt: NOW + RECIPIENT_GRANT_MAX_TTL_MS + 1,
      }),
      { now: NOW + 1_000, recipientPrincipalId: BOB },
    );
    expect(changedTtl).toMatchObject({ ok: false, reason: "invalid_grant" });
    expect(
      validateRecipientGrant(grant, { now: NOW + 1_000, recipientPrincipalId: BOB })
        .ok,
    ).toBe(true);
  });

  test("revoked access hides evidence for the named recipient", () => {
    const grant = makeGrant();
    const evidence: HandoffSourceRef[] = [
      sourceRef("ev_visible"),
      sourceRef("ev_neighbor", { beliefId: "belief_neighbor" }),
    ];
    const active = validateRecipientGrant(grant, {
      now: NOW + 1_000,
      scopeId: SCOPE,
      taskKey: TASK_KEY,
      recipientPrincipalId: BOB,
    });
    const visibleBefore = active.ok
      ? evidence.filter((ref) => ref.scopeId === active.scopeId)
      : [];
    expect(visibleBefore.map((ref) => ref.evidenceId)).toEqual([
      "ev_visible",
      "ev_neighbor",
    ]);

    const revoked = validateRecipientGrant(grant, {
      now: NOW + 1_000,
      scopeId: SCOPE,
      taskKey: TASK_KEY,
      recipientPrincipalId: BOB,
      revokedPrincipalIds: [BOB],
    });
    expect(revoked).toMatchObject({ ok: false, reason: "revoked", code: "revoked" });
    const visibleAfter = revoked.ok
      ? evidence.filter((ref) => ref.scopeId === revoked.scopeId)
      : [];
    expect(visibleAfter).toEqual([]);

    expect(
      validateRecipientGrant(grant, {
        now: NOW + 500,
        recipientPrincipalId: BOB,
        revokedAt: NOW + 100,
      }),
    ).toMatchObject({ ok: false, reason: "revoked" });
    expect(
      validateRecipientGrant(grant, {
        now: NOW + 500,
        recipientPrincipalId: BOB,
        revokedGrantIds: [grant.grantId],
      }),
    ).toMatchObject({ ok: false, reason: "revoked" });
    expect(
      validateRecipientGrant(deepFreeze({ ...grant, revokedAt: NOW + 200 }), {
        now: NOW + 500,
        recipientPrincipalId: BOB,
      }),
    ).toMatchObject({ ok: false, reason: "revoked" });
    // Before the revocation instant the grant is still usable.
    expect(
      validateRecipientGrant(
        deepFreeze({ ...grant, revokedAt: NOW + 200 }),
        { now: NOW + 100, recipientPrincipalId: BOB },
      ).ok,
    ).toBe(true);
  });
});

function deliverEvent(
  sequence: number,
  overrides: Partial<HandoffDeliverEvent> = {},
): HandoffDeliverEvent {
  return {
    type: "deliver",
    scopeId: SCOPE,
    taskKey: TASK_KEY,
    recipientPrincipalId: BOB,
    senderPrincipalId: ALICE,
    sequence,
    decisionRevision: "rev-1",
    actionKind: ACTION,
    sourceRefs: [sourceRef()],
    deliveredAt: NOW + sequence * 1_000,
    ...overrides,
  };
}

function ackEvent(
  sequence: number,
  overrides: Partial<HandoffAcknowledgeEvent> = {},
): HandoffAcknowledgeEvent {
  return {
    type: "acknowledge",
    scopeId: SCOPE,
    taskKey: TASK_KEY,
    recipientPrincipalId: BOB,
    sequence,
    decisionRevision: "rev-1",
    acknowledgedAt: NOW + sequence * 1_000 + 500,
    delivered: true,
    ...overrides,
  };
}

function dismissEvent(
  decisionRevision: string,
  overrides: Partial<HandoffDismissWarningEvent> = {},
): HandoffDismissWarningEvent {
  return {
    type: "dismiss",
    scopeId: SCOPE,
    taskKey: TASK_KEY,
    recipientPrincipalId: BOB,
    decisionRevision,
    actionKind: ACTION,
    dismissedAt: NOW + 2_000,
    ...overrides,
  };
}

function warningQuery(
  overrides: Partial<HandoffWarningQuery> = {},
): HandoffWarningQuery {
  return {
    scopeId: SCOPE,
    taskKey: TASK_KEY,
    recipientPrincipalId: BOB,
    decisionRevision: "rev-1",
    actionKind: ACTION,
    ...overrides,
  };
}

function selector(overrides: Record<string, string> = {}) {
  return {
    scopeId: SCOPE,
    taskKey: TASK_KEY,
    recipientPrincipalId: BOB,
    ...overrides,
  };
}

describe("p58 cursor persistence and explicit acknowledgment", () => {
  test("delivery never advances a cursor; explicit ack advances it and persists as JSON", () => {
    const initial = deepFreeze(createHandoffDeliveryState());
    expect(JSON.parse(JSON.stringify(initial))).toEqual({
      version: HANDOFF_DELIVERY_STATE_VERSION,
      cursors: [],
    });
    const sessionBefore = JSON.stringify(createHandoffDeliveryState());
    const event1 = deepFreeze(deliverEvent(1));
    const delivered = advanceDeliveryCursor(initial, event1);
    expect(delivered.outcome).toBe("delivered");
    expect(delivered.display).toBe(true);
    expect(delivered.changed).toBe(true);
    expect(delivered.cursor).toBe(0);
    expect(delivered.awaitingSequence).toBe(1);
    expect(delivered.pendingAcks).toEqual([1]);
    expect(delivered.warningKey).toBe(handoffWarningDedupKey(warningQuery()));
    expect(delivered.record?.sequence).toBe(1);
    expect(delivered.state).not.toBe(initial);
    expect(JSON.stringify(createHandoffDeliveryState())).toBe(sessionBefore);

    const afterCrash = deepFreeze(reload(delivered.state));
    expect(afterCrash.cursors).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(afterCrash))).toEqual(afterCrash);
    expect(readHandoffCursor(afterCrash, selector())).toMatchObject({
      cursor: 0,
      awaitingSequence: 1,
      pendingAcks: [1],
      ackedOutOfOrder: [],
      blockedByGap: false,
    });

    const notDelivered = advanceDeliveryCursor(
      afterCrash,
      deepFreeze(ackEvent(1, { delivered: false })),
    );
    expect(notDelivered).toMatchObject({
      outcome: "rejected",
      reason: "not_delivered",
      changed: false,
      display: false,
      cursor: 0,
    });
    expect(notDelivered.state).toBe(afterCrash);

    const revisionConflict = advanceDeliveryCursor(
      afterCrash,
      ackEvent(1, { decisionRevision: "rev-other" }),
    );
    expect(revisionConflict.outcome).toBe("rejected");
    expect(revisionConflict.reason).toBe("revision_conflict");
    expect(revisionConflict.state).toBe(afterCrash);

    const wrongPrincipal = advanceDeliveryCursor(
      afterCrash,
      ackEvent(1, { principal: CAROL }),
    );
    expect(wrongPrincipal.outcome).toBe("rejected");
    expect(wrongPrincipal.reason).toBe("wrong_recipient");

    const acked = advanceDeliveryCursor(afterCrash, deepFreeze(ackEvent(1)));
    expect(acked.outcome).toBe("acknowledged");
    expect(acked.changed).toBe(true);
    expect(acked.display).toBe(false);
    expect(acked.cursor).toBe(1);
    expect(acked.awaitingSequence).toBe(2);
    expect(acked.pendingAcks).toEqual([]);
    expect(acked.acknowledgment).toEqual({
      scopeId: SCOPE,
      taskKey: TASK_KEY,
      recipientPrincipalId: BOB,
      sequence: 1,
      decisionRevision: "rev-1",
      cursor: 1,
      verifiedAt: NOW + 1_500,
    });
    expect(readHandoffCursor(acked.state, selector())).toMatchObject({
      cursor: 1,
      awaitingSequence: 2,
      verifiedAt: NOW + 1_500,
      lastAcknowledgedRevision: "rev-1",
      pendingAcks: [],
    });

    const duplicateAck = advanceDeliveryCursor(
      deepFreeze(reload(acked.state)),
      deepFreeze(ackEvent(1)),
    );
    expect(duplicateAck.outcome).toBe("duplicate_acknowledgment");
    expect(duplicateAck.changed).toBe(false);
    expect(duplicateAck.cursor).toBe(1);
    expect(duplicateAck.acknowledgment?.cursor).toBe(1);

    const replayedDelivery = advanceDeliveryCursor(acked.state, deliverEvent(1));
    expect(replayedDelivery.outcome).toBe("duplicate_delivery");
    expect(replayedDelivery.display).toBe(false);
    expect(replayedDelivery.changed).toBe(false);
    expect(replayedDelivery.cursor).toBe(1);
  });

  test("out-of-order acknowledgment leaves a gap until contiguous, preserving original acks", () => {
    let state = createHandoffDeliveryState();
    state = advanceDeliveryCursor(state, deliverEvent(1)).state;
    state = advanceDeliveryCursor(
      state,
      deliverEvent(2, { decisionRevision: "rev-2" }),
    ).state;
    const outOfOrder = advanceDeliveryCursor(
      state,
      ackEvent(2, { decisionRevision: "rev-2" }),
    );
    expect(outOfOrder.outcome).toBe("acknowledged");
    expect(outOfOrder.cursor).toBe(0);
    expect(outOfOrder.awaitingSequence).toBe(1);
    expect(outOfOrder.pendingAcks).toEqual([1]);
    expect(outOfOrder.ackedOutOfOrder).toEqual([2]);
    expect(outOfOrder.blockedByGap).toBe(true);

    const filled = advanceDeliveryCursor(outOfOrder.state, ackEvent(1));
    expect(filled.cursor).toBe(2);
    expect(filled.awaitingSequence).toBe(3);
    expect(filled.blockedByGap).toBe(false);
    expect(filled.ackedOutOfOrder).toEqual([]);

    const replayAck2 = advanceDeliveryCursor(
      reload(filled.state),
      ackEvent(2, { decisionRevision: "rev-2" }),
    );
    expect(replayAck2.outcome).toBe("duplicate_acknowledgment");
    expect(replayAck2.cursor).toBe(2);
    expect(replayAck2.acknowledgment?.cursor).toBe(0);
  });

  test("crash before explicit ack allows idempotent redelivery without duplicate warnings", () => {
    const first = advanceDeliveryCursor(
      createHandoffDeliveryState(),
      deepFreeze(deliverEvent(1)),
    );
    expect(first.outcome).toBe("delivered");
    expect(first.display).toBe(true);
    const crashed = deepFreeze(reload(first.state));
    const beforePlan = JSON.stringify(crashed);

    const plan = planRedeliveryOnCrash(crashed, selector());
    expect(plan.redeliver).toBe(true);
    expect(plan.display).toBe(false);
    expect(plan.emitWarnings).toEqual([]);
    expect(plan.duplicateWarningsSuppressed).toBe(1);
    expect(plan.deliveries.map((record) => record.sequence)).toEqual([1]);
    expect(plan.pendingAcks).toEqual([1]);
    expect(plan.cursor).toBe(0);
    expect(plan.awaitingSequence).toBe(1);
    expect(plan.requiresExplicitAck).toBe(true);
    expect(plan.changed).toBe(false);
    expect(JSON.stringify(crashed)).toBe(beforePlan);
    expect(shouldEmitChangeWarning(crashed, warningQuery())).toBe(false);

    const replay = advanceDeliveryCursor(crashed, deepFreeze(deliverEvent(1)));
    expect(replay.outcome).toBe("duplicate_delivery");
    expect(replay.display).toBe(false);
    expect(replay.changed).toBe(false);
    expect(replay.state).toBe(crashed);
    expect(replay.cursor).toBe(0);
    expect(replay.pendingAcks).toEqual([1]);

    // Same warning tuple delivered again under a new sequence stays silent too.
    const second = advanceDeliveryCursor(
      crashed,
      deliverEvent(2, { sourceRefs: [sourceRef("ev_job_2")] }),
    );
    expect(second.outcome).toBe("delivered");
    expect(second.display).toBe(false);
    expect(second.changed).toBe(true);
    expect(second.cursor).toBe(0);
    expect(second.pendingAcks).toEqual([1, 2]);
    const planTwo = planRedeliveryOnCrash(reload(second.state), selector());
    expect(planTwo.redeliver).toBe(true);
    expect(planTwo.display).toBe(false);
    expect(planTwo.duplicateWarningsSuppressed).toBe(2);
    expect(planTwo.deliveries.map((record) => record.sequence)).toEqual([1, 2]);

    let drained = advanceDeliveryCursor(second.state, ackEvent(1));
    expect(drained.cursor).toBe(1);
    expect(drained.pendingAcks).toEqual([2]);
    drained = advanceDeliveryCursor(drained.state, ackEvent(2));
    expect(drained.cursor).toBe(2);
    const drainedPlan = planRedeliveryOnCrash(
      deepFreeze(reload(drained.state)),
      selector(),
    );
    expect(drainedPlan.redeliver).toBe(false);
    expect(drainedPlan.display).toBe(false);
    expect(drainedPlan.deliveries).toEqual([]);
    expect(drainedPlan.pendingAcks).toEqual([]);

    // Crash between durable delivery and first warning render: redelivery shows
    // the warning once, then suppresses it.
    const hidden = advanceDeliveryCursor(
      createHandoffDeliveryState(),
      deliverEvent(1, { displayed: false, decisionRevision: "rev-hidden" }),
    );
    expect(hidden.outcome).toBe("delivered");
    expect(hidden.display).toBe(false);
    expect(hidden.changed).toBe(true);
    const hiddenState = deepFreeze(reload(hidden.state));
    const hiddenPlan = planRedeliveryOnCrash(hiddenState, selector());
    expect(hiddenPlan.redeliver).toBe(true);
    expect(hiddenPlan.display).toBe(true);
    expect(hiddenPlan.emitWarnings).toEqual([
      warningQuery({ decisionRevision: "rev-hidden" }),
    ]);
    expect(hiddenPlan.duplicateWarningsSuppressed).toBe(0);
    const displayReplay = advanceDeliveryCursor(
      hiddenState,
      deliverEvent(1, { displayed: true, decisionRevision: "rev-hidden" }),
    );
    expect(displayReplay.outcome).toBe("duplicate_delivery");
    expect(displayReplay.display).toBe(true);
    expect(displayReplay.changed).toBe(true);
    expect(
      planRedeliveryOnCrash(reload(displayReplay.state), selector()).display,
    ).toBe(false);

    const conflict = advanceDeliveryCursor(
      crashed,
      deliverEvent(1, { sourceRefs: [sourceRef("ev_changed")] }),
    );
    expect(conflict.outcome).toBe("rejected");
    expect(conflict.reason).toBe("payload_conflict");
    expect(conflict.changed).toBe(false);
    expect(conflict.state).toBe(crashed);
  });
});

describe("p58 warning dismissal and fresh decision revisions", () => {
  test("new decision revision after dismissal emits a fresh warning; other tuple dimensions are fresh too", () => {
    let state: HandoffDeliveryState = createHandoffDeliveryState();
    const first = advanceDeliveryCursor(state, deliverEvent(1, { decisionRevision: "rev-1" }));
    expect(first.outcome).toBe("delivered");
    expect(first.display).toBe(true);
    state = first.state;
    expect(shouldEmitChangeWarning(state, warningQuery({ decisionRevision: "rev-1" }))).toBe(false);

    const dismissed = advanceDeliveryCursor(
      state,
      deepFreeze(dismissEvent("rev-1")),
    );
    expect(dismissed.outcome).toBe("dismissed");
    expect(dismissed.changed).toBe(true);
    state = dismissed.state;
    expect(shouldEmitChangeWarning(state, warningQuery({ decisionRevision: "rev-1" }))).toBe(false);
    const duplicateDismissal = advanceDeliveryCursor(state, dismissEvent("rev-1"));
    expect(duplicateDismissal.outcome).toBe("duplicate_dismissal");
    expect(duplicateDismissal.changed).toBe(false);
    expect(duplicateDismissal.state).toBe(state);

    // Dismissal suppressed only rev-1; rev-2 is a new decision revision.
    expect(shouldEmitChangeWarning(state, warningQuery({ decisionRevision: "rev-2" }))).toBe(true);
    const second = advanceDeliveryCursor(
      state,
      deliverEvent(2, { decisionRevision: "rev-2" }),
    );
    expect(second.outcome).toBe("delivered");
    expect(second.display).toBe(true);
    state = second.state;
    expect(shouldEmitChangeWarning(state, warningQuery({ decisionRevision: "rev-2" }))).toBe(false);

    state = advanceDeliveryCursor(state, dismissEvent("rev-2")).state;
    const third = advanceDeliveryCursor(
      state,
      deliverEvent(3, { decisionRevision: "rev-3" }),
    );
    expect(third.display).toBe(true);
    state = third.state;
    state = advanceDeliveryCursor(state, dismissEvent("rev-3")).state;

    // Same revision but a different actionKind is a distinct warning slot.
    const fourth = advanceDeliveryCursor(
      state,
      deliverEvent(4, { decisionRevision: "rev-3", actionKind: "edit_exporter" }),
    );
    expect(fourth.outcome).toBe("delivered");
    expect(fourth.display).toBe(true);
    state = fourth.state;

    const dimensions: HandoffWarningQuery[] = [
      warningQuery({ decisionRevision: "rev-3" }),
      warningQuery({ decisionRevision: "rev-3", actionKind: "edit_exporter" }),
      warningQuery({ decisionRevision: "rev-3", actionKind: "other_action" }),
      warningQuery({ decisionRevision: "rev-3", recipientPrincipalId: ALICE }),
      warningQuery({ decisionRevision: "rev-3", scopeId: OTHER_SCOPE }),
      warningQuery({
        decisionRevision: "rev-3",
        taskKey: makeTaskKey({ branchOrTaskSlug: "feature/other" }),
      }),
      warningQuery({ decisionRevision: "rev-4" }),
    ];
    expect(
      dimensions.map((query) => shouldEmitChangeWarning(state, query)),
    ).toEqual([false, false, true, true, true, true, true]);

    const carolDelivery = advanceDeliveryCursor(
      state,
      deliverEvent(5, {
        recipientPrincipalId: CAROL,
        decisionRevision: "rev-3",
      }),
    );
    expect(carolDelivery.outcome).toBe("delivered");
    expect(carolDelivery.display).toBe(true);
  });
});

describe("p58 old-daemon capability negotiation", () => {
  const expectedLegacy = {
    supported: false as const,
    reason: LEGACY_DAEMON_UNSUPPORTED_REASON,
  };

  test("valid capabilities negotiate sanely without echoes or mutation", () => {
    const caps = deepFreeze({
      schema: CONTINUITY_SCHEMA,
      events: [...CONTINUITY_EVENT_TYPES],
      capture: false,
      maxRevalidationCheckpoints: 32,
      apiKey: "secret-token",
    });
    const expected = {
      supported: true as const,
      capabilities: {
        schema: CONTINUITY_SCHEMA,
        events: [...CONTINUITY_EVENT_TYPES],
        capture: false,
        maxRevalidationCheckpoints: 32,
      },
    };
    const ok = negotiateContinuityCapabilities(caps);
    expect(ok).toEqual(expected);
    expect(JSON.stringify(ok)).not.toContain("secret-token");
    expect(ok).not.toBe(caps);
    if (ok.supported) {
      expect(ok.capabilities.events).not.toBe(caps.events);
      (ok.capabilities.events as string[]).push("mutated");
      expect(caps.events).toEqual([...CONTINUITY_EVENT_TYPES]);
    }
    expect(negotiateContinuityCapabilities(JSON.stringify(caps))).toEqual(expected);
    expect(negotiateContinuityCapabilities({ status: 200, capabilities: caps })).toEqual(expected);
    expect(negotiateContinuityCapabilities({ status: "ok", capabilities: caps })).toEqual(expected);
    expect(
      negotiateContinuityCapabilities({
        status: 200,
        body: JSON.stringify(caps),
      }),
    ).toEqual(expected);
  });

  test("HTTP 404/501 and missing capability flags degrade cleanly without leaking secrets", () => {
    const caps = {
      schema: CONTINUITY_SCHEMA,
      events: [...CONTINUITY_EVENT_TYPES],
      capture: true,
      maxRevalidationCheckpoints: 32,
    };
    const responses = [
      { status: 404, body: { apiKey: "secret-token", capabilities: caps } },
      { status: 501, capabilities: caps },
      { statusCode: 404, secret: "secret-token" },
      { httpStatus: 501, body: "hidden", apiKey: "secret-token" },
      { response: { status: 404, body: caps } },
      { status: 200, body: "not-json" },
      { status: "ok" },
      { status: "ok", capabilities: null },
      { status: "ok", capabilities: false },
      { capabilities: {} },
      { capabilities: undefined },
      { continuity: false },
      {},
      null,
      undefined,
      { schema: "cortex/health@1" },
      { schema: CONTINUITY_SCHEMA },
      { supported: false },
      { status: "unsupported", reason: "older_daemon" },
      {
        schema: CONTINUITY_SCHEMA,
        events: ["checkpoint.append"],
        capture: true,
        maxRevalidationCheckpoints: 32,
        secret: "secret-token",
      },
    ];
    for (const response of responses) {
      const before = JSON.stringify(response);
      const result = negotiateContinuityCapabilities(response);
      expect(result).toEqual(expectedLegacy);
      expect(result).toBeInstanceOf(Object);
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(JSON.stringify(result)).not.toContain("apiKey");
      expect(JSON.stringify(response)).toBe(before);
    }
    expect(negotiateContinuityCapabilities(404)).toEqual(expectedLegacy);
    expect(negotiateContinuityCapabilities(501)).toEqual(expectedLegacy);
    expect(negotiateContinuityCapabilities(caps, 404)).toEqual(expectedLegacy);
    expect(negotiateContinuityCapabilities(caps, { httpStatus: 501 })).toEqual(
      expectedLegacy,
    );
    const frozen = deepFreeze({
      status: 404,
      body: { apiKey: "secret-token", capabilities: caps },
    });
    expect(negotiateContinuityCapabilities(frozen)).toEqual(expectedLegacy);
    expect(frozen.body.apiKey).toBe("secret-token");
  });
});
