/**
 * Wave 54 §6.1 — real SQLite continuity transport, crash recovery, retention
 * and additive migration tests.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTINUITY_CURSOR_MAX_AGE_MS,
  CONTINUITY_SCHEMA,
  CortexEngine,
  continuityCaptureCommitment,
  continuityCheckpointContentHash,
  continuityDedupeKey,
  continuityFeedbackKey,
  generateKeypair,
  openDatabase,
  verifyContinuityCheckpointSignature,
  type ContinuityCheckpoint,
  type ContinuityOutcome,
  type ContinuityResumeRequest,
  type ContinuityTransport,
  type CortexEngineOptions,
} from "../src/index.ts";
import {
  CONTINUITY_FIXTURES_V1 as fx,
  FIXTURE_KEYPAIRS,
  signContinuityFixtureCheckpoint,
} from "./continuity-contract-fixtures.ts";

const SCOPE = fx.scopeId;
const ALICE = "alice";
const BOB = "bob";
const CAROL = "carol";

const tempDirs: string[] = [];
const engines: CortexEngine[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-a21-"));
  tempDirs.push(dir);
  return join(dir, "cortex.db");
}

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface ClockRef {
  now: number;
}

function makeEngine(
  dbPath: string,
  clock: ClockRef,
  continuity: CortexEngineOptions["continuity"] = {},
): CortexEngine {
  const engine = new CortexEngine({
    dbPath,
    now: () => clock.now,
    continuity: {
      grants: { [SCOPE]: [ALICE, BOB, CAROL] },
      ...continuity,
    },
  });
  engines.push(engine);
  engine.registerPrincipal(FIXTURE_KEYPAIRS.alice);
  engine.registerPrincipal(FIXTURE_KEYPAIRS.bob);
  if (!engine.getScope(SCOPE)) {
    engine.createScope(
      { id: SCOPE, name: "Workshop", kind: "team" },
      FIXTURE_KEYPAIRS.alice,
    );
  }
  return engine;
}

function closeEngine(engine: CortexEngine): void {
  const index = engines.indexOf(engine);
  if (index >= 0) engines.splice(index, 1);
  engine.close();
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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

function sequenceCheckpoint(
  index: number,
  sessionId: string = fx.sessionId,
): ContinuityCheckpoint {
  const { signature: _signature, ...baseBody } = clone(fx.checkpoints.base);
  return signContinuityFixtureCheckpoint({
    ...baseBody,
    checkpointId: `chk_seq_${index}`,
    sessionId,
    turnId: `turn_seq_${index}`,
    sequence: index,
    priorSequence: index - 1,
    unresolvedSettings: [`workshop.unresolved_${index}`],
    lastAcknowledgedRevision: index > 1 ? index - 1 : null,
  });
}

function auditTypes(engine: CortexEngine): string[] {
  return engine
    .listAuditEntries()
    .map((entry) => entry.entryType);
}

function checkpointRows(engine: CortexEngine): number {
  return Number(
    engine.db
      .prepare("SELECT COUNT(*) AS n FROM continuity_checkpoints")
      .get<{ n: number }>()?.n ?? 0,
  );
}

describe("a21 governed SQLite continuity append, uniqueness and crashes", () => {
  test("append is idempotent per (scope, session, turn, issuer) with permanent retry semantics", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    const engine = makeEngine(dbPath, clock);
    const transport = engine.continuity as ContinuityTransport;

    const caps = await transport.capabilities();
    expect(caps.status).toBe("ok");
    if (caps.status === "ok") {
      expect(caps.capabilities).toEqual({
        schema: CONTINUITY_SCHEMA,
        events: ["checkpoint.append", "handoff.resume", "ack.advance", "feedback.record"],
        capture: false,
        maxRevalidationCheckpoints: 32,
      });
    }

    const first = okResult(await transport.append(fx.requests.append));
    expect(first.duplicate).toBe(false);
    expect(first.ack).toEqual(fx.expected.baseAck);

    const retry = okResult(await transport.append(fx.requests.appendRetry));
    expect(retry.duplicate).toBe(true);
    expect(retry.ack).toEqual(first.ack);

    expect(checkpointRows(engine)).toBe(1);
    expect(auditTypes(engine).filter((type) => type === "continuity.append")).toHaveLength(1);

    const conflict = rejected(await transport.append(fx.requests.changedAppendRetry));
    expect(conflict.code).toBe("continuity.payload_conflict");
    expect(conflict.details).toEqual({ key: fx.expected.baseKey });
    expect(engine.continuity.snapshot().checkpoints).toHaveLength(1);
    expect(engine.continuity.snapshot().checkpoints[0]!.contentHash).toBe(
      fx.expected.baseContentHash,
    );
    expect(engine.continuity.snapshot().checkpoints[0]!.checkpoint).toEqual(
      fx.checkpoints.base,
    );

    // Same dedupe key with a changed recipient must conflict, never reuse the key.
    const changedRecipient = signedVariant({ recipient: CAROL });
    expect(continuityDedupeKey(changedRecipient)).toBe(fx.expected.baseKey);
    expect(continuityCheckpointContentHash(changedRecipient)).not.toBe(
      fx.expected.baseContentHash,
    );
    const recipientConflict = rejected(
      await transport.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: changedRecipient,
      }),
    );
    expect(recipientConflict.code).toBe("continuity.payload_conflict");
    expect(engine.continuity.snapshot().checkpoints[0]!.checkpoint.recipient).toBe(BOB);
    expect(engine.continuity.headRevision(SCOPE, fx.sessionId)).toBe(1);

    const ungrantedRecipient = signedVariant({ recipient: "mallory" });
    expect(
      rejected(
        await transport.append({
          schema: CONTINUITY_SCHEMA,
          checkpoint: ungrantedRecipient,
        }),
      ).code,
    ).toBe("continuity.payload_conflict");

    const staleOrder = signedVariant({
      checkpointId: "chk_stale_order",
      turnId: "turn_stale_order",
      sequence: 1,
      priorSequence: 0,
    });
    const sequenceConflict = rejected(
      await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint: staleOrder }),
    );
    expect(sequenceConflict.code).toBe("continuity.sequence_conflict");
    expect(sequenceConflict.details).toEqual({
      expectedPriorSequence: 1,
      priorSequence: 0,
    });

    const forged = signedVariant({
      checkpointId: "chk_forged",
      turnId: "turn_forged",
      sequence: 2,
      priorSequence: 1,
    });
    forged.signature = `${forged.signature.startsWith("0") ? "1" : "0"}${forged.signature.slice(1)}`;
    expect(
      rejected(
        await transport.append({ schema: CONTINUITY_SCHEMA, checkpoint: forged }),
      ).code,
    ).toBe("continuity.signature_invalid");

    const wrongRecipient = signedVariant({
      checkpointId: "chk_wrong_recipient",
      sessionId: "sess_wrong_recipient",
      turnId: "turn_wrong_recipient",
      sequence: 1,
      priorSequence: 0,
      recipient: "mallory",
    });
    expect(
      rejected(
        await transport.append({
          schema: CONTINUITY_SCHEMA,
          checkpoint: wrongRecipient,
        }),
      ).code,
    ).toBe("continuity.wrong_recipient");
    expect(engine.continuity.headRevision(SCOPE, "sess_wrong_recipient")).toBe(0);

    const unknownField = rejected(
      await transport.append({
        ...clone(fx.requests.append),
        rawToolOutput: "raw tool output",
      } as unknown as typeof fx.requests.append),
    );
    expect(unknownField.code).toBe("continuity.invalid_request");
    expect(
      rejected(
        await transport.append({
          schema: CONTINUITY_SCHEMA,
          checkpoint: { ...clone(fx.checkpoints.base), rawToolOutput: "raw" } as unknown as ContinuityCheckpoint,
        }),
      ).code,
    ).toBe("continuity.invalid_checkpoint");
    expect(engine.continuity.snapshot().checkpoints).toHaveLength(1);

    // Context binding: an authenticated caller that is not the sender is rejected.
    const aliceContext = { authenticatedPrincipal: ALICE };
    const bobContext = { authenticatedPrincipal: BOB };
    expect(
      rejected(
        await engine.continuity.append(fx.requests.append, bobContext),
      ).code,
    ).toBe("continuity.unauthorized");
    const followed = signedVariant({
      checkpointId: "chk_seq2",
      turnId: "turn_seq2",
      sequence: 2,
      priorSequence: 1,
      lastAcknowledgedRevision: 1,
    });
    expect(
      okResult(
        await engine.continuity.append(
          { schema: CONTINUITY_SCHEMA, checkpoint: followed },
          aliceContext,
        ),
      ).ack.revision,
    ).toBe(2);
  });

  test("interrupted commit response replays the original ack after SQLite reopen", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    let engine = makeEngine(dbPath, clock);

    okResult(await engine.continuity.append(fx.requests.append));
    engine.continuity.interruptNextAppendAfterCommit();
    const followUpRequest = {
      schema: CONTINUITY_SCHEMA,
      checkpoint: fx.checkpoints.followUp,
    } as const;
    const lost = rejected(await engine.continuity.append(followUpRequest));
    expect(lost.code).toBe("continuity.interrupted");
    expect(lost.retryable).toBe(true);
    expect(lost.details).toEqual({
      key: continuityDedupeKey(fx.checkpoints.followUp),
      committedRevision: 2,
    });
    expect(engine.continuity.headRevision(SCOPE, fx.sessionId)).toBe(2);
    expect(checkpointRows(engine)).toBe(2);

    closeEngine(engine);
    engine = makeEngine(dbPath, clock);

    const recovered = okResult(await engine.continuity.append(followUpRequest));
    expect(recovered.duplicate).toBe(true);
    expect(recovered.ack.revision).toBe(2);
    expect(checkpointRows(engine)).toBe(2);
    expect(auditTypes(engine).filter((type) => type === "continuity.append")).toHaveLength(2);

    const resumed = okResult(
      await engine.continuity.resume({
        schema: CONTINUITY_SCHEMA,
        scopeId: SCOPE,
        sessionId: fx.sessionId,
        principal: BOB,
        recipient: BOB,
        cursor: null,
        now: clock.now,
      }),
    );
    expect(resumed.headRevision).toBe(2);
    expect(resumed.checkpoints.map((entry) => entry.checkpointId)).toEqual([
      "chk_p54_0001",
      "chk_p54_0002",
    ]);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("read-only resume writes nothing, checks recipient/grants and caps revalidation at 32", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    const engine = makeEngine(dbPath, clock);
    okResult(await engine.continuity.append(fx.requests.append));
    okResult(
      await engine.continuity.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: fx.checkpoints.followUp,
      }),
    );

    const beforeWrites = engine.db.busyMetrics?.().totalWrites ?? 0;
    const beforeAudit = engine.listAuditEntries().length;
    const beforeDataVersion =
      engine.db.prepare("PRAGMA data_version").get<{ data_version: number }>()?.data_version ?? 0;

    const missing = okResult(
      await engine.continuity.resume(fx.requests.missingCursorResume),
    );
    expect(missing.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
    expect(missing.checkpoints).toHaveLength(2);
    expect(missing.unresolvedSettings).toEqual([
      "workshop.project_b_allocation",
      "workshop.project_a_allowance",
    ]);

    const stale = okResult(
      await engine.continuity.resume({
        ...fx.requests.missingCursorResume,
        cursor: {
          revision: 1,
          verifiedAt: clock.now - CONTINUITY_CURSOR_MAX_AGE_MS - 1,
        },
      }),
    );
    expect(stale.revalidation.reason).toBe("stale_cursor");
    expect(stale.checkpoints.map((entry) => entry.checkpointId)).toEqual(["chk_p54_0002"]);

    const ahead = okResult(
      await engine.continuity.resume({
        ...fx.requests.missingCursorResume,
        cursor: { revision: 99, verifiedAt: clock.now },
      }),
    );
    expect(ahead.revalidation.reason).toBe("cursor_ahead");
    expect(ahead.checkpoints).toHaveLength(2);

    const fresh = okResult(
      await engine.continuity.resume({
        ...fx.requests.missingCursorResume,
        cursor: { revision: 1, verifiedAt: clock.now },
      }),
    );
    expect(fresh.revalidation).toEqual({ required: false, bounded: false });
    expect(fresh.checkpoints.map((entry) => entry.checkpointId)).toEqual(["chk_p54_0002"]);

    // Wrong recipient / revoked grant deny before resolving refs (no leakage).
    const wrong = await engine.continuity.resume(fx.requests.wrongRecipientResume);
    const wrongRejected = rejected(wrong);
    expect(wrongRejected.code).toBe("continuity.wrong_recipient");
    expect(JSON.stringify(wrong)).not.toContain("ev_handbook_workshop_hours");
    expect(JSON.stringify(wrong)).not.toContain("workshop.project_b_allocation");
    const swapped = rejected(
      await engine.continuity.resume({
        ...fx.requests.missingCursorResume,
        principal: BOB,
        recipient: ALICE,
      }),
    );
    expect(swapped.code).toBe("continuity.wrong_recipient");

    // Zero writes, zero audit mutations and unchanged data_version across resume.
    expect(engine.db.busyMetrics?.().totalWrites ?? 0).toBe(beforeWrites);
    expect(engine.listAuditEntries().length).toBe(beforeAudit);
    expect(
      engine.db.prepare("PRAGMA data_version").get<{ data_version: number }>()?.data_version ?? 0,
    ).toBe(beforeDataVersion);

    engine.revokeContinuity(SCOPE, BOB);
    const revoked = rejected(
      await engine.continuity.resume(fx.requests.missingCursorResume),
    );
    expect(revoked.code).toBe("continuity.wrong_recipient");
    expect(JSON.stringify(revoked)).not.toContain("ev_handbook_workshop_hours");
    engine.grantContinuity(SCOPE, BOB);

    // 34 checkpoints bounded to 32 with truncated=true; fresh read-only resume.
    const truncSession = "sess_p54_truncated_34";
    for (let index = 1; index <= 34; index += 1) {
      okResult(
        await engine.continuity.append({
          schema: CONTINUITY_SCHEMA,
          checkpoint: sequenceCheckpoint(index, truncSession),
        }),
      );
    }
    const writesBeforeTruncated = engine.db.busyMetrics?.().totalWrites ?? 0;
    const truncated = okResult(
      await engine.continuity.resume({
        ...fx.requests.missingCursorResume,
        sessionId: truncSession,
      }),
    );
    expect(truncated.headRevision).toBe(34);
    expect(truncated.checkpoints).toHaveLength(32);
    expect(truncated.truncated).toBe(true);
    expect(truncated.revalidation).toEqual({
      required: true,
      reason: "missing_cursor",
      bounded: true,
    });
    expect(engine.db.busyMetrics?.().totalWrites ?? 0).toBe(writesBeforeTruncated);
  });
});

describe("a21 explicit ack, delivery crash recovery and cursor retention", () => {
  test("ack requires delivery, is idempotent, survives restart and stays independent of revocation", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    let engine = makeEngine(dbPath, clock);
    okResult(await engine.continuity.append(fx.requests.append));
    okResult(
      await engine.continuity.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: fx.checkpoints.followUp,
      }),
    );

    const delivered = okResult(
      await engine.continuity.resume(fx.requests.missingCursorResume),
    );
    expect(delivered.checkpoints).toHaveLength(2);

    const writesBefore = engine.db.busyMetrics?.().totalWrites ?? 0;
    const notDelivered = rejected(
      await engine.continuity.acknowledge({
        ...fx.requests.acknowledge,
        delivered: false,
      }),
    );
    expect(notDelivered.code).toBe("continuity.not_delivered");
    expect(notDelivered.retryable).toBe(true);
    expect(engine.continuity.snapshot().cursors).toHaveLength(0);
    expect(engine.db.busyMetrics?.().totalWrites ?? 0).toBe(writesBefore);

    // Delivery crash before acknowledgment: close/reopen, same revision redelivers.
    closeEngine(engine);
    engine = makeEngine(dbPath, clock);
    const redelivered = okResult(
      await engine.continuity.resume(fx.requests.missingCursorResume),
    );
    expect(redelivered.checkpoints.map((entry) => entry.checkpointId)).toEqual([
      "chk_p54_0001",
      "chk_p54_0002",
    ]);

    const acked = okResult(await engine.continuity.acknowledge(fx.requests.acknowledge));
    expect(acked.advanced).toBe(true);
    expect(acked.revision).toBe(1);
    expect(acked.cursor).toEqual({ revision: 1, verifiedAt: clock.now });

    const repeat = okResult(await engine.continuity.acknowledge(fx.requests.acknowledge));
    expect(repeat.advanced).toBe(false);
    expect(repeat.cursor).toEqual(acked.cursor);

    const unknown = rejected(
      await engine.continuity.acknowledge({ ...fx.requests.acknowledge, revision: 99 }),
    );
    expect(unknown.code).toBe("continuity.unknown_revision");

    // Crash after ack: reopen and replay returns original cursor with no regression.
    closeEngine(engine);
    engine = makeEngine(dbPath, clock);
    const replayAfterRestart = okResult(
      await engine.continuity.acknowledge(fx.requests.acknowledge),
    );
    expect(replayAfterRestart.advanced).toBe(false);
    expect(replayAfterRestart.cursor).toEqual(acked.cursor);

    // Revocation rejects resume/ack with zero leakage; regrant resumes safely.
    engine.revokeContinuity(SCOPE, BOB);
    const revokedResume = rejected(
      await engine.continuity.resume(fx.requests.missingCursorResume),
    );
    expect(revokedResume.code).toBe("continuity.wrong_recipient");
    expect(JSON.stringify(revokedResume)).not.toContain("ev_handbook_workshop_hours");
    expect(
      rejected(await engine.continuity.acknowledge({ ...fx.requests.acknowledge, revision: 2 })).code,
    ).toBe("continuity.wrong_recipient");
    expect(
      engine.continuity.snapshot().cursors.find((entry) => entry.recipient === BOB)?.cursor
        .revision,
    ).toBe(1);

    engine.grantContinuity(SCOPE, BOB);
    const ackTwo = okResult(
      await engine.continuity.acknowledge({ ...fx.requests.acknowledge, revision: 2 }),
    );
    expect(ackTwo.advanced).toBe(true);
    expect(ackTwo.revision).toBe(2);

    const drained = okResult(
      await engine.continuity.resume({
        ...fx.requests.missingCursorResume,
        cursor: { revision: 2, verifiedAt: clock.now },
      }),
    );
    expect(drained.checkpoints).toEqual([]);
    expect(drained.revalidation).toEqual({ required: false, bounded: false });
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("retained cursor history is bounded without breaking permanent append retry semantics", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    const engine = makeEngine(dbPath, clock, { maxRetainedCursorHistory: 2 });
    const session = "sess_retention";
    const checkpoints: ContinuityCheckpoint[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const checkpoint = index === 1
        ? signedVariant({
            checkpointId: "chk_retention_1",
            sessionId: session,
            turnId: "turn_retention_1",
            sequence: 1,
            priorSequence: 0,
          })
        : sequenceCheckpoint(index, session);
      checkpoints.push(checkpoint);
      okResult(
        await engine.continuity.append({ schema: CONTINUITY_SCHEMA, checkpoint }),
      );
      const ack = okResult(
        await engine.continuity.acknowledge({
          ...fx.requests.acknowledge,
          sessionId: session,
          revision: index,
        }),
      );
      expect(ack.advanced).toBe(true);
      expect(engine.continuity.cursorHistoryCount(SCOPE, session, BOB)).toBeLessThanOrEqual(2);
    }
    expect(engine.continuity.cursorHistoryCount(SCOPE, session, BOB)).toBe(2);

    // Prune history further; current cursor and permanent checkpoints/acks survive.
    const pruned = engine.continuity.pruneCursorHistory(SCOPE, session, BOB, 1);
    expect(pruned).toBe(1);
    expect(engine.continuity.cursorHistoryCount(SCOPE, session, BOB)).toBe(1);
    expect(
      engine.continuity.snapshot().cursors.find((entry) => entry.recipient === BOB)?.cursor
        .revision,
    ).toBe(5);

    // Original ack is still replayed and changed payload still conflicts.
    const retriedFirst = okResult(
      await engine.continuity.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: checkpoints[0]!,
      }),
    );
    expect(retriedFirst.duplicate).toBe(true);
    expect(retriedFirst.ack.revision).toBe(1);
    const conflict = rejected(
      await engine.continuity.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: signedVariant(
          { unresolvedSettings: ["changed.after_retention"] },
          checkpoints[0]!,
        ),
      }),
    );
    expect(conflict.code).toBe("continuity.payload_conflict");
    expect(engine.continuity.headRevision(SCOPE, session)).toBe(5);
    expect(checkpointRows(engine)).toBe(5);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

describe("a21 capture, feedback and additive migration", () => {
  test("capture is disabled by default and deleteCapture scrubs while preserving signature/audit", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    let engine = makeEngine(dbPath, clock);
    const captureRequest = {
      schema: CONTINUITY_SCHEMA,
      checkpoint: fx.checkpoints.capture,
    } as const;

    // Default captures: capabilities.capture false and capture append rejected.
    expect(engine.continuity.advertisedCapabilities().capture).toBe(false);
    const disabled = rejected(await engine.continuity.append(captureRequest));
    expect(disabled.code).toBe("continuity.invalid_capture");
    expect(disabled.details).toEqual({ field: "capture" });
    expect(checkpointRows(engine)).toBe(0);
    closeEngine(engine);

    engine = makeEngine(dbPath, clock, { captureEnabled: true });
    expect(engine.continuity.advertisedCapabilities().capture).toBe(true);
    const accepted = okResult(await engine.continuity.append(captureRequest));
    expect(accepted.ack.contentHash).toBe(fx.expected.captureContentHash);
    const captureSession = fx.checkpoints.capture.sessionId;
    const resumeRequest: ContinuityResumeRequest = {
      schema: CONTINUITY_SCHEMA,
      scopeId: SCOPE,
      sessionId: captureSession,
      principal: BOB,
      recipient: BOB,
      cursor: null,
      now: clock.now,
    };
    const visible = okResult(await engine.continuity.resume(resumeRequest));
    expect(visible.checkpoints[0]!.capture?.text).toContain("workshop");

    const wrongDeleter = rejected(
      await engine.continuity.deleteCapture({
        ...fx.requests.deleteCapture,
        principal: BOB,
      }),
    );
    expect(wrongDeleter.code).toBe("continuity.unauthorized");

    const deleted = okResult(await engine.continuity.deleteCapture(fx.requests.deleteCapture));
    expect(deleted.deleted).toBe(true);
    const afterDelete = okResult(
      await engine.continuity.resume({ ...resumeRequest, now: clock.now + 1 }),
    );
    expect(afterDelete.checkpoints[0]!.capture).toBeUndefined();
    expect(afterDelete.checkpoints[0]!.captureCommitment).toBe(
      fx.expected.captureCommitment,
    );
    expect(
      verifyContinuityCheckpointSignature(
        afterDelete.checkpoints[0]!,
        fx.publicKeys.alice!,
      ),
    ).toBe(true);
    const stored = engine.continuity.snapshot().checkpoints[0]!;
    expect(stored.checkpoint.capture).toBeUndefined();
    expect(stored.checkpoint.captureCommitment).toBe(fx.expected.captureCommitment);
    expect(stored.ack.contentHash).toBe(fx.expected.captureContentHash);
    expect(auditTypes(engine)).toContain("continuity.delete_capture");

    const again = okResult(await engine.continuity.deleteCapture(fx.requests.deleteCapture));
    expect(again.deleted).toBe(false);
    closeEngine(engine);

    // Reopen: created_at persisted, capture remains scrubbed, signature survives.
    engine = makeEngine(dbPath, clock, { captureEnabled: true });
    const afterReopen = okResult(await engine.continuity.resume(resumeRequest));
    expect(afterReopen.checkpoints[0]!.capture).toBeUndefined();
    expect(afterReopen.checkpoints[0]!.captureCommitment).toBe(
      fx.expected.captureCommitment,
    );
    expect(
      verifyContinuityCheckpointSignature(
        afterReopen.checkpoints[0]!,
        fx.publicKeys.alice!,
      ),
    ).toBe(true);

    // Expired capture is omitted on read without mutating stored state.
    const expiredEngine = makeEngine(tempDb(), clock, { captureEnabled: true });
    const captureBody = clone(fx.checkpoints.capture);
    const expiredVariant = signContinuityFixtureCheckpoint({
      ...(() => {
        const { signature: _signature, ...body } = captureBody;
        return body;
      })(),
      sessionId: "sess_capture_expiry",
      turnId: "turn_capture_expiry",
    });
    expect(continuityCaptureCommitment(expiredVariant.capture!)).toBe(
      expiredVariant.captureCommitment!,
    );
    okResult(
      await expiredEngine.continuity.append({
        schema: CONTINUITY_SCHEMA,
        checkpoint: expiredVariant,
      }),
    );
    const expiredNow = expiredVariant.capture!.expiresAt + 1;
    // Server clock is authoritative: advance the engine clock past expiry.
    clock.now = expiredNow;
    const expired = okResult(
      await expiredEngine.continuity.resume({
        schema: CONTINUITY_SCHEMA,
        scopeId: SCOPE,
        sessionId: "sess_capture_expiry",
        principal: BOB,
        recipient: BOB,
        cursor: null,
        now: expiredNow,
      }),
    );
    expect(expired.checkpoints[0]!.capture).toBeUndefined();
    expect(
      expiredEngine.continuity.snapshot().checkpoints[0]!.checkpoint.capture?.text,
    ).toContain("workshop");
  });

  test("feedback is idempotent, opens one review on outdated and never changes belief standing", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    let engine = makeEngine(dbPath, clock);

    const first = okResult(
      await engine.continuity.feedback(fx.requests.feedbackOutdated),
    );
    expect(first.duplicate).toBe(false);
    expect(first.reviewOpened).toBe(true);
    expect(first.reviewId).toMatch(/^review_[0-9a-f]{16}$/u);
    expect(first.standingChanged).toBe(false);

    const retry = okResult(
      await engine.continuity.feedback(fx.requests.feedbackOutdated),
    );
    expect(retry.duplicate).toBe(true);
    expect(retry.reviewId).toBe(first.reviewId);
    expect(engine.continuity.snapshot().feedbacks).toHaveLength(1);
    expect(engine.continuity.snapshot().reviews).toHaveLength(1);

    const changedTarget = clone(fx.requests.feedbackOutdated);
    changedTarget.event.target = {
      scopeId: SCOPE,
      evidenceId: "ev_handbook_workshop_hours",
      contentHash: fx.checkpoints.base.sourceRefs[0]!.contentHash,
    };
    const conflict = rejected(await engine.continuity.feedback(changedTarget));
    expect(conflict.code).toBe("continuity.payload_conflict");
    expect(conflict.details).toEqual({
      key: continuityFeedbackKey(fx.requests.feedbackOutdated.event),
    });

    const otherKind = clone(fx.requests.feedbackOutdated);
    otherKind.event.kind = "irrelevant";
    const recorded = okResult(await engine.continuity.feedback(otherKind));
    expect(recorded.duplicate).toBe(false);
    expect(recorded.reviewOpened).toBe(false);
    expect(recorded.standingChanged).toBe(false);

    expect(
      rejected(
        await engine.continuity.feedback({
          ...fx.requests.feedbackOutdated,
          principal: "mallory",
        }),
      ).code,
    ).toBe("continuity.unauthorized");
    const ungranted = clone(fx.requests.feedbackOutdated);
    ungranted.principal = "mallory";
    ungranted.event.issuer = "mallory";
    expect(rejected(await engine.continuity.feedback(ungranted)).code).toBe(
      "continuity.unauthorized",
    );

    closeEngine(engine);
    engine = makeEngine(dbPath, clock);
    const persisted = okResult(
      await engine.continuity.feedback(fx.requests.feedbackOutdated),
    );
    expect(persisted.duplicate).toBe(true);
    expect(persisted.reviewId).toBe(first.reviewId);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("additive migration creates continuity tables on a pre-W54 store without touching old data", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    let engine = makeEngine(dbPath, clock);
    const evidence = await engine.recordEvidence(
      {
        scopeId: SCOPE,
        content: "Legacy evidence survives additive continuity migration.",
        sourceUri: "doc://legacy",
        evidenceId: "ev:legacy",
        cryptoShred: false,
      },
      FIXTURE_KEYPAIRS.alice,
    );
    const oldAuditCount = engine.listAuditEntries().length;
    closeEngine(engine);

    // Simulate an older pre-W54 schema: core tables exist, continuity tables do not.
    const raw = openDatabase(dbPath);
    raw.exec(`
      DROP TABLE continuity_cursor_history;
      DROP TABLE continuity_cursors;
      DROP TABLE continuity_feedbacks;
      DROP TABLE continuity_reviews;
      DROP TABLE continuity_checkpoints;
      DROP TABLE continuity_streams;
      DROP TABLE continuity_grants;
      DROP TABLE continuity_schema_meta;
    `);
    expect(
      raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'continuity_%'")
        .all<{ name: string }>(),
    ).toEqual([]);
    raw.close();

    engine = makeEngine(dbPath, clock);
    const tables = engine.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'continuity_%' ORDER BY name",
      )
      .all<{ name: string }>()
      .map((row) => row.name);
    expect(tables).toContain("continuity_checkpoints");
    expect(tables).toContain("continuity_cursors");
    expect(tables).toContain("continuity_grants");
    expect(tables).toContain("continuity_feedbacks");
    expect(tables).toContain("continuity_reviews");
    expect(tables).toContain("continuity_cursor_history");
    expect(tables).toContain("continuity_streams");
    expect(tables).toContain("continuity_schema_meta");

    expect(engine.getEvidence(evidence.id)?.content).toBe(evidence.content);
    expect(engine.listAuditEntries().length).toBeGreaterThanOrEqual(oldAuditCount);
    expect(engine.listAuditEntries().some((entry) => entry.entryType === "evidence.record")).toBe(
      true,
    );

    const appended = okResult(await engine.continuity.append(fx.requests.append));
    expect(appended.ack).toEqual(fx.expected.baseAck);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});
