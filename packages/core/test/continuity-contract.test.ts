/**
 * Wave 54 §6.1 — continuity lifecycle contract behavior tests.
 *
 * Red-proof controls on the parent:
 *  - wrong recipient: resume/ack deny a mismatched or ungranted recipient
 *    before resolving any source references;
 *  - changed retry payload: the same (scope, session, turn, issuer) key with
 *    different content is rejected while the original acknowledgment survives;
 *  - older daemon: a missing/incompatible capability extension yields typed
 *    `unsupported`, never an implicit verified answer.
 *
 * Positive controls cover exact-retry idempotency, order and crash recovery,
 * delivery-gated cursors, bounded revalidation, feedback/review, optional
 * consent-gated capture and capture scrubbing.
 */

import { describe, expect, test } from "bun:test";

import {
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
  CONTINUITY_EVENT_TYPES,
  CONTINUITY_MAX_CAPTURE_BYTES,
  CONTINUITY_MAX_CAPTURE_TTL_MS,
  CONTINUITY_SCHEMA,
  continuityCaptureCommitment,
  continuityCheckpointContentHash,
  continuityCheckpointSigningPayload,
  continuityCheckpointToHandoff,
  continuityDedupeKey,
  negotiateContinuityCapabilities,
  validateContinuityCheckpoint,
  validateContinuityFeedbackRequest,
  verifyContinuityCheckpointSignature,
  type ContinuityCheckpoint,
  type ContinuityOutcome,
  type ContinuityResumeRequest,
  type ContinuityTransport,
} from "../src/continuity-contract.ts";
import {
  CONTINUITY_FIXTURES_V1 as fx,
  FIXTURE_KEYPAIRS,
  signContinuityFixtureCheckpoint,
} from "./continuity-contract-fixtures.ts";
import {
  FakeContinuityTransport,
  type FakeContinuityTransportOptions,
} from "./continuity-contract-fake.ts";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeTransport(
  now: () => number = () => fx.clock.now,
  options: FakeContinuityTransportOptions = {},
): FakeContinuityTransport {
  return new FakeContinuityTransport({
    now,
    grants: { [fx.scopeId]: ["alice", "bob"] },
    publicKeys: { ...fx.publicKeys },
    ...options,
  });
}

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

function signedVariant(
  changes: Partial<Omit<ContinuityCheckpoint, "signature">>,
  base: ContinuityCheckpoint = fx.checkpoints.base,
): ContinuityCheckpoint {
  const { signature: _signature, ...body } = clone(base);
  return signContinuityFixtureCheckpoint({ ...body, ...changes });
}

