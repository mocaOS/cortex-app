/**
 * Wave 54 §6.1 delivery cursor — focused replay and crash tests.
 *
 * Positive controls advance cursors under ordered delivery and acknowledgments;
 * negative controls prove out-of-order receipt, skipped sequences, lost
 * acknowledgments, payload conflicts, recipient isolation and dismissal rules
 * cannot silently advance another recipient or revive stale display.
 */

import { describe, expect, test } from "bun:test";

import {
  createDeliveryCursorState,
  readDeliveryCursor,
  transitionDeliveryCursor,
  type DeliveryAcknowledgeEvent,
  type DeliveryCursorState,
  type DeliveryDeliverEvent,
  type DeliveryDismissEvent,
} from "../src/p54-ack.ts";

const SCOPE = "scope-alpha";
const SCOPE_B = "scope-beta";
const ALICE = "recipient-alice";
const BOB = "recipient-bob";

function deliverEvent(
  sequence: number,
  overrides: Partial<DeliveryDeliverEvent> = {},
): DeliveryDeliverEvent {
  return {
    type: "deliver",
    scopeId: SCOPE,
    recipient: ALICE,
    sequence,
    revision: `rev-${sequence}`,
    sessionId: "session-1",
    turnId: `turn-${sequence}`,
    issuer: "issuer-1",
    payloadDigest: `digest-${sequence}`,
    ...overrides,
  };
}

function ackEvent(
  sequence: number,
  overrides: Partial<DeliveryAcknowledgeEvent> = {},
): DeliveryAcknowledgeEvent {
  return {
    type: "acknowledge",
    scopeId: SCOPE,
    recipient: ALICE,
    sequence,
    revision: overrides.revision ?? `rev-${sequence}`,
    ...overrides,
  };
}

