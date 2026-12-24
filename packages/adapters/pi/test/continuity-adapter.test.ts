/**
 * W54 §6.1 Pi continuity adapter controls.
 *
 * Positive controls cover signed compaction checkpoints, resume with bounded
 * revalidation and display deduplication, explicit delivery-gated cursors,
 * signed handoff projection, sourced warnings, scoped feedback and the real
 * Pi lifecycle driver from p54-pi. Negative controls cover identity/scope
 * tampering, changed-payload retries, interrupted-ack replay, duplicate
 * suppression, own-unapproved assertions, missing/grantless recipients and
 * old-daemon capability degradation.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
} from "@mocaos/cortex-core";

import {
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_SCHEMA,
  continuityCaptureCommitment,
  continuityCheckpointToHandoff,
  verifyContinuityCheckpointSignature,
  type ContinuityCheckpoint,
  type ContinuityErrorCode,
  type ContinuityOutcome,
  type ContinuitySourceRef,
  type ContinuityTransport,
  type ContinuityUnsupportedReason,
} from "../../../core/src/continuity-contract.ts";
import {
  CONTINUITY_FIXTURES_V1 as fx,
  FIXTURE_KEYPAIRS,
  FIXTURE_PUBLIC_KEYS,
} from "../../../core/test/continuity-contract-fixtures.ts";
import {
  FakeContinuityTransport,
  type FakeContinuityTransportOptions,
} from "../../../core/test/continuity-contract-fake.ts";

import {
  PiContinuityAdapter,
  PiContinuityError,
  createCortexExtension,
  createPiContinuityAdapter,
  piContinuityCheckpointInputFromObservation,
  piContinuityWarningLine,
  type PiContinuityCheckpointInput,
  type PiContinuityExtensionEvent,
  type PiContinuityWarningOutcome,
} from "../src/index.ts";

import { PiLifecycleDriver } from "./continuity-driver.ts";

const SCOPE = fx.scopeId;
const SESSION = fx.sessionId;
const NOW = fx.clock.now;
const alice = FIXTURE_KEYPAIRS.alice;
const bob = FIXTURE_KEYPAIRS.bob;

const openEngines: CortexEngine[] = [];

afterEach(() => {
  while (openEngines.length > 0) {
    const engine = openEngines.pop();
    try {
      engine?.close();
    } catch {
      // already closed
    }
  }
});

function makeTransport(
  overrides: FakeContinuityTransportOptions = {},
): FakeContinuityTransport {
  return new FakeContinuityTransport({
    now: () => NOW,
    grants: { [SCOPE]: ["alice", "bob"] },
    publicKeys: { ...FIXTURE_PUBLIC_KEYS },
    ...overrides,
  });
}

function makeAdapter(
  transport: ContinuityTransport,
  principal: typeof alice = alice,
  overrides: {
    scopeId?: string;
    sessionId?: string;
    recipient?: string;
    maxAppendRetries?: number;
  } = {},
): PiContinuityAdapter {
  return createPiContinuityAdapter({
    transport,
    principal,
    scopeId: overrides.scopeId ?? SCOPE,
    sessionId: overrides.sessionId ?? SESSION,
    ...(overrides.recipient !== undefined
      ? { recipient: overrides.recipient }
      : {}),
    ...(overrides.maxAppendRetries !== undefined
      ? { maxAppendRetries: overrides.maxAppendRetries }
      : {}),
    now: () => NOW,
  });
}

function baseInput(
  overrides: Partial<PiContinuityCheckpointInput> = {},
): PiContinuityCheckpointInput {
  return {
    checkpointId: "chk_p54_0001",
    turnId: "turn_p54_0001",
    recipient: "bob",
    sequence: 1,
    priorSequence: 0,
    sourceRefs: fx.checkpoints.base.sourceRefs,
    unresolvedSettings: ["workshop.project_b_allocation"],
    lastAcknowledgedRevision: null,
    createdAt: NOW - 10_000,
    ...overrides,
  };
}

function expectOk<T>(outcome: ContinuityOutcome<T>): T {
  expect(outcome.status).toBe("ok");
  if (outcome.status !== "ok") {
    throw new Error(`expected ok, got ${JSON.stringify(outcome)}`);
  }
  return outcome.result;
}

function expectRejected<T>(
  outcome: ContinuityOutcome<T>,
  code: ContinuityErrorCode,
): Extract<ContinuityOutcome<T>, { status: "rejected" }> {
  expect(outcome.status).toBe("rejected");
  if (outcome.status !== "rejected") {
    throw new Error(`expected rejected, got ${JSON.stringify(outcome)}`);
  }
  expect(outcome.code).toBe(code);
  return outcome;
}

function expectUnsupported<T>(
  outcome: ContinuityOutcome<T>,
  reason: ContinuityUnsupportedReason,
): Extract<ContinuityOutcome<T>, { status: "unsupported" }> {
  expect(outcome.status).toBe("unsupported");
  if (outcome.status !== "unsupported") {
    throw new Error(`expected unsupported, got ${JSON.stringify(outcome)}`);
  }
  expect(outcome.reason).toBe(reason);
  expect("result" in outcome).toBe(false);
  return outcome;
}

function expectThrowsPi(
  run: () => unknown,
  code: ContinuityErrorCode,
): PiContinuityError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PiContinuityError);
  expect((caught as PiContinuityError).code).toBe(code);
  return caught as PiContinuityError;
}

describe("Pi continuity adapter: resume and explicit acknowledgment", () => {
  test("resume shows permitted changes once, bounded revalidation and delivery-gated explicit ack", async () => {
    const transport = makeTransport();
    const writer = makeAdapter(transport, alice);
    const firstAppend = expectOk(
      await writer.appendCheckpoint(baseInput()),
    );
    expect(firstAppend.ack.revision).toBe(1);
    expect(firstAppend.duplicate).toBe(false);

    const reader = makeAdapter(transport, bob);
    const first = expectOk(await reader.resume({ cursor: null }));
    expect(first.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
    expect(first.headRevision).toBe(1);
    expect(first.acknowledgedRevision).toBe(0);
    expect(first.acknowledgedCursor).toBeNull();
    expect(first.truncated).toBe(false);
    expect(first.checkpoints).toHaveLength(1);
    expect(first.changes).toHaveLength(1);
    expect(first.changeKeys).toHaveLength(1);
    expect(first.dedupedDisplayCount).toBe(0);
    expect(first.unresolvedSettings).toEqual(["workshop.project_b_allocation"]);
    const shown = first.changes[0] as ContinuityCheckpoint;
    expect(shown.sender).toBe("alice");
    expect(shown.recipient).toBe("bob");
    expect(verifyContinuityCheckpointSignature(shown, alice.publicKeyPem)).toBe(true);

    // Displaying a change never advances the cursor implicitly.
    expect(reader.cursor()).toBeNull();
    expect(transport.snapshot().cursors).toEqual([]);

    // Same permitted checkpoint is not displayed twice for one recipient/session.
    const repeated = expectOk(await reader.resume({ cursor: null }));
    expect(repeated.revalidation.reason).toBe("missing_cursor");
    expect(repeated.checkpoints).toHaveLength(1);
    expect(repeated.changes).toEqual([]);
    expect(repeated.dedupedDisplayCount).toBe(1);

    // A fresh adapter with no delivered revision cannot acknowledge early.
    const undelivered = makeAdapter(transport, bob);
    expectRejected(
      await undelivered.acknowledge({ revision: 1, delivered: false }),
      "continuity.not_delivered",
    );
    expectRejected(
      await undelivered.acknowledge({ revision: 1, delivered: true }),
      "continuity.not_delivered",
    );
    expect(transport.snapshot().cursors).toEqual([]);

    const acked = expectOk(
      await reader.acknowledge({ revision: 1, delivered: true }),
    );
    expect(acked.advanced).toBe(true);
    expect(acked.cursor).toEqual({ revision: 1, verifiedAt: NOW });
    expect(reader.cursor()).toEqual({ revision: 1, verifiedAt: NOW });
    expect(transport.snapshot().cursors).toHaveLength(1);

    // Repeated explicit ack is idempotent and keeps the same cursor.
    const repeatedAck = expectOk(
      await reader.acknowledge({ revision: 1, delivered: true }),
    );
    expect(repeatedAck.advanced).toBe(false);
    expect(repeatedAck.cursor).toEqual({ revision: 1, verifiedAt: NOW });

    // A new decision revision is visible after the earlier acknowledgment.
    const secondAppend = expectOk(
      await writer.appendCheckpoint(
        baseInput({
          checkpointId: "chk_p54_0002",
          turnId: "turn_p54_0002",
          sequence: 2,
          priorSequence: 1,
          sourceRefs: [fx.checkpoints.followUp.sourceRefs[0]!],
          unresolvedSettings: ["workshop.project_a_allowance"],
          lastAcknowledgedRevision: 1,
          createdAt: NOW - 1_000,
        }),
      ),
    );
    expect(secondAppend.ack.revision).toBe(2);
    const afterAck = expectOk(await reader.resume());
    expect(afterAck.revalidation).toEqual({ required: false, bounded: false });
    expect(afterAck.checkpoints).toHaveLength(1);
    expect(afterAck.changes).toHaveLength(1);
    expect(afterAck.changes[0]?.turnId).toBe("turn_p54_0002");
    expect(afterAck.unresolvedSettings).toEqual([
      "workshop.project_a_allowance",
    ]);
    expect(afterAck.acknowledgedRevision).toBe(1);
    const ackSecond = expectOk(
      await reader.acknowledge({ revision: 2, delivered: true }),
    );
    expect(ackSecond.advanced).toBe(true);
    expect(ackSecond.cursor.revision).toBe(2);

    // Dismissing a displayed revision never hides a new one.
    reader.dismissCheckpoint(shown);
    const third = expectOk(
      await writer.appendCheckpoint(
        baseInput({
          checkpointId: "chk_p54_0003",
          turnId: "turn_p54_0003",
          sequence: 3,
          priorSequence: 2,
          sourceRefs: [fx.checkpoints.base.sourceRefs[0]!],
          unresolvedSettings: [],
          lastAcknowledgedRevision: 2,
          createdAt: NOW - 500,
        }),
      ),
    );
    expect(third.ack.revision).toBe(3);
    const afterDismiss = expectOk(await reader.resume());
    expect(afterDismiss.changes).toHaveLength(1);
    expect(afterDismiss.changes[0]?.turnId).toBe("turn_p54_0003");

    // Stale and ahead cursors trigger bounded revalidation with the right reason.
    const staleReader = makeAdapter(transport, bob);
    const stale = expectOk(
      await staleReader.resume({
        cursor: {
          revision: 1,
          verifiedAt: NOW - CONTINUITY_CURSOR_MAX_AGE_MS - 1,
        },
      }),
    );
    expect(stale.revalidation).toEqual({
      required: true,
      reason: "stale_cursor",
      bounded: true,
    });
    expect(stale.checkpoints.length).toBeGreaterThan(0);

    const aheadReader = makeAdapter(transport, bob);
    const ahead = expectOk(
      await aheadReader.resume({
        cursor: { revision: 99, verifiedAt: NOW },
      }),
    );
    expect(ahead.revalidation).toEqual({
      required: true,
      reason: "cursor_ahead",
      bounded: true,
    });
    expect(ahead.checkpoints).toHaveLength(3);

    // Identity: a recipient other than the authenticated principal is denied
    // before any resume transport call.
    const mismatched = makeAdapter(transport, alice, { recipient: "bob" });
    expectRejected(
      await mismatched.resume({ cursor: null }),
      "continuity.wrong_recipient",
    );
    expectRejected(
      await mismatched.acknowledge({ revision: 1, delivered: true }),
      "continuity.wrong_recipient",
    );
  });
});

describe("Pi continuity adapter: signed compaction and append retries", () => {
  test("append is idempotent by key, rejects changed payload and retries lost ack in order", async () => {
    const transport = makeTransport();
    const adapter = makeAdapter(transport, alice);

    const first = expectOk(await adapter.appendCheckpoint(baseInput()));
    expect(first.ack.revision).toBe(1);
    expect(first.duplicate).toBe(false);
    expect(first.retried).toBe(false);
    expect(first.checkpoint.capture).toBeUndefined();
    expect(first.checkpoint.captureCommitment).toBeNull();
    expect(first.handoff.fromPrincipal).toBe("alice");
    expect(first.handoff.toPrincipal).toBe("bob");
    expect(first.handoff.beliefIds).toEqual([
      "bel_project_a_grant",
      "bel_workshop_default_hours",
    ]);

    // Exact retry under the same scope/session/turn/issuer returns the ack.
    const duplicate = expectOk(await adapter.appendCheckpoint(baseInput()));
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.retried).toBe(false);
    expect(duplicate.ack).toEqual(first.ack);
    expect(transport.snapshot().checkpoints).toHaveLength(1);

    // Changed payload under the same dedupe key is rejected; original ack stays.
    const conflict = expectRejected(
      await adapter.appendCheckpoint(
        baseInput({ sourceRefs: fx.checkpoints.changedRetry.sourceRefs }),
      ),
      "continuity.payload_conflict",
    );
    expect(conflict.retryable).toBe(false);
    expect(transport.snapshot().checkpoints).toHaveLength(1);
    expect(transport.snapshot().acknowledgments).toHaveLength(1);
    expect(transport.snapshot().acknowledgments[0]?.revision).toBe(1);

    // New turn key with the wrong prior sequence is an order conflict.
    expectRejected(
      await adapter.appendCheckpoint(
        baseInput({
          checkpointId: "chk_seq_conflict",
          turnId: "turn_seq_conflict",
          sequence: 1,
          priorSequence: 0,
          createdAt: NOW - 9_000,
        }),
      ),
      "continuity.sequence_conflict",
    );

    const second = expectOk(
      await adapter.appendCheckpoint(
        baseInput({
          checkpointId: "chk_p54_0002",
          turnId: "turn_p54_0002",
          sequence: 2,
          priorSequence: 1,
          sourceRefs: [fx.checkpoints.followUp.sourceRefs[0]!],
          createdAt: NOW - 8_000,
        }),
      ),
    );
    expect(second.ack.revision).toBe(2);

    // Lost ack after durable commit: the adapter replays exact bytes once and
    // receives the original ack without a duplicate stored checkpoint.
    transport.interruptNextAppendAfterCommit();
    const interrupted = expectOk(
      await adapter.appendCheckpoint(
        baseInput({
          checkpointId: "chk_p54_0003",
          turnId: "turn_p54_0003",
          sequence: 3,
          priorSequence: 2,
          sourceRefs: [fx.checkpoints.base.sourceRefs[0]!],
          unresolvedSettings: [],
          createdAt: NOW - 7_000,
        }),
      ),
    );
    expect(interrupted.retried).toBe(true);
    expect(interrupted.duplicate).toBe(true);
    expect(interrupted.ack.revision).toBe(3);
    expect(transport.snapshot().checkpoints).toHaveLength(3);
    const retryAgain = expectOk(
      await adapter.appendCheckpoint(
        baseInput({
          checkpointId: "chk_p54_0003",
          turnId: "turn_p54_0003",
          sequence: 3,
          priorSequence: 2,
          sourceRefs: [fx.checkpoints.base.sourceRefs[0]!],
          unresolvedSettings: [],
          createdAt: NOW - 7_000,
        }),
      ),
    );
    expect(retryAgain.retried).toBe(false);
    expect(retryAgain.duplicate).toBe(true);
    expect(retryAgain.ack).toEqual(interrupted.ack);
    const snapshot = transport.snapshot();
    expect(snapshot.checkpoints.map((entry) => entry.revision)).toEqual([1, 2, 3]);
    expect(snapshot.checkpoints.map((entry) => entry.checkpoint.sequence)).toEqual([
      1, 2, 3,
    ]);
    expect(adapter.lastAck?.revision).toBe(3);

    // Optional capture is consent-bound, size/TTL-validated and scrubbable.
    const captureInput = baseInput({
      checkpointId: "chk_capture",
      turnId: "turn_capture",
      sessionId: "sess_capture",
      sequence: 1,
      priorSequence: 0,
      sourceRefs: [fx.checkpoints.base.sourceRefs[0]!],
      unresolvedSettings: [],
      capture: {
        kind: "tool-output",
        text: "reserve workshop four hours for project-a",
        consent: true,
        expiresAt: NOW + 50_000,
      },
    });
    const captured = expectOk(await adapter.appendCheckpoint(captureInput));
    expect(captured.checkpoint.capture).toEqual(captureInput.capture);
    expect(captured.checkpoint.captureCommitment).toBe(
      continuityCaptureCommitment(captureInput.capture!),
    );
    expect(
      verifyContinuityCheckpointSignature(
        captured.checkpoint,
        alice.publicKeyPem,
      ),
    ).toBe(true);

    const missingConsent = await adapter.appendCheckpoint(
      baseInput({
        checkpointId: "chk_capture_neg",
        turnId: "turn_capture_neg",
        sessionId: "sess_capture_neg",
        sourceRefs: [fx.checkpoints.base.sourceRefs[0]!],
        capture: {
          kind: "tool-output",
          text: "consent missing",
          consent: false as unknown as true,
          expiresAt: NOW + 1000,
        },
      }),
    );
    expectRejected(missingConsent, "continuity.invalid_capture");
    const expiredAtSigning = await adapter.appendCheckpoint(
      baseInput({
        checkpointId: "chk_capture_expired",
        turnId: "turn_capture_expired",
        sessionId: "sess_capture_expired",
        sourceRefs: [fx.checkpoints.base.sourceRefs[0]!],
        createdAt: NOW,
        capture: {
          kind: "tool-output",
          text: "expired capture",
          consent: true,
          expiresAt: NOW - 1,
        },
      }),
    );
    expectRejected(expiredAtSigning, "continuity.invalid_capture");
    const expiredAtAcceptance = await adapter.appendCheckpoint(
      baseInput({
        checkpointId: "chk_capture_stale",
        turnId: "turn_capture_stale",
        sessionId: "sess_capture_stale",
        sourceRefs: [fx.checkpoints.base.sourceRefs[0]!],
        capture: {
          kind: "tool-output",
          text: "stale capture",
          consent: true,
          expiresAt: NOW - 1,
        },
      }),
    );
    expectRejected(expiredAtAcceptance, "continuity.capture_expired");

    const deleted = expectOk(
      await adapter.deleteCapture({
        turnId: "turn_capture",
        sessionId: "sess_capture",
      }),
    );
    expect(deleted.deleted).toBe(true);
    const storedCapture = transport
      .snapshot()
      .checkpoints.find((entry) => entry.checkpoint.checkpointId === "chk_capture");
    expect(storedCapture?.checkpoint.capture).toBeUndefined();
    expect(storedCapture?.checkpoint.captureCommitment).toBe(
      continuityCaptureCommitment(captureInput.capture!),
    );
    expect(
      verifyContinuityCheckpointSignature(
        storedCapture!.checkpoint,
        alice.publicKeyPem,
      ),
    ).toBe(true);
  });
});

describe("Pi continuity adapter: signed handoff and identity enforcement", () => {
  test("handoff binds actor, scope and refs; tampered or mismatched identity is rejected", async () => {
    const transport = makeTransport();
    const adapter = makeAdapter(transport, alice);
    const built = adapter.buildCheckpoint(baseInput());
    expect(built.actor).toBe("alice");
    expect(built.sender).toBe("alice");
    expect(built.scopeId).toBe(SCOPE);
    expect(built.signature.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(built))).toEqual(built);
    expect(
      verifyContinuityCheckpointSignature(built, alice.publicKeyPem),
    ).toBe(true);
    expect(
      verifyContinuityCheckpointSignature(built, bob.publicKeyPem),
    ).toBe(false);
    expect(continuityCheckpointToHandoff(built)).toEqual({
      scopeId: SCOPE,
      fromPrincipal: "alice",
      toPrincipal: "bob",
      beliefIds: [
        "bel_project_a_grant",
        "bel_workshop_default_hours",
      ],
    });

    // Opened statement fields are bound by signature and identity checks.
    expectThrowsPi(
      () => adapter.buildCheckpoint(baseInput({ sender: "bob" })),
      "continuity.unauthorized",
    );
    expectThrowsPi(
      () => adapter.buildCheckpoint(baseInput({ actor: "bob" })),
      "continuity.unauthorized",
    );
    expectThrowsPi(
      () => adapter.buildCheckpoint(baseInput({ scopeId: "scope-other" })),
      "continuity.scope_mismatch",
    );

    const tampered: ContinuityCheckpoint = {
      ...built,
      sourceRefs: [
        ...built.sourceRefs,
        {
          scopeId: SCOPE,
          evidenceId: "ev_injected",
          contentHash: sha256Hex("injected"),
        },
      ],
    };
    expect(
      verifyContinuityCheckpointSignature(tampered, alice.publicKeyPem),
    ).toBe(false);
    expectRejected(
      await adapter.appendSignedCheckpoint(tampered),
      "continuity.signature_invalid",
    );

    const wrongPrincipal: ContinuityCheckpoint = { ...built, actor: "bob" };
    expectRejected(
      await adapter.appendSignedCheckpoint(wrongPrincipal),
      "continuity.unauthorized",
    );
    const wrongScope: ContinuityCheckpoint = {
      ...built,
      scopeId: "scope-other",
    };
    expectRejected(
      await adapter.appendSignedCheckpoint(wrongScope),
      "continuity.scope_mismatch",
    );

    // A signed checkpoint to an ungranted recipient is rejected by the daemon.
    expectRejected(
      await adapter.appendCheckpoint(
        baseInput({
          checkpointId: "chk_mallory",
          turnId: "turn_mallory",
          recipient: "mallory",
        }),
      ),
      "continuity.wrong_recipient",
    );
    expect(transport.snapshot().checkpoints).toEqual([]);

    // Adapter construction rejects a wildcard or malformed identity boundary.
    expectThrowsPi(
      () => makeAdapter(transport, alice, { scopeId: "*" }),
      "continuity.invalid_request",
    );
    expectThrowsPi(
      () => makeAdapter(transport, { ...alice, principalId: "" }),
      "continuity.invalid_request",
    );
  });

  test("compaction observation helper produces refs-only plain checkpoint input", () => {
    const input = piContinuityCheckpointInputFromObservation(
      {
        scopeId: SCOPE,
        sessionId: "sess_obs",
        evidenceId: "ev_obs",
        contentHash: sha256Hex("observed transcript"),
        recordedAt: NOW - 10,
      },
      {
        turnId: "turn_obs",
        recipient: "bob",
        sequence: 1,
        unresolvedSettings: ["workshop.review"],
      },
    );
    expect(input).toEqual({
      scopeId: SCOPE,
      sessionId: "sess_obs",
      turnId: "turn_obs",
      recipient: "bob",
      sequence: 1,
      priorSequence: 0,
      sourceRefs: [
        {
          scopeId: SCOPE,
          evidenceId: "ev_obs",
          contentHash: sha256Hex("observed transcript"),
        },
      ],
      unresolvedSettings: ["workshop.review"],
      lastAcknowledgedRevision: null,
      createdAt: NOW - 10,
    });
    expect(input.capture).toBeUndefined();
    expect(JSON.parse(JSON.stringify(input))).toEqual(input);
  });
});

describe("Pi continuity adapter: warning display", () => {
  const sourceRef: ContinuitySourceRef = {
    scopeId: SCOPE,
    evidenceId: "ev_handoff_workshop",
    contentHash: sha256Hex("handoff workshop decision"),
  };

  test("shows one sourced warning per revision and action, suppresses own assertions and withholds guidance", () => {
    const adapter = makeAdapter(makeTransport(), alice);
    const first = adapter.evaluateWarning({
      action: "reserve-workshop",
      decisionRevision: 2,
      sourceRefs: [sourceRef],
      message: "Allowance corrected to four hours",
      decisionCurrent: false,
    });
    expect(first.show).toBe(true);
    expect(first.reason).toBe("withdrawn_or_changed");
    expect(first.withholdGuidance).toBe(true);
    expect(first.actionExecuted).toBe(false);
    expect(first.warning?.schema).toBe(CONTINUITY_SCHEMA);
    expect(first.warning?.instruction).toBe(false);
    expect(first.warning?.decisionRevision).toBe("2");
    expect(first.warning?.sourceRefs).toEqual([sourceRef]);
    expect(piContinuityWarningLine(first.warning!)).toContain(
      "revision=2 action=reserve-workshop",
    );
    expect(piContinuityWarningLine(first.warning!)).toContain(
      "sources=ev_handoff_workshop#",
    );
    expect(piContinuityWarningLine(first.warning!)).not.toContain("\n");

    // Duplicate display is suppressed but unsafe guidance stays withheld.
    const duplicate = adapter.evaluateWarning({
      action: "reserve-workshop",
      decisionRevision: 2,
      sourceRefs: [sourceRef],
      message: "Allowance corrected to four hours",
      decisionCurrent: false,
    });
    expect(duplicate.show).toBe(false);
    expect(duplicate.warning).toBeNull();
    expect(duplicate.reason).toBe("duplicate");
    expect(duplicate.withholdGuidance).toBe(true);

    // Same revision for a different action and a new revision both display.
    const otherAction = adapter.evaluateWarning({
      action: "approve-budget",
      decisionRevision: 2,
      sourceRefs: [sourceRef],
      decisionCurrent: false,
    });
    expect(otherAction.show).toBe(true);
    const nextRevision = adapter.evaluateWarning({
      action: "reserve-workshop",
      decisionRevision: 3,
      sourceRefs: [sourceRef],
      decisionCurrent: true,
      message: "New allowance revision",
    });
    expect(nextRevision.show).toBe(true);
    expect(nextRevision.reason).toBe("shown");
    expect(nextRevision.withholdGuidance).toBe(false);

    // Own unapproved assertion alone is never a warning and does not consume
    // the display slot once a sourced decision arrives.
    const own = adapter.evaluateWarning({
      action: "reserve-workshop",
      decisionRevision: 5,
      sourceRefs: [sourceRef],
      ownUnapprovedAssertion: true,
    });
    expect(own.show).toBe(false);
    expect(own.warning).toBeNull();
    expect(own.reason).toBe("own_unapproved_assertion");
    expect(own.withholdGuidance).toBe(true);
    const sourcedLater = adapter.evaluateWarning({
      action: "reserve-workshop",
      decisionRevision: 5,
      sourceRefs: [sourceRef],
    });
    expect(sourcedLater.show).toBe(true);

    // No valid source or a wrong-scope source yields no warning and withholds.
    const empty = adapter.evaluateWarning({
      action: "reserve-workshop",
      decisionRevision: 6,
      sourceRefs: [],
    });
    expect(empty.show).toBe(false);
    expect(empty.reason).toBe("no_source");
    expect(empty.withholdGuidance).toBe(true);
    const wrongScope = adapter.evaluateWarning({
      action: "reserve-workshop",
      decisionRevision: 6,
      sourceRefs: [{ ...sourceRef, scopeId: "scope-other" }],
    });
    expect(wrongScope.show).toBe(false);
    expect(wrongScope.reason).toBe("no_source");

    // Compiled skill freshness is part of the pre-action revalidation.
    const staleSkill = adapter.evaluateWarning({
      action: "compile-skill",
      decisionRevision: 7,
      sourceRefs: [sourceRef],
      skillFreshness: "stale",
    });
    expect(staleSkill.show).toBe(true);
    expect(staleSkill.reason).toBe("stale_skill");
    expect(staleSkill.withholdGuidance).toBe(true);
    const unknownSkill = adapter.evaluateWarning({
      action: "compile-skill-2",
      decisionRevision: 7,
      sourceRefs: [sourceRef],
      skillFreshness: "unknown",
    });
    expect(unknownSkill.show).toBe(true);
    expect(unknownSkill.reason).toBe("stale_skill");
    expect(unknownSkill.withholdGuidance).toBe(true);

    // Explicit dismissal suppresses its revision; a new revision is visible.
    adapter.dismissWarning("dismissed-action", 8);
    expect(
      adapter.evaluateWarning({
        action: "dismissed-action",
        decisionRevision: 8,
        sourceRefs: [sourceRef],
      }).show,
    ).toBe(false);
    expect(
      adapter.evaluateWarning({
        action: "dismissed-action",
        decisionRevision: 9,
        sourceRefs: [sourceRef],
      }).show,
    ).toBe(true);
  });
});

describe("Pi continuity adapter: old-daemon degradation and feedback", () => {
  test("older daemon, schema mismatch and missing capability all return typed unsupported", async () => {
    const older = makeTransport({ daemon: "older-daemon" });
    const olderAdapter = makeAdapter(older, alice);
    const cap = await olderAdapter.capabilities();
    expect(cap.status).toBe("unsupported");
    if (cap.status === "unsupported") {
      expect(cap.reason).toBe("older_daemon");
      expect(cap.supportedSchema).toBe(CONTINUITY_SCHEMA);
    }
    expectUnsupported(await olderAdapter.resume({ cursor: null }), "older_daemon");
    expectUnsupported(
      await olderAdapter.appendCheckpoint(baseInput()),
      "older_daemon",
    );
    expectUnsupported(
      await olderAdapter.acknowledge({ revision: 1, delivered: true }),
      "older_daemon",
    );
    expectUnsupported(
      await olderAdapter.feedback({ kind: "used", target: fx.requests.feedbackOutdated.event.target }),
      "older_daemon",
    );
    expectUnsupported(
      await olderAdapter.deleteCapture({ turnId: "turn_p54_0001" }),
      "older_daemon",
    );
    expect(older.snapshot().checkpoints).toEqual([]);

    const legacyPayload = makeTransport({
      capabilitiesPayload: fx.responses.olderDaemon,
    });
    expectUnsupported(
      await makeAdapter(legacyPayload, alice).resume({ cursor: null }),
      "older_daemon",
    );

    const mismatch = makeTransport({
      capabilitiesPayload: fx.responses.schemaMismatch,
    });
    const mismatchAdapter = makeAdapter(mismatch, alice);
    const mismatchCap = await mismatchAdapter.capabilities();
    expect(mismatchCap.status).toBe("unsupported");
    if (mismatchCap.status === "unsupported") {
      expect(mismatchCap.reason).toBe("schema_mismatch");
      expect(mismatchCap.receivedSchema).toBe("cortex/continuity@0");
    }
    const mismatchAppend = expectUnsupported(
      await mismatchAdapter.appendCheckpoint(baseInput()),
      "schema_mismatch",
    );
    expect(mismatchAppend.receivedSchema).toBe("cortex/continuity@0");
    expect(mismatch.snapshot().checkpoints).toEqual([]);

    const missing = makeTransport({
      capabilitiesPayload: fx.responses.missingCapability,
    });
    const missingAdapter = makeAdapter(missing, alice);
    const missingAppend = expectUnsupported(
      await missingAdapter.appendCheckpoint(baseInput()),
      "missing_capability",
    );
    expect(missingAppend.receivedSchema).toBe(CONTINUITY_SCHEMA);

    // Positive capability control: a v1 daemon advertises the full extension.
    const healthy = makeAdapter(makeTransport(), alice);
    const healthyCap = await healthy.capabilities();
    expect(healthyCap.status).toBe("ok");
    if (healthyCap.status === "ok") {
      expect(healthyCap.capabilities.schema).toBe(CONTINUITY_SCHEMA);
      expect(healthyCap.capabilities.events).toContain("checkpoint.append");
      expect(healthyCap.capabilities.capture).toBe(true);
      expect(healthyCap.capabilities.maxRevalidationCheckpoints).toBe(32);
    }
  });

  test("feedback is scoped and idempotent; outdated opens a review with no standing change", async () => {
    const transport = makeTransport();
    const adapter = makeAdapter(transport, bob);
    const target = fx.requests.feedbackOutdated.event.target;
    const used = expectOk(
      await adapter.feedback({
        kind: "used",
        target,
        turnId: "turn_fb",
        createdAt: NOW,
      }),
    );
    expect(used.duplicate).toBe(false);
    expect(used.reviewOpened).toBe(false);
    expect(used.standingChanged).toBe(false);
    const usedDuplicate = expectOk(
      await adapter.feedback({
        kind: "used",
        target,
        turnId: "turn_fb",
        createdAt: NOW,
      }),
    );
    expect(usedDuplicate.duplicate).toBe(true);
    expect(usedDuplicate.standingChanged).toBe(false);

    const outdated = expectOk(
      await adapter.feedback({
        kind: "outdated",
        target,
        turnId: "turn_fb",
        createdAt: NOW,
      }),
    );
    expect(outdated.duplicate).toBe(false);
    expect(outdated.reviewOpened).toBe(true);
    expect(outdated.reviewId).toMatch(/^review_/);
    expect(outdated.standingChanged).toBe(false);
    const outdatedDuplicate = expectOk(
      await adapter.feedback({
        kind: "outdated",
        target,
        turnId: "turn_fb",
        createdAt: NOW,
      }),
    );
    expect(outdatedDuplicate.duplicate).toBe(true);
    expect(outdatedDuplicate.reviewId).toBe(outdated.reviewId);
    expect(transport.snapshot().reviews).toHaveLength(1);
    expectRejected(
      await adapter.feedback({
        kind: "outdated",
        target,
        turnId: "turn_fb",
        createdAt: NOW + 1,
      }),
      "continuity.payload_conflict",
    );

    expectRejected(
      await adapter.feedback({
        kind: "known",
        target,
        issuer: "alice",
        turnId: "turn_fb_issuer",
      }),
      "continuity.unauthorized",
    );
    expectRejected(
      await adapter.feedback({
        kind: "known",
        target: { ...target, scopeId: "scope-other" },
        turnId: "turn_fb_scope",
      }),
      "continuity.scope_mismatch",
    );
  });
});

describe("Pi extension additive transport injection", () => {
  function branchEntries(text: string): unknown[] {
    return [
      {
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: `Remember ${text}` }],
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `Noted ${text}.` }],
        },
      },
    ];
  }

  test("p54 Pi driver resumes, displays a sourced warning, appends signed compaction handoff and dedupes retry", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    openEngines.push(engine);
    const principal = generateKeypair("pi:p54-agent", "agent");
    const hermes = generateKeypair("hermes:reviewer", "agent");
    const transport = new FakeContinuityTransport({
      now: () => NOW,
      grants: {
        [DEFAULT_PRIVATE_SCOPE_ID]: [principal.principalId, hermes.principalId],
      },
      publicKeys: {
        [principal.principalId]: principal.publicKeyPem,
        [hermes.principalId]: hermes.publicKeyPem,
      },
    });

    // Seed one permitted incoming decision so resume returns a change.
    const sender = new PiContinuityAdapter({
      transport,
      principal: hermes,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      sessionId: "session-a.jsonl",
      now: () => NOW,
    });
    const seeded = expectOk(
      await sender.appendCheckpoint({
        turnId: "turn-seeded",
        recipient: principal.principalId,
        sequence: 1,
        priorSequence: 0,
        sourceRefs: [
          {
            scopeId: DEFAULT_PRIVATE_SCOPE_ID,
            evidenceId: "ev_prev_decision",
            contentHash: sha256Hex("previous workshop decision"),
          },
        ],
        unresolvedSettings: ["workshop.project_a_allowance"],
        createdAt: NOW - 5_000,
      }),
    );
    expect(seeded.ack.revision).toBe(1);

    const events: PiContinuityExtensionEvent[] = [];
    const warningOutcomes: PiContinuityWarningOutcome[] = [];
    let boundAdapter: PiContinuityAdapter | undefined;
    const warningRef: ContinuitySourceRef = {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      evidenceId: "ev_warning_source",
      contentHash: sha256Hex("warning source"),
    };
    const extension = createCortexExtension({
      engine,
      principal,
      now: () => NOW,
      continuityTransport: transport,
      continuityRecipient: hermes.principalId,
      continuityWarnings: [
        {
          action: "reserve-workshop",
          decisionRevision: 7,
          sourceRefs: [warningRef],
          message: "Workshop allowance changed",
          decisionCurrent: false,
        },
      ],
      onContinuityEvent: (event) => {
        events.push(event);
        if (event.type === "warning") warningOutcomes.push(event.outcome);
      },
      onContinuityAdapter: (adapter) => {
        boundAdapter = adapter;
      },
    });
    const driver = new PiLifecycleDriver({
      factories: [extension],
      engine,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      initialSessionFile: "session-a.jsonl",
    });
    await driver.start({
      reason: "startup",
      previousSessionFile: "session-a.jsonl",
      sessionFile: "session-a.jsonl",
    });
    expect(boundAdapter).toBeDefined();
    expect(events[0]?.type).toBe("capabilities");
    expect(events[0]?.type === "capabilities" && events[0].outcome.status).toBe("ok");
    const resumeEvent = events[1];
    expect(resumeEvent?.type).toBe("resume");
    if (resumeEvent?.type !== "resume" || resumeEvent.outcome.status !== "ok") {
      throw new Error("expected ok resume event");
    }
    expect(resumeEvent.outcome.result.revalidation.reason).toBe("missing_cursor");
    expect(resumeEvent.outcome.result.changes).toHaveLength(1);
    expect(resumeEvent.outcome.result.unresolvedSettings).toEqual([
      "workshop.project_a_allowance",
    ]);

    const firstTurn = await driver.runTurn({
      prompt: "Reserve the workshop for project A",
      answer: "Checking the current allowance.",
      turnIndex: 1,
    });
    expect(firstTurn?.message?.content).toContain(
      "[continuity warning revision=7 action=reserve-workshop",
    );
    expect(firstTurn?.message?.content).toContain("Workshop allowance changed");
    expect(warningOutcomes).toHaveLength(1);
    expect(warningOutcomes[0]?.show).toBe(true);
    expect(warningOutcomes[0]?.withholdGuidance).toBe(true);

    const secondTurn = await driver.runTurn({
      prompt: "Confirm the allowance again",
      answer: "Still the same revision.",
      turnIndex: 2,
    });
    expect(warningOutcomes).toHaveLength(2);
    expect(warningOutcomes[1]?.show).toBe(false);
    expect(warningOutcomes[1]?.reason).toBe("duplicate");
    expect(warningOutcomes[1]?.withholdGuidance).toBe(true);
    expect(secondTurn?.message?.content ?? "").not.toContain(
      "[continuity warning revision=7",
    );

    const compacted = await driver.compact({
      branchEntries: branchEntries("freeze Friday"),
      reason: "threshold",
    });
    expect(compacted.cancelled).toBe(false);
    const appendEvent = events.find((event) => event.type === "append");
    expect(appendEvent?.type).toBe("append");
    if (appendEvent?.type !== "append" || appendEvent.outcome.status !== "ok") {
      throw new Error("expected ok append event");
    }
    expect(appendEvent.outcome.result.ack.revision).toBe(2);
    expect(appendEvent.outcome.result.duplicate).toBe(false);
    expect(appendEvent.outcome.result.retried).toBe(false);
    expect(appendEvent.outcome.result.handoff).toEqual({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      fromPrincipal: principal.principalId,
      toPrincipal: hermes.principalId,
      beliefIds: [],
    });

    const storedAfterCompact = transport.snapshot().checkpoints;
    expect(storedAfterCompact).toHaveLength(2);
    const compactCheckpoint = storedAfterCompact[1]!.checkpoint;
    expect(compactCheckpoint.schema).toBe(CONTINUITY_SCHEMA);
    expect(compactCheckpoint.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(compactCheckpoint.sessionId).toBe("session-a.jsonl");
    expect(compactCheckpoint.sender).toBe(principal.principalId);
    expect(compactCheckpoint.actor).toBe(principal.principalId);
    expect(compactCheckpoint.recipient).toBe(hermes.principalId);
    expect(compactCheckpoint.sequence).toBe(2);
    expect(compactCheckpoint.priorSequence).toBe(1);
    expect(compactCheckpoint.unresolvedSettings).toEqual([
      "workshop.project_a_allowance",
    ]);
    expect(compactCheckpoint.lastAcknowledgedRevision).toBeNull();
    expect(compactCheckpoint.captureCommitment).toBeNull();
    expect(compactCheckpoint.capture).toBeUndefined();
    expect(compactCheckpoint.sourceRefs).toHaveLength(1);
    expect(compactCheckpoint.sourceRefs[0]?.evidenceId).toMatch(
      /^ev_pi_checkpoint_/,
    );
    expect(
      verifyContinuityCheckpointSignature(
        compactCheckpoint,
        principal.publicKeyPem,
      ),
    ).toBe(true);

    // Duplicate compaction retry replays the same logical turn key and is
    // recognized as an idempotent duplicate, not a second checkpoint.
    const retry = await driver.compact({
      branchEntries: branchEntries("freeze Friday"),
      reason: "threshold",
    });
    expect(retry.cancelled).toBe(false);
    const appendEvents = events.filter((event) => event.type === "append");
    expect(appendEvents).toHaveLength(2);
    const retryEvent = appendEvents[1];
    if (retryEvent?.type !== "append" || retryEvent.outcome.status !== "ok") {
      throw new Error("expected ok duplicate append event");
    }
    expect(retryEvent.outcome.result.duplicate).toBe(true);
    expect(retryEvent.outcome.result.ack.revision).toBe(2);
    expect(transport.snapshot().checkpoints).toHaveLength(2);

    // Session switch rebinds the adapter and resumes again without stale state.
    const switched = await driver.switchSession({
      reason: "resume",
      targetSessionFile: "session-b.jsonl",
      targetBranchEntries: [],
    });
    expect(switched.cancelled).toBe(false);
    const resumeEvents = events.filter((event) => event.type === "resume");
    expect(resumeEvents).toHaveLength(2);
    const lastResume = resumeEvents[1];
    expect(lastResume?.type === "resume" && lastResume.outcome.status).toBe("ok");

    // Explicit acknowledgment is available on the bound adapter and is never
    // performed implicitly by resume/compaction.
    if (!boundAdapter) throw new Error("missing bound adapter");
    expect(transport.snapshot().cursors).toEqual([]);
    const acknowledged = expectOk(
      await boundAdapter.acknowledge({ revision: 1, delivered: true }),
    );
    expect(acknowledged.advanced).toBe(true);
    expect(acknowledged.cursor.revision).toBe(1);

    await driver.shutdown("quit");
    const eventOrder: string[] = driver.eventOrder();
    expect(eventOrder.slice(0, 3)).toEqual([
      "session_start",
      "before_agent_start",
      "turn_end",
    ]);
    expect(eventOrder).toContain("session_before_compact");
    expect(eventOrder).toContain("session_compact");
    expect(eventOrder).toContain("session_before_switch");
    expect(eventOrder).toContain("session_shutdown");
  });

  test("old-daemon injection degrades to typed unsupported without cancelling Pi compaction", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    openEngines.push(engine);
    const principal = generateKeypair("pi:old-daemon", "agent");
    const transport = new FakeContinuityTransport({
      now: () => NOW,
      daemon: "older-daemon",
    });
    const events: PiContinuityExtensionEvent[] = [];
    const logs: string[] = [];
    const extension = createCortexExtension({
      engine,
      principal,
      now: () => NOW,
      continuityTransport: transport,
      continuityRecipient: "hermes:reviewer",
      logger: (message) => logs.push(message),
      onContinuityEvent: (event) => events.push(event),
    });
    const driver = new PiLifecycleDriver({
      factories: [extension],
      engine,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      initialSessionFile: "session-old.jsonl",
    });
    await driver.start({
      reason: "startup",
      previousSessionFile: "session-old.jsonl",
      sessionFile: "session-old.jsonl",
    });
    await driver.runTurn({
      prompt: "Reserve workshop",
      answer: "Noted.",
      turnIndex: 1,
    });
    const compacted = await driver.compact({
      branchEntries: branchEntries("old daemon transcript"),
      reason: "threshold",
    });
    expect(compacted.cancelled).toBe(false);
    expect(compacted.checkpoint?.evidenceId).toMatch(/^ev_pi_checkpoint_/);
    expect(
      engine
        .listEvidence(DEFAULT_PRIVATE_SCOPE_ID)
        .filter((record) => record.sourceClass === "pi_compaction_checkpoint"),
    ).toHaveLength(1);
    expect(transport.snapshot().checkpoints).toEqual([]);

    const capabilityEvent = events.find((event) => event.type === "capabilities");
    expect(
      capabilityEvent?.type === "capabilities" &&
        capabilityEvent.outcome.status,
    ).toBe("unsupported");
    if (
      capabilityEvent?.type === "capabilities" &&
      capabilityEvent.outcome.status === "unsupported"
    ) {
      expect(capabilityEvent.outcome.reason).toBe("older_daemon");
    }
    const resumeEvent = events.find((event) => event.type === "resume");
    if (resumeEvent?.type === "resume") {
      expectUnsupported(resumeEvent.outcome, "older_daemon");
    } else {
      throw new Error("missing resume event");
    }
    const appendEvent = events.find((event) => event.type === "append");
    if (appendEvent?.type === "append") {
      expectUnsupported(appendEvent.outcome, "older_daemon");
    } else {
      throw new Error("missing append event");
    }
    expect(logs).toEqual([]);
    await driver.shutdown("quit");
  });
});