describe("continuity contract v1 fixtures and checkpoint validation", () => {
  test("fixtures are frozen plain JSON and validate as v1", () => {
    expect(CONTINUITY_SCHEMA).toBe("cortex/continuity@1");
    expect(fx.schema).toBe(CONTINUITY_SCHEMA);
    expect(JSON.parse(JSON.stringify(fx))).toEqual(fx);
    expect(Object.isFrozen(fx)).toBe(true);
    expect(Object.isFrozen(fx.checkpoints.base)).toBe(true);
    expect(JSON.stringify(fx)).not.toContain("PRIVATE KEY");
    expect(FIXTURE_KEYPAIRS.alice.privateKeyPem).toContain("PRIVATE KEY");

    for (const checkpoint of [
      fx.checkpoints.base,
      fx.checkpoints.changedRetry,
      fx.checkpoints.followUp,
      fx.checkpoints.capture,
    ]) {
      expect(validateContinuityCheckpoint(checkpoint)).toEqual({ ok: true });
    }
    expect(
      validateContinuityCheckpoint({
        ...clone(fx.checkpoints.base),
        schema: "cortex/continuity@0",
      }),
    ).toMatchObject({ ok: false, code: "continuity.invalid_checkpoint", field: "schema" });
    expect(
      validateContinuityCheckpoint({ ...clone(fx.checkpoints.base), rawToolOutput: "raw" }),
    ).toMatchObject({
      ok: false,
      code: "continuity.invalid_checkpoint",
      field: "rawToolOutput",
    });

    expect(continuityCheckpointToHandoff(fx.checkpoints.base)).toEqual({
      scopeId: fx.scopeId,
      fromPrincipal: "alice",
      toPrincipal: "bob",
      beliefIds: ["bel_project_a_grant", "bel_workshop_default_hours"],
    });
  });

  test("validation rejects cross-scope refs, bad order and unsafe capture", () => {
    const crossScope = clone(fx.checkpoints.base);
    crossScope.sourceRefs[0] = {
      ...crossScope.sourceRefs[0]!,
      scopeId: "scope-other",
    };
    expect(validateContinuityCheckpoint(crossScope)).toMatchObject({
      ok: false,
      code: "continuity.scope_mismatch",
      field: "sourceRefs[0].scopeId",
    });

    expect(
      validateContinuityCheckpoint({
        ...clone(fx.checkpoints.base),
        sequence: 3,
        priorSequence: 0,
      }),
    ).toMatchObject({ ok: false, field: "sequence" });
    expect(
      validateContinuityCheckpoint({ ...clone(fx.checkpoints.base), actor: "bob" }),
    ).toMatchObject({ ok: false, field: "actor" });
    expect(
      validateContinuityCheckpoint({
        ...clone(fx.checkpoints.base),
        lastAcknowledgedRevision: -1,
      }),
    ).toMatchObject({ ok: false, field: "lastAcknowledgedRevision" });

    const capture = fx.checkpoints.capture.capture!;
    const withoutConsent = clone(fx.checkpoints.capture);
    withoutConsent.capture = { ...capture, consent: false as unknown as true };
    expect(validateContinuityCheckpoint(withoutConsent)).toMatchObject({
      ok: false,
      code: "continuity.invalid_capture",
      field: "capture.consent",
    });

    const oversize = clone(fx.checkpoints.capture);
    oversize.capture = {
      ...capture,
      text: "x".repeat(CONTINUITY_MAX_CAPTURE_BYTES + 1),
    };
    expect(validateContinuityCheckpoint(oversize)).toMatchObject({
      ok: false,
      code: "continuity.invalid_capture",
      field: "capture.text",
    });

    const tooLong = clone(fx.checkpoints.capture);
    tooLong.capture = {
      ...capture,
      expiresAt: oversize.createdAt + CONTINUITY_MAX_CAPTURE_TTL_MS + 1,
    };
    expect(validateContinuityCheckpoint(tooLong)).toMatchObject({
      ok: false,
      code: "continuity.invalid_capture",
      field: "capture.expiresAt",
    });

    const alreadyExpired = clone(fx.checkpoints.capture);
    alreadyExpired.capture = { ...capture, expiresAt: alreadyExpired.createdAt };
    expect(validateContinuityCheckpoint(alreadyExpired)).toMatchObject({
      ok: false,
      code: "continuity.invalid_capture",
      field: "capture.expiresAt",
    });

    const badKind = clone(fx.requests.feedbackOutdated);
    badKind.event.kind = "helpful" as typeof badKind.event.kind;
    expect(validateContinuityFeedbackRequest(badKind)).toMatchObject({
      ok: false,
      code: "continuity.invalid_feedback",
      field: "event.kind",
    });
  });

  test("capture commitment rejects substitution and injection on signed checkpoints", async () => {
    const aliceKey = fx.publicKeys.alice!;
    expect(fx.checkpoints.base.captureCommitment).toBeNull();
    expect(fx.checkpoints.capture.captureCommitment).toBe(
      fx.expected.captureCommitment,
    );

    const injected = clone(fx.checkpoints.base);
    injected.capture = clone(fx.checkpoints.capture.capture!);
    expect(validateContinuityCheckpoint(injected)).toMatchObject({
      ok: false,
      code: "continuity.invalid_capture",
      field: "capture",
    });
    expect(verifyContinuityCheckpointSignature(injected, aliceKey)).toBe(false);

    // Even a commitment forged onto a signed no-capture checkpoint needs a new signature.
    const injectedWithCommitment = clone(injected);
    injectedWithCommitment.captureCommitment = continuityCaptureCommitment(
      injectedWithCommitment.capture!,
    );
    expect(validateContinuityCheckpoint(injectedWithCommitment)).toEqual({ ok: true });
    expect(verifyContinuityCheckpointSignature(injectedWithCommitment, aliceKey)).toBe(
      false,
    );
    const transport = makeTransport();
    const rejectedInjection = rejected(
      await transport.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: injectedWithCommitment,
      }),
    );
    expect(rejectedInjection.code).toBe("continuity.signature_invalid");
    expect(transport.snapshot().checkpoints).toHaveLength(0);

    const substitutions: Array<
      (capture: { text: string; consent: boolean; expiresAt: number }) => void
    > = [
      (capture) => {
        capture.text = "substituted tool output";
      },
      (capture) => {
        capture.consent = false;
      },
      (capture) => {
        capture.expiresAt += 1;
      },
    ];
    for (const mutate of substitutions) {
      const substituted = clone(fx.checkpoints.capture);
      mutate(substituted.capture!);
      expect(validateContinuityCheckpoint(substituted)).toMatchObject({
        ok: false,
        code: "continuity.invalid_capture",
      });
      expect(verifyContinuityCheckpointSignature(substituted, aliceKey)).toBe(
        false,
      );
    }

    const substitutedRehashed = clone(fx.checkpoints.capture);
    substitutedRehashed.capture!.text = "substituted tool output";
    substitutedRehashed.captureCommitment = continuityCaptureCommitment(
      substitutedRehashed.capture!,
    );
    expect(validateContinuityCheckpoint(substitutedRehashed)).toEqual({ ok: true });
    expect(verifyContinuityCheckpointSignature(substitutedRehashed, aliceKey)).toBe(
      false,
    );
    const rejectedSubstitution = rejected(
      await transport.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: substitutedRehashed,
      }),
    );
    expect(rejectedSubstitution.code).toBe("continuity.signature_invalid");

    const { signature: _signature, ...captureBody } = clone(fx.checkpoints.capture);
    const newCapture = { ...captureBody.capture!, text: "re-signed capture" };
    const reSigned = signContinuityFixtureCheckpoint({
      ...captureBody,
      capture: newCapture,
      captureCommitment: continuityCaptureCommitment(newCapture),
    });
    expect(validateContinuityCheckpoint(reSigned)).toEqual({ ok: true });
    expect(verifyContinuityCheckpointSignature(reSigned, aliceKey)).toBe(true);

    const scrubbed = clone(fx.checkpoints.capture);
    delete scrubbed.capture;
    expect(validateContinuityCheckpoint(scrubbed)).toEqual({ ok: true });
    expect(scrubbed.captureCommitment).toBe(fx.expected.captureCommitment);
    expect(verifyContinuityCheckpointSignature(scrubbed, aliceKey)).toBe(true);
  });

  test("signature binds actor and scope while capture is scrubbable", () => {
    const base = fx.checkpoints.base;
    const aliceKey = fx.publicKeys.alice!;
    const bobKey = fx.publicKeys.bob!;
    expect(verifyContinuityCheckpointSignature(base, aliceKey)).toBe(true);
    expect(verifyContinuityCheckpointSignature(base, bobKey)).toBe(false);

    const moved = clone(base);
    moved.scopeId = "scope-other";
    expect(verifyContinuityCheckpointSignature(moved, aliceKey)).toBe(false);

    const edited = clone(base);
    edited.unresolvedSettings = ["workshop.other_setting"];
    expect(verifyContinuityCheckpointSignature(edited, aliceKey)).toBe(false);

    const otherActor = clone(base);
    otherActor.actor = "bob";
    expect(verifyContinuityCheckpointSignature(otherActor, aliceKey)).toBe(false);

    const substituted = clone(fx.checkpoints.capture);
    substituted.capture = {
      ...substituted.capture!,
      text: "changed capture text",
    };
    expect(verifyContinuityCheckpointSignature(substituted, aliceKey)).toBe(false);
    const scrubbed = clone(fx.checkpoints.capture);
    delete scrubbed.capture;
    expect(verifyContinuityCheckpointSignature(scrubbed, aliceKey)).toBe(true);

    expect(continuityCheckpointSigningPayload(base)).toContain(fx.scopeId);
    expect(
      continuityCheckpointSigningPayload(fx.checkpoints.capture),
    ).not.toContain("reserve workshop four hours");
  });
});