function dismissEvent(
  revision: string,
  overrides: Partial<DeliveryDismissEvent> = {},
): DeliveryDismissEvent {
  return {
    type: "dismiss",
    scopeId: SCOPE,
    recipient: ALICE,
    revision,
    ...overrides,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** Round-trip through JSON to simulate process restart / crash reload. */
function reload(state: DeliveryCursorState): DeliveryCursorState {
  return JSON.parse(JSON.stringify(state)) as DeliveryCursorState;
}

describe("p54-ack — pure delivery cursor transitions", () => {
  test("state is plain JSON and transition never mutates frozen inputs", () => {
    const initial = deepFreeze(createDeliveryCursorState());
    const event = deepFreeze(deliverEvent(1));
    const before = JSON.stringify(initial);
    const beforeEvent = JSON.stringify(event);

    expect(JSON.parse(JSON.stringify(initial))).toEqual({ version: 1, cursors: [] });

    const delivered = transitionDeliveryCursor(initial, event);
    expect(delivered.outcome).toBe("delivered");
    expect(delivered.changed).toBe(true);
    expect(delivered.display).toBe(true);
    expect(delivered.cursor).toBe(0);
    expect(JSON.stringify(initial)).toBe(before);
    expect(JSON.stringify(event)).toBe(beforeEvent);
    expect(JSON.parse(JSON.stringify(delivered.state))).toEqual(delivered.state);

    deepFreeze(delivered.state);
    const acked = transitionDeliveryCursor(delivered.state, deepFreeze(ackEvent(1)));
    expect(acked.outcome).toBe("acknowledged");
    expect(acked.cursor).toBe(1);
    expect(readDeliveryCursor(delivered.state, SCOPE, ALICE).cursor).toBe(0);
    expect(readDeliveryCursor(acked.state, SCOPE, ALICE).cursor).toBe(1);
  });

  test("positive control: only explicit acknowledgment advances the cursor", () => {
    let state = createDeliveryCursorState();

    let result = transitionDeliveryCursor(state, deliverEvent(1));
    state = result.state;
    expect(result.outcome).toBe("delivered");
    expect(result.cursor).toBe(0);
    expect(result.awaitingSequence).toBe(1);
    expect(result.acknowledgment).toBeUndefined();
    expect(readDeliveryCursor(state, SCOPE, ALICE)).toMatchObject({
      cursor: 0,
      awaitingSequence: 1,
      pendingAcks: [1],
      blockedByGap: false,
    });

    result = transitionDeliveryCursor(state, ackEvent(1));
    state = result.state;
    expect(result.outcome).toBe("acknowledged");
    expect(result.cursor).toBe(1);
    expect(result.awaitingSequence).toBe(2);
    expect(result.acknowledgment).toEqual({
      scopeId: SCOPE,
      recipient: ALICE,
      sequence: 1,
      revision: "rev-1",
      cursor: 1,
    });

    result = transitionDeliveryCursor(state, deliverEvent(2));
    state = result.state;
    expect(result.display).toBe(true);
    expect(result.cursor).toBe(1);
    result = transitionDeliveryCursor(state, ackEvent(2));
    expect(result.cursor).toBe(2);
    expect(result.awaitingSequence).toBe(3);
  });

  test("out-of-order receipt holds cursor at the missing sequence until acknowledged", () => {
    let state = createDeliveryCursorState();
    let result = transitionDeliveryCursor(state, deliverEvent(2));
    state = result.state;
    expect(result.outcome).toBe("delivered");
    expect(result.display).toBe(true);
    expect(result.cursor).toBe(0);
    expect(result.blockedByGap).toBe(true);

    result = transitionDeliveryCursor(state, deliverEvent(1));
    state = result.state;
    expect(result.display).toBe(true);
    expect(result.cursor).toBe(0);

    // Acknowledging sequence 2 first must not skip the missing sequence 1.
    result = transitionDeliveryCursor(state, ackEvent(2));
    state = result.state;
    expect(result.outcome).toBe("acknowledged");
    expect(result.cursor).toBe(0);
    expect(result.blockedByGap).toBe(true);
    expect(result.acknowledgment?.cursor).toBe(0);
    expect(readDeliveryCursor(state, SCOPE, ALICE)).toMatchObject({
      cursor: 0,
      awaitingSequence: 1,
      blockedByGap: true,
      pendingAcks: [1],
      ackedOutOfOrder: [2],
    });

    // Filling the gap advances across the already-acknowledged sequence 2.
    result = transitionDeliveryCursor(state, ackEvent(1));
    state = result.state;
    expect(result.outcome).toBe("acknowledged");
    expect(result.cursor).toBe(2);
    expect(result.awaitingSequence).toBe(3);
    expect(result.blockedByGap).toBe(false);
    expect(result.acknowledgment?.cursor).toBe(2);
    expect(readDeliveryCursor(state, SCOPE, ALICE)).toMatchObject({
      cursor: 2,
      awaitingSequence: 3,
      pendingAcks: [],
      ackedOutOfOrder: [],
      blockedByGap: false,
    });
  });

  test("skipped sequence never advances past the gap and recovers when filled", () => {
    let state = createDeliveryCursorState();
    state = transitionDeliveryCursor(state, deliverEvent(1)).state;
    state = transitionDeliveryCursor(state, ackEvent(1)).state;

    // Sequence 2 is skipped; sequence 3 arrives and is acknowledged.
    let result = transitionDeliveryCursor(state, deliverEvent(3));
    state = result.state;
    expect(result.outcome).toBe("delivered");
    expect(result.display).toBe(true);
    expect(result.cursor).toBe(1);
    expect(result.awaitingSequence).toBe(2);
    expect(result.blockedByGap).toBe(true);

    result = transitionDeliveryCursor(state, ackEvent(3));
    state = result.state;
    expect(result.outcome).toBe("acknowledged");
    expect(result.cursor).toBe(1);
    expect(result.blockedByGap).toBe(true);
    expect(readDeliveryCursor(state, SCOPE, ALICE)).toMatchObject({
      cursor: 1,
      awaitingSequence: 2,
      blockedByGap: true,
      ackedOutOfOrder: [3],
    });

    // The skipped sequence is still missing: acknowledgment cannot jump over it.
    result = transitionDeliveryCursor(state, ackEvent(2));
    expect(result.outcome).toBe("rejected");
    expect(result.reason).toBe("not_delivered");
    expect(result.cursor).toBe(1);
    expect(result.state).toEqual(state);

    // Late delivery and acknowledgment of sequence 2 closes the gap.
    state = transitionDeliveryCursor(state, deliverEvent(2)).state;
    result = transitionDeliveryCursor(state, ackEvent(2));
    state = result.state;
    expect(result.cursor).toBe(3);
    expect(result.blockedByGap).toBe(false);
    expect(readDeliveryCursor(state, SCOPE, ALICE)).toMatchObject({
      cursor: 3,
      awaitingSequence: 4,
      pendingAcks: [],
      ackedOutOfOrder: [],
      blockedByGap: false,
    });
  });

  test("acknowledgment before delivery is rejected without buffer or cursor movement", () => {
    const state = deepFreeze(createDeliveryCursorState());
    const before = JSON.stringify(state);
    const result = transitionDeliveryCursor(state, ackEvent(1));

    expect(result.outcome).toBe("rejected");
    expect(result.reason).toBe("not_delivered");
    expect(result.cursor).toBe(0);
    expect(result.awaitingSequence).toBe(1);
    expect(result.changed).toBe(false);
    expect(JSON.stringify(result.state)).toBe(before);

    // Positive control: after delivery the retried acknowledgment advances.
    let next = transitionDeliveryCursor(result.state, deliverEvent(1));
    expect(next.cursor).toBe(0);
    next = transitionDeliveryCursor(next.state, ackEvent(1));
    expect(next.outcome).toBe("acknowledged");
    expect(next.cursor).toBe(1);
  });

  test("lost acknowledgment: crash before ack permits safe redelivery with deduped display", () => {
    // Delivery is persisted, then the process crashes before the ack is applied.
    const delivered = transitionDeliveryCursor(
      createDeliveryCursorState(),
      deliverEvent(1, { revision: "rev-decision-1" }),
    );
    expect(delivered.display).toBe(true);
    const afterCrash = reload(delivered.state);
    expect(readDeliveryCursor(afterCrash, SCOPE, ALICE).cursor).toBe(0);

    const frozenAfterCrash = deepFreeze(afterCrash);
    const beforeReplay = JSON.stringify(frozenAfterCrash);
    const redelivered = transitionDeliveryCursor(
      frozenAfterCrash,
      deliverEvent(1, { revision: "rev-decision-1" }),
    );
    expect(redelivered.outcome).toBe("duplicate_delivery");
    expect(redelivered.display).toBe(false);
    expect(redelivered.cursor).toBe(0);
    expect(redelivered.changed).toBe(false);
    expect(JSON.stringify(redelivered.state)).toBe(beforeReplay);
    expect(readDeliveryCursor(redelivered.state, SCOPE, ALICE).pendingAcks).toEqual([1]);

    // The acknowledgment is eventually recorded exactly once.
    const acked = transitionDeliveryCursor(
      redelivered.state,
      ackEvent(1, { revision: "rev-decision-1" }),
    );
    expect(acked.outcome).toBe("acknowledged");
    expect(acked.cursor).toBe(1);
    expect(acked.changed).toBe(true);
    expect(readDeliveryCursor(acked.state, SCOPE, ALICE).cursor).toBe(1);

    const ackedReplay = transitionDeliveryCursor(
      reload(acked.state),
      ackEvent(1, { revision: "rev-decision-1" }),
    );
    expect(ackedReplay.outcome).toBe("duplicate_acknowledgment");
    expect(ackedReplay.cursor).toBe(1);
    expect(ackedReplay.changed).toBe(false);
    expect(ackedReplay.acknowledgment?.cursor).toBe(1);
  });

  test("crash after acknowledgment replay returns the original acknowledgment", () => {
    let state = createDeliveryCursorState();
    state = transitionDeliveryCursor(
      state,
      deliverEvent(1, { revision: "rev-1" }),
    ).state;
    const firstAck = transitionDeliveryCursor(state, ackEvent(1, { revision: "rev-1" }));
    state = reload(firstAck.state);
    expect(readDeliveryCursor(state, SCOPE, ALICE).cursor).toBe(1);

    const replayedDeliver = transitionDeliveryCursor(
      state,
      deliverEvent(1, { revision: "rev-1" }),
    );
    expect(replayedDeliver.outcome).toBe("duplicate_delivery");
    expect(replayedDeliver.display).toBe(false);
    expect(replayedDeliver.acknowledgment).toEqual({
      scopeId: SCOPE,
      recipient: ALICE,
      sequence: 1,
      revision: "rev-1",
      cursor: 1,
    });
    expect(replayedDeliver.changed).toBe(false);

    // Later progress must not rewrite the original acknowledgment for sequence 1.
    let progressed = transitionDeliveryCursor(state, deliverEvent(2));
    progressed = transitionDeliveryCursor(progressed.state, ackEvent(2));
    expect(progressed.cursor).toBe(2);
    const replayOldAck = transitionDeliveryCursor(progressed.state, ackEvent(1));
    expect(replayOldAck.outcome).toBe("duplicate_acknowledgment");
    expect(replayOldAck.cursor).toBe(2);
    expect(replayOldAck.acknowledgment?.cursor).toBe(1);
  });

  test("replay idempotence and payload conflict under the same key or sequence", () => {
    const first = transitionDeliveryCursor(createDeliveryCursorState(), deliverEvent(1));
    const state = deepFreeze(first.state);

    const replay = transitionDeliveryCursor(state, deliverEvent(1));
    expect(replay.outcome).toBe("duplicate_delivery");
    expect(replay.changed).toBe(false);
    expect(replay.display).toBe(false);
    expect(replay.state).toEqual(state);

    const changedDigest = transitionDeliveryCursor(
      state,
      deliverEvent(1, { payloadDigest: "digest-other" }),
    );
    expect(changedDigest.outcome).toBe("rejected");
    expect(changedDigest.reason).toBe("payload_conflict");
    expect(changedDigest.display).toBe(false);
    expect(changedDigest.state).toEqual(state);

    const changedRevision = transitionDeliveryCursor(
      state,
      deliverEvent(1, { revision: "rev-other" }),
    );
    expect(changedRevision.reason).toBe("payload_conflict");

    // Same (scope, recipient, session, turn, issuer) key cannot move sequences.
    const changedSequence = transitionDeliveryCursor(
      state,
      deliverEvent(2, {
        sessionId: "session-1",
        turnId: "turn-1",
        issuer: "issuer-1",
      }),
    );
    expect(changedSequence.outcome).toBe("rejected");
    expect(changedSequence.reason).toBe("payload_conflict");
    expect(changedSequence.cursor).toBe(0);
    expect(changedSequence.state).toEqual(state);
  });

  test("acknowledgment revision mismatch and malformed events are rejected", () => {
    const delivered = transitionDeliveryCursor(
      createDeliveryCursorState(),
      deliverEvent(1, { revision: "rev-1" }),
    );
    const state = deepFreeze(delivered.state);
    const before = JSON.stringify(state);

    const wrongRevision = transitionDeliveryCursor(
      state,
      ackEvent(1, { revision: "rev-2" }),
    );
    expect(wrongRevision.outcome).toBe("rejected");
    expect(wrongRevision.reason).toBe("revision_conflict");
    expect(wrongRevision.cursor).toBe(0);
    expect(wrongRevision.changed).toBe(false);

    for (const invalid of [
      ackEvent(0),
      ackEvent(1, { scopeId: "" }),
      deliverEvent(1, { recipient: "" }),
      { type: "unknown", scopeId: SCOPE, recipient: ALICE } as never,
    ]) {
      const rejected = transitionDeliveryCursor(state, invalid as never);
      expect(rejected.outcome).toBe("rejected");
      expect(rejected.reason).toBe("invalid_event");
      expect(rejected.changed).toBe(false);
      expect(rejected.cursor).toBe(0);
      expect(JSON.stringify(rejected.state)).toBe(before);
    }

    const accepted = transitionDeliveryCursor(state, ackEvent(1));
    expect(accepted.outcome).toBe("acknowledged");
    expect(accepted.cursor).toBe(1);
  });

  test("recipient and scope isolation: one cursor never advances or dismisses another", () => {
    let state = createDeliveryCursorState();
    state = transitionDeliveryCursor(state, deliverEvent(1)).state;
    const bobDeliver = transitionDeliveryCursor(
      state,
      deliverEvent(1, { recipient: BOB }),
    );
    state = bobDeliver.state;
    expect(bobDeliver.outcome).toBe("delivered");
    expect(bobDeliver.display).toBe(true);

    let result = transitionDeliveryCursor(state, ackEvent(1));
    state = result.state;
    expect(result.cursor).toBe(1);
    expect(readDeliveryCursor(state, SCOPE, ALICE).cursor).toBe(1);
    expect(readDeliveryCursor(state, SCOPE, BOB)).toMatchObject({
      cursor: 0,
      awaitingSequence: 1,
      pendingAcks: [1],
    });

    // Bob acknowledging a not-yet-delivered sequence is rejected and leaves Alice alone.
    result = transitionDeliveryCursor(
      state,
      ackEvent(2, { recipient: BOB }),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.reason).toBe("not_delivered");
    expect(readDeliveryCursor(result.state, SCOPE, ALICE).cursor).toBe(1);
    expect(readDeliveryCursor(result.state, SCOPE, BOB).cursor).toBe(0);

    // Same recipient in a different scope also has an isolated cursor.
    const otherScope = transitionDeliveryCursor(
      state,
      deliverEvent(1, { scopeId: SCOPE_B, recipient: ALICE }),
    );
    expect(otherScope.outcome).toBe("delivered");
    expect(otherScope.display).toBe(true);
    expect(readDeliveryCursor(otherScope.state, SCOPE_B, ALICE).cursor).toBe(0);
    expect(readDeliveryCursor(otherScope.state, SCOPE, ALICE).cursor).toBe(1);

    // Alice's dismissal of rev-1 does not dismiss Bob's rev-1.
    const dismissed = transitionDeliveryCursor(
      otherScope.state,
      dismissEvent("rev-1", { recipient: ALICE }),
    );
    expect(dismissed.outcome).toBe("dismissed");
    expect(readDeliveryCursor(dismissed.state, SCOPE, BOB).dismissedRevisions).toEqual([]);
    expect(readDeliveryCursor(dismissed.state, SCOPE_B, ALICE).cursor).toBe(0);

    // Bob can independently advance his own cursor when delivery is acknowledged.
    const bobAck = transitionDeliveryCursor(
      dismissed.state,
      ackEvent(1, { recipient: BOB }),
    );
    expect(bobAck.cursor).toBe(1);
    expect(readDeliveryCursor(bobAck.state, SCOPE, ALICE).cursor).toBe(1);
    expect(readDeliveryCursor(bobAck.state, SCOPE_B, ALICE).cursor).toBe(0);
  });

  test("display deduplicates by revision and a new decision reappears after dismissal", () => {
    let state = createDeliveryCursorState();

    let result = transitionDeliveryCursor(
      state,
      deliverEvent(1, { revision: "rev-decision-1" }),
    );
    state = result.state;
    expect(result.display).toBe(true);

    // Same revision on a later sequence / turn is not displayed twice.
    result = transitionDeliveryCursor(
      state,
      deliverEvent(2, {
        revision: "rev-decision-1",
        turnId: "turn-2",
        payloadDigest: "digest-2b",
      }),
    );
    state = result.state;
    expect(result.outcome).toBe("delivered");
    expect(result.display).toBe(false);

    // Dismissal suppresses this revision only and is idempotent.
    result = transitionDeliveryCursor(state, dismissEvent("rev-decision-1"));
    state = result.state;
    expect(result.outcome).toBe("dismissed");
    expect(result.changed).toBe(true);
    expect(readDeliveryCursor(state, SCOPE, ALICE).dismissedRevisions).toEqual([
      "rev-decision-1",
    ]);

    const duplicateDismiss = transitionDeliveryCursor(
      state,
      dismissEvent("rev-decision-1"),
    );
    expect(duplicateDismiss.outcome).toBe("duplicate_dismissal");
    expect(duplicateDismiss.changed).toBe(false);

    // A retry of the dismissed revision stays hidden; acknowledgment still works.
    result = transitionDeliveryCursor(
      state,
      deliverEvent(3, {
        revision: "rev-decision-1",
        turnId: "turn-3",
        payloadDigest: "digest-3",
      }),
    );
    state = result.state;
    expect(result.display).toBe(false);
    result = transitionDeliveryCursor(state, ackEvent(1, { revision: "rev-decision-1" }));
    state = result.state;
    expect(result.cursor).toBe(1);

    // A new decision revision must become visible after the earlier dismissal.
    result = transitionDeliveryCursor(
      state,
      deliverEvent(4, {
        revision: "rev-decision-2",
        turnId: "turn-4",
        payloadDigest: "digest-4",
      }),
    );
    state = result.state;
    expect(result.outcome).toBe("delivered");
    expect(result.display).toBe(true);
  });

  test("replaying the same event history from scratch is deterministic", () => {
    const events = [
      deliverEvent(2),
      deliverEvent(1),
      ackEvent(2),
      deliverEvent(3),
      ackEvent(1),
      dismissEvent("rev-2"),
      ackEvent(3),
      deliverEvent(2),
      ackEvent(2),
    ];

    function run(): { state: DeliveryCursorState; outcomes: string[] } {
      let state = createDeliveryCursorState();
      const outcomes: string[] = [];
      for (const event of events) {
        const result = transitionDeliveryCursor(state, event);
        state = result.state;
        outcomes.push(
          `${result.outcome}:${result.reason ?? "-"}:${result.cursor}:${result.display}`,
        );
      }
      return { state, outcomes };
    }

    const first = run();
    const second = run();
    expect(second.state).toEqual(first.state);
    expect(second.outcomes).toEqual(first.outcomes);
    expect(JSON.parse(JSON.stringify(first.state))).toEqual(first.state);
    expect(readDeliveryCursor(first.state, SCOPE, ALICE)).toMatchObject({
      cursor: 3,
      awaitingSequence: 4,
      blockedByGap: false,
    });
  });
});
