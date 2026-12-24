/**
 * Wave 54 §6.1 — embedded TS SDK `ContinuityTransport` over real SQLite.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTINUITY_SCHEMA,
  createLocalCortex,
  type ContinuityOutcome,
  type LocalCortexClient,
} from "../src/index.ts";
import {
  CONTINUITY_FIXTURES_V1 as fx,
  FIXTURE_KEYPAIRS,
} from "../../core/test/continuity-contract-fixtures.ts";

const SCOPE = fx.scopeId;
const tempDirs: string[] = [];
const clients: LocalCortexClient[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-a21-sdk-"));
  tempDirs.push(dir);
  return join(dir, "cortex.db");
}

afterEach(() => {
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function localClient(
  dbPath: string,
  identity: typeof FIXTURE_KEYPAIRS.alice,
): LocalCortexClient {
  const client = createLocalCortex({
    dbPath,
    identity,
    identityPath: false,
    now: () => fx.clock.now,
  });
  clients.push(client);
  return client;
}

function okResult<T>(outcome: ContinuityOutcome<T>): T {
  if (outcome.status !== "ok") {
    throw new Error(`expected ok outcome, got ${JSON.stringify(outcome)}`);
  }
  return outcome.result;
}

describe("a21 LocalCortexClient ContinuityTransport", () => {
  test("embedded append/resume/ack/feedback use the governed SQLite store and principal binding", async () => {
    const dbPath = tempDb();
    const alice = localClient(dbPath, FIXTURE_KEYPAIRS.alice);
    alice.registerPrincipal(FIXTURE_KEYPAIRS.bob);
    alice.grantContinuity(SCOPE, "alice");
    alice.grantContinuity(SCOPE, "bob");

    const transport = alice.continuityTransport();
    expect(transport).toBe(alice);

    const health = await alice.health();
    expect(health.capabilities?.continuity).toEqual({
      schema: CONTINUITY_SCHEMA,
      events: ["checkpoint.append", "handoff.resume", "ack.advance", "feedback.record"],
      capture: false,
      maxRevalidationCheckpoints: 32,
    });

    const caps = await alice.capabilities();
    expect(caps.status).toBe("ok");
    if (caps.status === "ok") {
      expect(caps.capabilities.capture).toBe(false);
    }
    expect(await alice.continuityCapabilities()).toEqual(caps);

    const appended = okResult(await transport.append(fx.requests.append));
    expect(appended.duplicate).toBe(false);
    expect(appended.ack).toEqual(fx.expected.baseAck);
    const retry = okResult(await alice.continuityAppend(fx.requests.appendRetry));
    expect(retry.duplicate).toBe(true);
    expect(retry.ack).toEqual(fx.expected.baseAck);
    const conflict = await alice.append(fx.requests.changedAppendRetry);
    expect(conflict.status).toBe("rejected");
    if (conflict.status === "rejected") {
      expect(conflict.code).toBe("continuity.payload_conflict");
    }

    // Local identity binding: alice cannot resume as bob.
    const aliceAsBob = await alice.resume(fx.requests.missingCursorResume);
    expect(aliceAsBob.status).toBe("rejected");
    if (aliceAsBob.status === "rejected") {
      expect(aliceAsBob.code).toBe("continuity.wrong_recipient");
    }

    const bob = localClient(dbPath, FIXTURE_KEYPAIRS.bob);
    const resumed = okResult(await bob.continuityResume(fx.requests.missingCursorResume));
    expect(resumed.checkpoints).toHaveLength(1);
    expect(resumed.checkpoints[0]!.sourceRefs[0]!.evidenceId).toBe(
      "ev_handbook_workshop_hours",
    );

    const notDelivered = await bob.acknowledge({
      ...fx.requests.acknowledge,
      delivered: false,
    });
    expect(notDelivered.status).toBe("rejected");
    if (notDelivered.status === "rejected") {
      expect(notDelivered.code).toBe("continuity.not_delivered");
    }
    const acked = okResult(await bob.continuityAcknowledge(fx.requests.acknowledge));
    expect(acked.advanced).toBe(true);
    expect(acked.cursor).toEqual({ revision: 1, verifiedAt: fx.clock.now });

    const followUp = await alice.append({
      schema: CONTINUITY_SCHEMA,
      checkpoint: fx.checkpoints.followUp,
    });
    expect(followUp.status).toBe("ok");
    const fresh = okResult(
      await bob.resume({
        ...fx.requests.missingCursorResume,
        cursor: acked.cursor,
      }),
    );
    expect(fresh.revalidation).toEqual({ required: false, bounded: false });
    expect(fresh.checkpoints.map((entry) => entry.checkpointId)).toEqual(["chk_p54_0002"]);

    const feedback = okResult(
      await bob.continuityFeedback(fx.requests.feedbackOutdated),
    );
    expect(feedback.duplicate).toBe(false);
    expect(feedback.reviewOpened).toBe(true);
    expect(feedback.standingChanged).toBe(false);
    const feedbackRetry = okResult(
      await bob.feedback(fx.requests.feedbackOutdated),
    );
    expect(feedbackRetry.duplicate).toBe(true);
    expect(feedbackRetry.reviewId).toBe(feedback.reviewId);
    await bob.close();

    // Reopen the same SQLite file with a fresh client: ack and retry persist.
    const reopened = localClient(dbPath, FIXTURE_KEYPAIRS.alice);
    const replay = okResult(await reopened.append(fx.requests.append));
    expect(replay.duplicate).toBe(true);
    expect(replay.ack).toEqual(fx.expected.baseAck);
    expect(reopened.engine.verifyAuditChain().ok).toBe(true);
  });
});