describe("append idempotency, changed payload rejection and order", () => {
  test("exact retry returns the original acknowledgment without a new effect", async () => {
    const transport: ContinuityTransport = makeTransport();
    const first = okResult(await transport.append(fx.requests.append));
    expect(first.duplicate).toBe(false);
    expect(first.ack).toEqual(fx.expected.baseAck);

    const retry = okResult(await transport.append(fx.requests.appendRetry));
    expect(retry.duplicate).toBe(true);
    expect(retry.ack).toEqual(first.ack);

    const snapshot = (transport as FakeContinuityTransport).snapshot();
    expect(snapshot.checkpoints).toHaveLength(1);
    expect(snapshot.acknowledgments).toHaveLength(1);
    expect(snapshot.headRevisions[`${fx.scopeId}/${fx.sessionId}`]).toBe(1);
  });

  test("changed payload under the same key is rejected and original record survives", async () => {
    const transport = makeTransport();
    const first = okResult(await transport.append(fx.requests.append));
    expect(continuityDedupeKey(fx.checkpoints.changedRetry)).toBe(
      continuityDedupeKey(fx.checkpoints.base),
    );
    expect(continuityCheckpointContentHash(fx.checkpoints.changedRetry)).not.toBe(
      continuityCheckpointContentHash(fx.checkpoints.base),
    );

    const conflict = rejected(await transport.append(fx.requests.changedAppendRetry));
    expect(conflict.code).toBe("continuity.payload_conflict");
    expect(conflict.retryable).toBe(false);
    expect(conflict.details?.key).toBe(fx.expected.baseKey);

    const snapshot = transport.snapshot();
    expect(snapshot.checkpoints).toHaveLength(1);
    expect(snapshot.checkpoints[0]!.contentHash).toBe(fx.expected.baseContentHash);
    expect(snapshot.checkpoints[0]!.checkpoint).toEqual(fx.checkpoints.base);

    const retriedOriginal = okResult(await transport.append(fx.requests.append));
    expect(retriedOriginal.duplicate).toBe(true);
    expect(retriedOriginal.ack).toEqual(first.ack);
    expect(transport.headRevision(fx.scopeId, fx.sessionId)).toBe(1);
  });

  test("order survives retries and a commit whose acknowledgment was interrupted", async () => {
    const transport = makeTransport();
    const first = okResult(await transport.append(fx.requests.append));
    expect(
      okResult(await transport.append(fx.requests.appendRetry)).ack,
    ).toEqual(first.ack);

    transport.interruptNextAppendAfterCommit();
    const followUp = {
      schema: CONTINUITY_SCHEMA,
      checkpoint: fx.checkpoints.followUp,
    } as const;
    const lost = rejected(await transport.append(followUp));
    expect(lost.code).toBe("continuity.interrupted");
    expect(lost.retryable).toBe(true);
    expect(lost.details?.committedRevision).toBe(2);
    expect(transport.headRevision(fx.scopeId, fx.sessionId)).toBe(2);

    const recovered = okResult(await transport.append(followUp));
    expect(recovered.duplicate).toBe(true);
    expect(recovered.ack.revision).toBe(2);
    expect(recovered.ack.key).toBe(continuityDedupeKey(fx.checkpoints.followUp));
    expect(transport.snapshot().checkpoints).toHaveLength(2);

    const earlyRetry = okResult(await transport.append(fx.requests.append));
    expect(earlyRetry.duplicate).toBe(true);
    expect(earlyRetry.ack).toEqual(first.ack);

    const third = signedVariant({
      checkpointId: "chk_p54_0003",
      turnId: "turn_p54_0003",
      sequence: 3,
      priorSequence: 2,
      unresolvedSettings: [],
      lastAcknowledgedRevision: 2,
      createdAt: fx.clock.now - 500,
    });
    const thirdAck = okResult(
      await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint: third }),
    );
    expect(thirdAck.ack.revision).toBe(3);

    const stale = signedVariant({
      checkpointId: "chk_p54_stale",
      turnId: "turn_p54_stale",
      sequence: 2,
      priorSequence: 1,
    });
    const conflict = rejected(
      await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint: stale }),
    );
    expect(conflict.code).toBe("continuity.sequence_conflict");
    expect(conflict.details).toEqual({ expectedPriorSequence: 3, priorSequence: 1 });

    const forged = signedVariant({
      checkpointId: "chk_p54_forged",
      turnId: "turn_p54_forged",
      sequence: 4,
      priorSequence: 3,
    });
    forged.signature = `${forged.signature.startsWith("0") ? "1" : "0"}${forged.signature.slice(1)}`;
    const badSignature = rejected(
      await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint: forged }),
    );
    expect(badSignature.code).toBe("continuity.signature_invalid");
    expect(transport.headRevision(fx.scopeId, fx.sessionId)).toBe(3);
  });
});

