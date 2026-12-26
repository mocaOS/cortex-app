/**
 * Wave 54 §6.1 — real daemon HTTP `/v1/continuity/*` + TypeScript HTTP SDK
 * integration: auth principal binding, scoped keys, read-only resume, bounded
 * revalidation, crash/reopen durability, capture scrub and legacy degradation.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CONTINUITY_SCHEMA,
  CortexEngine,
  verifyContinuityCheckpointSignature,
  type ContinuityCheckpoint,
  type CortexEngineOptions,
} from "../../core/src/index.ts";
import {
  CONTINUITY_FIXTURES_V1 as fx,
  FIXTURE_KEYPAIRS,
  signContinuityFixtureCheckpoint,
} from "../../core/test/continuity-contract-fixtures.ts";
import { createCortexHttpServer, type CortexHttpServer } from "../src/server.ts";
import {
  CortexHttpClient,
  type HttpFetch,
} from "../../sdk/src/index.ts";

const SCOPE = fx.scopeId;
const ALICE = "alice";
const BOB = "bob";
const CAROL = "carol";

const tempDirs: string[] = [];
const engines: CortexEngine[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-a21-http-"));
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

interface Keys {
  aliceKey: string;
  bobKey: string;
  malloryKey: string;
}

function seedEngine(
  dbPath: string,
  clock: ClockRef,
  continuity: CortexEngineOptions["continuity"] = {},
): { engine: CortexEngine; keys: Keys } {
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
  const store = new ApiKeyStore(engine.db);
  const alice = store.create({
    name: "alice-continuity",
    role: "write",
    scopes: [SCOPE],
    principalId: ALICE,
  });
  const bob = store.create({
    name: "bob-continuity",
    role: "write",
    scopes: [SCOPE],
    principalId: BOB,
  });
  const mallory = store.create({
    name: "mallory-other-scope",
    role: "write",
    scopes: ["scope-other"],
    principalId: "mallory",
  });
  return {
    engine,
    keys: { aliceKey: alice.key, bobKey: bob.key, malloryKey: mallory.key },
  };
}

function serverFetch(server: CortexHttpServer): HttpFetch {
  return (async (input: string, init?: RequestInit) =>
    server.handle(new Request(input, init))) as HttpFetch;
}

function makeClient(fetchImpl: HttpFetch, apiKey: string): CortexHttpClient {
  return new CortexHttpClient({
    baseUrl: "http://daemon.test",
    apiKey,
    fetch: fetchImpl,
    maxRetries: 0,
    timeoutMs: 2_000,
  });
}

async function rawJson(
  server: CortexHttpServer,
  method: string,
  path: string,
  apiKey: string,
  body?: unknown,
): Promise<{ status: number; payload: Record<string, any> }> {
  const headers: Record<string, string> = { "x-api-key": apiKey };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await server.handle(
    new Request(`http://daemon.test${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return {
    status: response.status,
    payload: (await response.json()) as Record<string, any>,
  };
}

function writes(engine: CortexEngine): number {
  return engine.db.busyMetrics?.().totalWrites ?? 0;
}

function auditCount(engine: CortexEngine): number {
  return engine.listAuditEntries().length;
}

function dataVersion(engine: CortexEngine): number {
  return (
    engine.db.prepare("PRAGMA data_version").get<{ data_version: number }>()?.data_version ?? 0
  );
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function signedVariant(
  changes: Partial<Omit<ContinuityCheckpoint, "signature">>,
  base: ContinuityCheckpoint = fx.checkpoints.base,
): ContinuityCheckpoint {
  const { signature: _signature, ...body } = clone(base);
  return signContinuityFixtureCheckpoint({ ...body, ...changes });
}

describe("a21 daemon HTTP /v1/continuity/* with TS HTTP SDK", () => {
  test("full lifecycle: capabilities, auth binding, append retry/conflict, read-only resume, ack, feedback, reopen", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    let { engine, keys } = seedEngine(dbPath, clock);
    let server = createCortexHttpServer(engine, FIXTURE_KEYPAIRS.alice);
    let fetchImpl = serverFetch(server);
    let alice = makeClient(fetchImpl, keys.aliceKey);
    let bob = makeClient(fetchImpl, keys.bobKey);

    // Health advertises capabilities.continuity and aliases work.
    const health = await alice.health();
    expect(health.capabilities?.continuity).toEqual({
      schema: CONTINUITY_SCHEMA,
      events: ["checkpoint.append", "handoff.resume", "ack.advance", "feedback.record"],
      capture: false,
      maxRevalidationCheckpoints: 32,
    });
    expect(alice.continuityTransport()).toBe(alice);

    // Capabilities GET is zero-write and does not update the API key usage counter.
    const keyStore = new ApiKeyStore(engine.db);
    const aliceRecordBefore = keyStore.list().find((key) => key.principalId === ALICE)!;
    const writesBeforeCaps = writes(engine);
    const caps = await alice.capabilities();
    expect(caps.status).toBe("ok");
    if (caps.status === "ok") {
      expect(caps.capabilities.capture).toBe(false);
      expect(caps.capabilities.schema).toBe(CONTINUITY_SCHEMA);
    }
    expect(await alice.continuityCapabilities()).toEqual(caps);
    expect(writes(engine)).toBe(writesBeforeCaps);
    expect(keyStore.get(aliceRecordBefore.id)?.requestCount).toBe(
      aliceRecordBefore.requestCount,
    );

    // Append + identical retry + changed payload/recipient conflicts.
    const appended = await alice.append(fx.requests.append);
    expect(appended.status).toBe("ok");
    if (appended.status === "ok") {
      expect(appended.result.duplicate).toBe(false);
      expect(appended.result.ack).toEqual(fx.expected.baseAck);
    }
    const retried = await alice.continuityAppend(fx.requests.appendRetry);
    expect(retried.status).toBe("ok");
    if (retried.status === "ok") {
      expect(retried.result.duplicate).toBe(true);
      expect(retried.result.ack).toEqual(fx.expected.baseAck);
    }
    const changed = await alice.append(fx.requests.changedAppendRetry);
    expect(changed.status).toBe("rejected");
    if (changed.status === "rejected") {
      expect(changed.code).toBe("continuity.payload_conflict");
    }
    const changedRecipient = signedVariant({ recipient: CAROL });
    const recipientConflict = await alice.append({
      schema: CONTINUITY_SCHEMA,
      checkpoint: changedRecipient,
    });
    expect(recipientConflict.status).toBe("rejected");
    if (recipientConflict.status === "rejected") {
      expect(recipientConflict.code).toBe("continuity.payload_conflict");
    }

    // Follow-up revision 2.
    const followUp = await alice.append({
      schema: CONTINUITY_SCHEMA,
      checkpoint: fx.checkpoints.followUp,
    });
    expect(followUp.status).toBe("ok");
    if (followUp.status === "ok") expect(followUp.result.ack.revision).toBe(2);

    // Unknown top-level field is a 400.
    const unknownTop = await rawJson(
      server,
      "POST",
      "/v1/continuity/append",
      keys.aliceKey,
      { ...clone(fx.requests.append), rawToolOutput: "raw tool output" },
    );
    expect(unknownTop.status).toBe(400);
    expect(unknownTop.payload.code).toBe("continuity.invalid_request");

    // Request schema mismatch is typed unsupported (200), never ok, no writes.
    const beforeSchemaWrites = writes(engine);
    const futureRequest = {
      ...clone(fx.requests.append),
      schema: "cortex/continuity@0",
    } as unknown as typeof fx.requests.append;
    const schemaMismatch = await alice.append(futureRequest);
    expect(schemaMismatch).toEqual({
      status: "unsupported",
      reason: "schema_mismatch",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: "cortex/continuity@0",
    });
    expect(writes(engine)).toBe(beforeSchemaWrites);

    // Authenticated principal binding: bob's key cannot append alice's checkpoint.
    const wrongSender = await bob.append({
      schema: CONTINUITY_SCHEMA,
      checkpoint: signedVariant({
        checkpointId: "chk_wrong_sender",
        sessionId: "sess_wrong_sender",
        turnId: "turn_wrong_sender",
        sequence: 1,
        priorSequence: 0,
      }),
    });
    expect(wrongSender.status).toBe("rejected");
    if (wrongSender.status === "rejected") {
      expect(wrongSender.code).toBe("continuity.unauthorized");
    }
    const rawWrongSender = await rawJson(
      server,
      "POST",
      "/v1/continuity/append",
      keys.bobKey,
      {
        schema: CONTINUITY_SCHEMA,
        checkpoint: signedVariant({
          checkpointId: "chk_wrong_sender_2",
          sessionId: "sess_wrong_sender_2",
          turnId: "turn_wrong_sender_2",
          sequence: 1,
          priorSequence: 0,
        }),
      },
    );
    expect(rawWrongSender.status).toBe(403);
    expect(rawWrongSender.payload.code).toBe("continuity.unauthorized");

    // Scoped API-key scope mismatch is 403.
    const scopeMismatch = await rawJson(
      server,
      "POST",
      "/v1/continuity/append",
      keys.malloryKey,
      fx.requests.append,
    );
    expect(scopeMismatch.status).toBe(403);
    expect(scopeMismatch.payload.code).toBe("scope_forbidden");

    // Resume is strictly read-only over HTTP (no usage write, no audit, no SQL writes).
    const bobRecordBefore = keyStore
      .list()
      .find((key) => key.principalId === BOB)!;
    const writesBeforeResume = writes(engine);
    const auditBeforeResume = auditCount(engine);
    const dataVersionBefore = dataVersion(engine);
    const resumedRaw = await rawJson(
      server,
      "POST",
      "/v1/continuity/resume",
      keys.bobKey,
      fx.requests.missingCursorResume,
    );
    expect(resumedRaw.status).toBe(200);
    expect(resumedRaw.payload.status).toBe("ok");
    expect(resumedRaw.payload.result.checkpoints).toHaveLength(2);
    expect(writes(engine)).toBe(writesBeforeResume);
    expect(auditCount(engine)).toBe(auditBeforeResume);
    expect(dataVersion(engine)).toBe(dataVersionBefore);
    expect(keyStore.get(bobRecordBefore.id)?.requestCount).toBe(
      bobRecordBefore.requestCount,
    );
    expect(bob.continuityTransport()).toBe(bob);

    // Wrong recipient and revoked grant reject with zero checkpoint leakage.
    const wrongRecipient = await bob.resume(fx.requests.wrongRecipientResume);
    expect(wrongRecipient.status).toBe("rejected");
    if (wrongRecipient.status === "rejected") {
      expect(wrongRecipient.code).toBe("continuity.wrong_recipient");
    }
    expect(JSON.stringify(wrongRecipient)).not.toContain("ev_handbook_workshop_hours");
    expect(JSON.stringify(wrongRecipient)).not.toContain("workshop.project_b_allocation");
    const rawWrongRecipient = await rawJson(
      server,
      "POST",
      "/v1/continuity/resume",
      keys.bobKey,
      fx.requests.wrongRecipientResume,
    );
    expect(rawWrongRecipient.status).toBe(403);
    expect(rawWrongRecipient.payload.code).toBe("continuity.wrong_recipient");
    expect(JSON.stringify(rawWrongRecipient.payload)).not.toContain(
      "ev_handbook_workshop_hours",
    );

    engine.revokeContinuity(SCOPE, BOB);
    const revoked = await bob.resume(fx.requests.missingCursorResume);
    expect(revoked.status).toBe("rejected");
    if (revoked.status === "rejected") {
      expect(revoked.code).toBe("continuity.wrong_recipient");
    }
    expect(JSON.stringify(revoked)).not.toContain("ev_handbook_workshop_hours");
    engine.grantContinuity(SCOPE, BOB);

    // Explicit delivery acknowledgment: delivered:false rejects without advance.
    const notDelivered = await bob.acknowledge({
      ...fx.requests.acknowledge,
      delivered: false,
    });
    expect(notDelivered.status).toBe("rejected");
    if (notDelivered.status === "rejected") {
      expect(notDelivered.code).toBe("continuity.not_delivered");
    }
    expect(engine.continuity.snapshot().cursors).toHaveLength(0);
    const rawNotDelivered = await rawJson(
      server,
      "POST",
      "/v1/continuity/acknowledge",
      keys.bobKey,
      { ...fx.requests.acknowledge, delivered: false },
    );
    expect(rawNotDelivered.status).toBe(409);
    const acked = await bob.acknowledge(fx.requests.acknowledge);
    expect(acked.status).toBe("ok");
    if (acked.status === "ok") {
      expect(acked.result.advanced).toBe(true);
      expect(acked.result.cursor).toEqual({ revision: 1, verifiedAt: clock.now });
    }
    const repeatAck = await bob.acknowledge(fx.requests.acknowledge);
    expect(repeatAck.status).toBe("ok");
    if (repeatAck.status === "ok") expect(repeatAck.result.advanced).toBe(false);
    const freshResume = await bob.resume({
      ...fx.requests.missingCursorResume,
      cursor: { revision: 1, verifiedAt: clock.now },
    });
    expect(freshResume.status).toBe("ok");
    if (freshResume.status === "ok") {
      expect(freshResume.result.revalidation).toEqual({ required: false, bounded: false });
      expect(freshResume.result.checkpoints.map((entry) => entry.checkpointId)).toEqual([
        "chk_p54_0002",
      ]);
    }
    const ackTwo = await bob.acknowledge({ ...fx.requests.acknowledge, revision: 2 });
    expect(ackTwo.status).toBe("ok");

    // Feedback is idempotent, outdated opens one review, standing never changes.
    const feedback = await bob.feedback(fx.requests.feedbackOutdated);
    expect(feedback.status).toBe("ok");
    if (feedback.status === "ok") {
      expect(feedback.result.duplicate).toBe(false);
      expect(feedback.result.reviewOpened).toBe(true);
      expect(feedback.result.standingChanged).toBe(false);
    }
    const feedbackRetry = await bob.feedback(fx.requests.feedbackOutdated);
    expect(feedbackRetry.status).toBe("ok");
    if (feedbackRetry.status === "ok") {
      expect(feedbackRetry.result.duplicate).toBe(true);
    }
    const changedFeedback = clone(fx.requests.feedbackOutdated);
    changedFeedback.event.target = {
      scopeId: SCOPE,
      evidenceId: "ev_handbook_workshop_hours",
      contentHash: fx.checkpoints.base.sourceRefs[0]!.contentHash,
    };
    const feedbackConflict = await bob.feedback(changedFeedback);
    expect(feedbackConflict.status).toBe("rejected");
    if (feedbackConflict.status === "rejected") {
      expect(feedbackConflict.code).toBe("continuity.payload_conflict");
    }
    const wrongFeedbackPrincipal = await bob.feedback({
      ...fx.requests.feedbackOutdated,
      principal: "mallory",
    });
    expect(wrongFeedbackPrincipal.status).toBe("rejected");
    if (wrongFeedbackPrincipal.status === "rejected") {
      expect(wrongFeedbackPrincipal.code).toBe("continuity.unauthorized");
    }

    // Reopen SQLite + restart daemon: state, ack and revoke/regrant persist.
    engine.close();
    const reopened = seedEngine(dbPath, clock);
    engine = reopened.engine;
    // Fresh scoped keys are persisted on the reopened store too.
    keys = reopened.keys;
    server = createCortexHttpServer(engine, FIXTURE_KEYPAIRS.alice);
    fetchImpl = serverFetch(server);
    alice = makeClient(fetchImpl, keys.aliceKey);
    bob = makeClient(fetchImpl, keys.bobKey);

    const replayAfterRestart = await alice.append(fx.requests.append);
    expect(replayAfterRestart.status).toBe("ok");
    if (replayAfterRestart.status === "ok") {
      expect(replayAfterRestart.result.duplicate).toBe(true);
      expect(replayAfterRestart.result.ack).toEqual(fx.expected.baseAck);
    }
    const persisted = await bob.resume({
      ...fx.requests.missingCursorResume,
      cursor: { revision: 2, verifiedAt: clock.now },
    });
    expect(persisted.status).toBe("ok");
    if (persisted.status === "ok") {
      expect(persisted.result.acknowledgedRevision).toBe(2);
      expect(persisted.result.checkpoints).toEqual([]);
      expect(persisted.result.revalidation).toEqual({ required: false, bounded: false });
    }
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("capture is off by default and delete-capture scrubs over HTTP retaining signature", async () => {
    const dbPath = tempDb();
    const clock: ClockRef = { now: fx.clock.now };
    const { engine, keys } = seedEngine(dbPath, clock, { captureEnabled: true });
    const server = createCortexHttpServer(engine, FIXTURE_KEYPAIRS.alice);
    const fetchImpl = serverFetch(server);
    const alice = makeClient(fetchImpl, keys.aliceKey);
    const bob = makeClient(fetchImpl, keys.bobKey);

    const caps = await alice.capabilities();
    expect(caps.status).toBe("ok");
    if (caps.status === "ok") expect(caps.capabilities.capture).toBe(true);

    const captureRequest = {
      schema: CONTINUITY_SCHEMA,
      checkpoint: fx.checkpoints.capture,
    } as const;
    const appended = await alice.append(captureRequest);
    expect(appended.status).toBe("ok");
    const captureSession = fx.checkpoints.capture.sessionId;
    const resumeRequest = {
      schema: CONTINUITY_SCHEMA,
      scopeId: SCOPE,
      sessionId: captureSession,
      principal: BOB,
      recipient: BOB,
      cursor: null,
      now: clock.now,
    } as const;
    const visible = await bob.resume(resumeRequest);
    expect(visible.status).toBe("ok");
    if (visible.status === "ok") {
      expect(visible.result.checkpoints[0]!.capture?.text).toContain("workshop");
    }

    const wrongDeleter = await bob.deleteCapture({
      ...fx.requests.deleteCapture,
      principal: BOB,
    });
    expect(wrongDeleter.status).toBe("rejected");
    if (wrongDeleter.status === "rejected") {
      expect(wrongDeleter.code).toBe("continuity.unauthorized");
    }
    const deleted = await alice.deleteCapture(fx.requests.deleteCapture);
    expect(deleted.status).toBe("ok");
    if (deleted.status === "ok") expect(deleted.result.deleted).toBe(true);
    const afterDelete = await bob.resume({ ...resumeRequest, now: clock.now + 1 });
    expect(afterDelete.status).toBe("ok");
    if (afterDelete.status === "ok") {
      const checkpoint = afterDelete.result.checkpoints[0]!;
      expect(checkpoint.capture).toBeUndefined();
      expect(checkpoint.captureCommitment).toBe(fx.expected.captureCommitment);
      expect(verifyContinuityCheckpointSignature(checkpoint, fx.publicKeys.alice!)).toBe(true);
    }
    const again = await alice.deleteCapture(fx.requests.deleteCapture);
    expect(again.status).toBe("ok");
    if (again.status === "ok") expect(again.result.deleted).toBe(false);
    const stored = engine.continuity.snapshot().checkpoints[0]!;
    expect(stored.checkpoint.capture).toBeUndefined();
    expect(stored.ack.contentHash).toBe(fx.expected.captureContentHash);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("HTTP SDK degrades to typed unsupported against a legacy daemon", async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    let mode: "legacy" | "missing" | "mismatch" = "legacy";
    const fetchImpl: HttpFetch = (async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const method = String(init?.method ?? "GET").toUpperCase();
      const bodyRaw = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ method, path: url.pathname, body: bodyRaw });
      if (method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          version: "2.3.1",
          capabilities: {
            tier: "basic",
            tierLabel: "Basic",
            reranker: { active: false, mode: "off", model: null },
            embeddings: { active: false, mode: "hash", model: null, concurrency: 4 },
            llmIngestion: { active: false, model: null, concurrency: 2, autoEnrich: false },
          },
        });
      }
      if (url.pathname === "/v1/continuity/capabilities" && method === "GET") {
        if (mode === "missing") return Response.json(fx.responses.missingCapability);
        if (mode === "mismatch") return Response.json(fx.responses.schemaMismatch);
        return Response.json(
          { success: false, code: "not_found", error: "legacy daemon: no route" },
          { status: 404 },
        );
      }
      return Response.json(
        { success: false, code: "not_found", error: "legacy daemon: no route" },
        { status: 404 },
      );
    }) as HttpFetch;
    const client = new CortexHttpClient({
      baseUrl: "http://legacy-daemon.test",
      apiKey: "legacy_key",
      fetch: fetchImpl,
      maxRetries: 0,
      timeoutMs: 1_000,
    });

    const health = await client.health();
    expect(health.capabilities?.continuity).toBeUndefined();

    expect(await client.capabilities()).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(await client.append(fx.requests.append)).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(await client.resume(fx.requests.missingCursorResume)).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(await client.acknowledge(fx.requests.acknowledge)).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(await client.feedback(fx.requests.feedbackOutdated)).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(await client.deleteCapture(fx.requests.deleteCapture)).toEqual({
      status: "unsupported",
      reason: "older_daemon",
      supportedSchema: CONTINUITY_SCHEMA,
    });
    expect(requests.some((request) => request.path === "/v1/continuity/append" && request.method === "POST")).toBe(true);

    mode = "missing";
    const missing = await client.capabilities();
    expect(missing).toEqual({
      status: "unsupported",
      reason: "missing_capability",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: CONTINUITY_SCHEMA,
    });
    mode = "mismatch";
    const mismatch = await client.capabilities();
    expect(mismatch).toEqual({
      status: "unsupported",
      reason: "schema_mismatch",
      supportedSchema: CONTINUITY_SCHEMA,
      receivedSchema: "cortex/continuity@0",
    });
  });
});