describe("recipient and grant checks before reference resolution", () => {
  test("wrong recipient is denied without leaking checkpoint content", async () => {
    const transport = makeTransport();
    okResult(await transport.append(fx.requests.append));

    const wrong = await transport.resume(fx.requests.wrongRecipientResume);
    const wrongRejected = rejected(wrong);
    expect(wrongRejected.code).toBe("continuity.wrong_recipient");
    expect(wrongRejected.retryable).toBe(false);
    expect(JSON.stringify(wrong)).not.toContain("ev_handbook_workshop_hours");
    expect(JSON.stringify(wrong)).not.toContain("workshop.project_b_allocation");

    const swapped = rejected(
      await transport.resume({
        ...fx.requests.wrongRecipientResume,
        principal: "bob",
        recipient: "alice",
      }),
    );
    expect(swapped.code).toBe("continuity.wrong_recipient");

    const allowed = okResult(await transport.resume(fx.requests.missingCursorResume));
    expect(allowed.checkpoints).toHaveLength(1);
    expect(allowed.checkpoints[0]!.sourceRefs[0]!.evidenceId).toBe(
      "ev_handbook_workshop_hours",
    );
    expect(allowed.unresolvedSettings).toEqual(["workshop.project_b_allocation"]);

    transport.revoke(fx.scopeId, "bob");
    const revoked = rejected(await transport.resume(fx.requests.missingCursorResume));
    expect(revoked.code).toBe("continuity.wrong_recipient");
    expect(JSON.stringify(revoked)).not.toContain("ev_handbook_workshop_hours");

    transport.grant(fx.scopeId, "bob");
    const wrongAck = rejected(
      await transport.acknowledge({
        ...fx.requests.acknowledge,
        principal: "mallory",
      }),
    );
    expect(wrongAck.code).toBe("continuity.wrong_recipient");
    expect(transport.snapshot().cursors).toHaveLength(0);
  });
});

describe("older daemon compatibility", () => {
  test("capability negotiation yields typed unsupported, never ok", async () => {
    const supported = negotiateContinuityCapabilities(fx.responses.capabilities);
    expect(supported.status).toBe("ok");
    if (supported.status === "ok") {
      expect(supported.capabilities.schema).toBe(CONTINUITY_SCHEMA);
      expect(supported.capabilities.events).toEqual([...CONTINUITY_EVENT_TYPES]);
      expect(supported.capabilities.capture).toBe(true);
    }

    expect(negotiateContinuityCapabilities(fx.responses.olderDaemon)).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(negotiateContinuityCapabilities({})).toMatchObject({
      status: "unsupported",
      reason: "older_daemon",
    });
    expect(negotiateContinuityCapabilities(fx.responses.schemaMismatch)).toEqual({
      status: "unsupported",
      reason: "schema_mismatch",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: "cortex/continuity@0",
    });
    expect(negotiateContinuityCapabilities(fx.responses.missingCapability)).toEqual({
      status: "unsupported",
      reason: "missing_capability",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: CONTINUITY_SCHEMA,
    });

    const oldDaemon = makeTransport(undefined, { daemon: "older-daemon" });
    const caps = await oldDaemon.capabilities();
    expect(caps).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(await oldDaemon.append(fx.requests.append)).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(await oldDaemon.resume(fx.requests.missingCursorResume)).toMatchObject({
      status: "unsupported",
      reason: "older_daemon",
    });
    expect(await oldDaemon.acknowledge(fx.requests.acknowledge)).toMatchObject({
      status: "unsupported",
      reason: "older_daemon",
    });
    expect(await oldDaemon.feedback(fx.requests.feedbackOutdated)).toMatchObject({
      status: "unsupported",
      reason: "older_daemon",
    });
    expect(await oldDaemon.deleteCapture(fx.requests.deleteCapture)).toMatchObject({
      status: "unsupported",
      reason: "older_daemon",
    });
    expect(oldDaemon.snapshot().checkpoints).toHaveLength(0);
    expect(oldDaemon.snapshot().acknowledgments).toHaveLength(0);

    const mismatched = makeTransport(undefined, {
      capabilitiesPayload: fx.responses.schemaMismatch,
    });
    expect(await mismatched.capabilities()).toMatchObject({
      status: "unsupported",
      reason: "schema_mismatch",
    });
    expect(await mismatched.append(fx.requests.append)).toMatchObject({
      status: "unsupported",
      reason: "schema_mismatch",
      receivedSchema: "cortex/continuity@0",
    });
    expect(mismatched.snapshot().checkpoints).toHaveLength(0);

    const v1 = makeTransport();
    const futureRequest = {
      ...fx.requests.append,
      schema: "cortex/continuity@2",
    } as unknown as typeof fx.requests.append;
    expect(await v1.append(futureRequest)).toEqual({
      status: "unsupported",
      reason: "schema_mismatch",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: "cortex/continuity@2",
    });
  });
});

describe("acknowledged cursor, redelivery and bounded revalidation", () => {
  test("cursor advances only after delivery and new decisions remain visible", async () => {
    let clock = fx.clock.now;
    const transport = makeTransport(() => clock);
    okResult(await transport.append(fx.requests.append));
    okResult(
      await transport.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: fx.checkpoints.followUp,
      }),
    );

    const missing = okResult(
      await transport.resume(fx.requests.missingCursorResume),
    );
    expect(missing.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
    expect(missing.truncated).toBe(false);
    expect(missing.acknowledgedRevision).toBe(0);
    expect(missing.acknowledgedCursor).toBeNull();
    expect(missing.checkpoints.map((entry) => entry.checkpointId)).toEqual([
      "chk_p54_0001",
      "chk_p54_0002",
    ]);
    expect(missing.unresolvedSettings).toEqual([
      "workshop.project_b_allocation",
      "workshop.project_a_allowance",
    ]);

    // Crash before acknowledgment: the same revisions are safely redelivered.
    const redelivered = okResult(
      await transport.resume(fx.requests.missingCursorResume),
    );
    expect(redelivered).toEqual(missing);

    const notDelivered = rejected(
      await transport.acknowledge({
        ...fx.requests.acknowledge,
        delivered: false,
      }),
    );
    expect(notDelivered.code).toBe("continuity.not_delivered");
    expect(notDelivered.retryable).toBe(true);
    expect(transport.snapshot().cursors).toHaveLength(0);

    const acked = okResult(await transport.acknowledge(fx.requests.acknowledge));
    expect(acked.advanced).toBe(true);
    expect(acked.revision).toBe(1);
    expect(acked.cursor).toEqual({ revision: 1, verifiedAt: fx.clock.now });

    const fresh = okResult(await transport.resume(fx.requests.resume));
    expect(fresh.revalidation).toEqual({ required: false, bounded: false });
    expect(fresh.acknowledgedRevision).toBe(1);
    expect(fresh.acknowledgedCursor).toEqual(acked.cursor);
    expect(fresh.checkpoints.map((entry) => entry.checkpointId)).toEqual([
      "chk_p54_0002",
    ]);

    const repeatAck = okResult(await transport.acknowledge(fx.requests.acknowledge));
    expect(repeatAck.advanced).toBe(false);
    expect(repeatAck.cursor).toEqual(acked.cursor);

    const aheadAck = rejected(
      await transport.acknowledge({ ...fx.requests.acknowledge, revision: 99 }),
    );
    expect(aheadAck.code).toBe("continuity.unknown_revision");

    const stale = okResult(await transport.resume(fx.requests.staleCursorResume));
    expect(stale.revalidation).toEqual({
      required: true,
      reason: "stale_cursor",
      bounded: true,
    });
    expect(stale.checkpoints.map((entry) => entry.checkpointId)).toEqual([
      "chk_p54_0002",
    ]);

    const ahead = okResult(
      await transport.resume({
        ...fx.requests.missingCursorResume,
        cursor: { revision: 99, verifiedAt: fx.clock.now },
      }),
    );
    expect(ahead.revalidation).toEqual({
      required: true,
      reason: "cursor_ahead",
      bounded: true,
    });
    expect(ahead.checkpoints.map((entry) => entry.checkpointId)).toEqual([
      "chk_p54_0001",
      "chk_p54_0002",
    ]);

    const ackTwo = okResult(
      await transport.acknowledge({ ...fx.requests.acknowledge, revision: 2 }),
    );
    expect(ackTwo.revision).toBe(2);
    const drained = okResult(
      await transport.resume({
        ...fx.requests.resume,
        cursor: { revision: 2, verifiedAt: clock },
      }),
    );
    expect(drained.checkpoints).toEqual([]);
    expect(drained.revalidation.required).toBe(false);

    const third = signedVariant({
      checkpointId: "chk_p54_0003",
      turnId: "turn_p54_0003",
      sequence: 3,
      priorSequence: 2,
      unresolvedSettings: ["workshop.new_decision"],
      lastAcknowledgedRevision: 2,
      createdAt: fx.clock.now,
    });
    okResult(await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint: third }));
    clock += 1;
    const visible = okResult(
      await transport.resume({
        ...fx.requests.resume,
        cursor: { revision: 2, verifiedAt: fx.clock.now },
        now: fx.clock.now,
      }),
    );
    expect(visible.checkpoints.map((entry) => entry.checkpointId)).toEqual([
      "chk_p54_0003",
    ]);
    expect(visible.revalidation.required).toBe(false);
  });

  test("missing cursor revalidation is bounded and marks truncation", async () => {
    const transport = makeTransport();
    const body = clone(fx.checkpoints.base);
    const { signature: _signature, ...baseBody } = body;
    const sessionId = "sess_p54_truncated";
    const total = CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS + 1;
    for (let index = 1; index <= total; index += 1) {
      const checkpoint = signContinuityFixtureCheckpoint({
        ...baseBody,
        checkpointId: `chk_trunc_${index}`,
        sessionId,
        turnId: `turn_trunc_${index}`,
        sequence: index,
        priorSequence: index - 1,
        sourceRefs: [baseBody.sourceRefs[0]!],
        unresolvedSettings: [],
        createdAt: fx.clock.now - 1000 + index,
      });
      okResult(await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint }));
    }
    const result = okResult(
      await transport.resume({
        ...fx.requests.missingCursorResume,
        sessionId,
      }),
    );
    expect(result.headRevision).toBe(total);
    expect(result.checkpoints).toHaveLength(
      CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
    );
    expect(result.truncated).toBe(true);
    expect(result.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
  });
});

describe("feedback, capture and fake transport seam", () => {
  test("feedback is idempotent, outdated opens one review and standing never changes", async () => {
    const transport = makeTransport();
    const first = okResult(await transport.feedback(fx.requests.feedbackOutdated));
    expect(first.duplicate).toBe(false);
    expect(first.reviewOpened).toBe(true);
    expect(first.reviewId).toMatch(/^review_[0-9a-f]{16}$/u);
    expect(first.standingChanged).toBe(false);

    const retry = okResult(await transport.feedback(fx.requests.feedbackOutdated));
    expect(retry.duplicate).toBe(true);
    expect(retry.reviewId).toBe(first.reviewId);
    expect(retry.standingChanged).toBe(false);

    const snapshot = transport.snapshot();
    expect(snapshot.feedbacks).toHaveLength(1);
    expect(snapshot.reviews).toHaveLength(1);
    expect(snapshot.reviews[0]!.target.evidenceId).toBe(
      "ev_grant_project_a_four_hours",
    );

    const changedTarget = clone(fx.requests.feedbackOutdated);
    changedTarget.event.target = {
      scopeId: fx.scopeId,
      evidenceId: "ev_handbook_workshop_hours",
      contentHash: fx.checkpoints.base.sourceRefs[0]!.contentHash,
    };
    const conflict = rejected(await transport.feedback(changedTarget));
    expect(conflict.code).toBe("continuity.payload_conflict");
    expect(transport.snapshot().feedbacks).toHaveLength(1);

    const otherKind = clone(fx.requests.feedbackOutdated);
    otherKind.event.kind = "irrelevant";
    const recorded = okResult(await transport.feedback(otherKind));
    expect(recorded.reviewOpened).toBe(false);
    expect(recorded.standingChanged).toBe(false);
    expect(recorded.duplicate).toBe(false);
    expect(transport.snapshot().reviews).toHaveLength(1);

    const wrongPrincipal = rejected(
      await transport.feedback({
        ...fx.requests.feedbackOutdated,
        principal: "mallory",
      }),
    );
    expect(wrongPrincipal.code).toBe("continuity.unauthorized");

    const crossScope = clone(fx.requests.feedbackOutdated);
    crossScope.event.target.scopeId = "scope-other";
    expect(validateContinuityFeedbackRequest(crossScope)).toMatchObject({
      ok: false,
      code: "continuity.scope_mismatch",
    });
  });

  test("optional capture needs consent and deletion scrubs it without breaking signature", async () => {
    const transport = makeTransport();
    const captureRequest = {
      schema: CONTINUITY_SCHEMA,
      checkpoint: fx.checkpoints.capture,
    } as const;
    okResult(await transport.append(captureRequest));
    const captureSession = fx.checkpoints.capture.sessionId;
    const captureResume: ContinuityResumeRequest = {
      schema: CONTINUITY_SCHEMA,
      scopeId: fx.scopeId,
      sessionId: captureSession,
      principal: "bob",
      recipient: "bob",
      cursor: null,
      now: fx.clock.now,
    };
    const visible = okResult(await transport.resume(captureResume));
    expect(visible.checkpoints[0]!.capture?.text).toContain("workshop");

    const wrongDeleter = rejected(
      await transport.deleteCapture({
        ...fx.requests.deleteCapture,
        principal: "mallory",
      }),
    );
    expect(wrongDeleter.code).toBe("continuity.unauthorized");

    const deleted = okResult(await transport.deleteCapture(fx.requests.deleteCapture));
    expect(deleted.deleted).toBe(true);
    const afterDelete = okResult(
      await transport.resume({ ...captureResume, now: fx.clock.now + 1 }),
    );
    expect(afterDelete.checkpoints[0]!.capture).toBeUndefined();
    expect(afterDelete.checkpoints[0]!.captureCommitment).toBe(
      fx.expected.captureCommitment,
    );
    expect(validateContinuityCheckpoint(afterDelete.checkpoints[0]!)).toEqual({
      ok: true,
    });
    expect(
      verifyContinuityCheckpointSignature(
        afterDelete.checkpoints[0]!,
        fx.publicKeys.alice!,
      ),
    ).toBe(true);
    const snapshot = transport.snapshot();
    expect(snapshot.acknowledgments[0]!.contentHash).toBe(
      fx.expected.captureContentHash,
    );
    expect(snapshot.checkpoints[0]!.checkpoint.capture).toBeUndefined();

    const again = okResult(await transport.deleteCapture(fx.requests.deleteCapture));
    expect(again.deleted).toBe(false);

    // A read scrubs an expired capture copy without mutating stored state.
    const fresh = makeTransport();
    okResult(await fresh.append(captureRequest));
    const expiredNow = fx.checkpoints.capture.capture!.expiresAt + 1;
    const expired = okResult(
      await fresh.resume({ ...captureResume, now: expiredNow }),
    );
    expect(expired.checkpoints[0]!.capture).toBeUndefined();
    expect(fresh.snapshot().checkpoints[0]!.checkpoint.capture?.text).toContain(
      "workshop",
    );
  });
});
