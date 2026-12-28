import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const TTL_MS = 60_000;
const EXPIRED_AT = T0 + TTL_MS + 1;
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live100-delivery-"));
  dirs.push(dir);
  const clock = { now: T0 };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.now });
  engines.push(engine);
  const signer = generateKeypair("human:live100-delivery", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ name: "live100 delivery", kind: "private" }, signer).id;
  engine.grantContinuity(scopeId, signer.principalId);
  const configured = engine.configureLearning(
    scopeId,
    { purposes: ["stage", "promote"], ttlMs: TTL_MS, privacy: "reject" },
    signer,
  );
  expect(configured.changed).toBe(true);
  const stage = (eventId: string, sessionId = "session:live100-delivery", sequence = 1) => {
    const { receipts } = engine.appendLearningEvents({
      scopeId,
      sessionId,
      consent: true,
      events: [
        {
          eventId,
          sequence,
          role: "user",
          content: `Route ordinary parcels through Blue depot for ${eventId}.`,
          timestamp: T0,
          final: true,
        },
      ],
    }, signer);
    const receipt = receipts[0];
    expect(receipt).toMatchObject({ eventId, status: "staged" });
    if (!receipt?.revision) throw new Error("staged receipt requires revision");
    return { scopeId, sessionId, eventId, revision: receipt.revision, consent: true };
  };
  return { engine, signer, scopeId, clock, stage };
}

async function denied(promise: Promise<unknown>, code?: string): Promise<CortexError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CortexError);
  const error = caught as CortexError;
  if (code !== undefined) expect(error.code).toBe(code);
  return error;
}

describe("live 100 delivery negative", () => {
  test("staged-only turn is not a task; expired staging rejects without manufacturing a root or intent", async () => {
    const { engine, signer, scopeId, clock, stage } = setup();
    const input = stage("evt-staged-only");
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(0);

    const liveDrain = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(liveDrain).toMatchObject({ processed: 0, proposed: 0, completed: [] });
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(0);

    clock.now = EXPIRED_AT;
    await denied(engine.promoteLearningEvent(input, signer), "learning.expired");
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(0);

    await denied(engine.promoteLearningEvent(input, signer), "learning.expired");
    const expiredDrain = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(expiredDrain).toMatchObject({ processed: 0, proposed: 0, completed: [] });
    expect(engine.listEvidence(scopeId)).toHaveLength(0);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(0);
  });

  test("matched control: committed promotion replays original refs without writes after staging TTL", async () => {
    const { engine, signer, scopeId, clock, stage } = setup();
    const input = stage("evt-committed");
    const first = await engine.promoteLearningEvent(input, signer);
    expect(first.duplicate).toBe(false);
    expect(first.evidenceId.length).toBeGreaterThan(0);
    expect(first.workOrderId.length).toBeGreaterThan(0);
    const evidenceBefore = engine.getEvidence(first.evidenceId);
    const orderBefore = engine.getWorkOrder(first.workOrderId);
    expect(evidenceBefore?.scopeId).toBe(scopeId);
    expect(orderBefore).toMatchObject({ scopeId, kind: "learning.consolidate", status: "open" });

    clock.now = EXPIRED_AT;
    const replay = await engine.promoteLearningEvent(input, signer);
    expect(replay).toEqual({
      evidenceId: first.evidenceId,
      workOrderId: first.workOrderId,
      duplicate: true,
    });
    expect(engine.listEvidence(scopeId).map((row) => row.id)).toEqual([first.evidenceId]);
    expect(engine.listWorkOrders(scopeId).map((row) => row.id)).toEqual([first.workOrderId]);
    expect(engine.getEvidence(first.evidenceId)).toEqual(evidenceBefore);
    expect(engine.getWorkOrder(first.workOrderId)).toEqual(orderBefore);
  });

  test("expired committed replay still refuses withdrawn consent, revoked grant or removed promote purpose", async () => {
    {
      const { engine, signer, scopeId, clock, stage } = setup();
      const input = stage("evt-consent");
      const first = await engine.promoteLearningEvent(input, signer);
      clock.now = EXPIRED_AT;
      await denied(engine.promoteLearningEvent({ ...input, consent: false }, signer), "learning.consent_required");
      expect(engine.listEvidence(scopeId).map((row) => row.id)).toEqual([first.evidenceId]);
      expect(engine.listWorkOrders(scopeId).map((row) => row.id)).toEqual([first.workOrderId]);
    }
    {
      const { engine, signer, scopeId, clock, stage } = setup();
      const input = stage("evt-grant");
      const first = await engine.promoteLearningEvent(input, signer);
      clock.now = EXPIRED_AT;
      engine.revokeContinuity(scopeId, signer.principalId);
      await denied(engine.promoteLearningEvent(input, signer), "learning.grant_missing");
      expect(engine.listEvidence(scopeId).map((row) => row.id)).toEqual([first.evidenceId]);
      expect(engine.listWorkOrders(scopeId).map((row) => row.id)).toEqual([first.workOrderId]);
    }
    {
      const { engine, signer, scopeId, clock, stage } = setup();
      const input = stage("evt-profile");
      const first = await engine.promoteLearningEvent(input, signer);
      engine.configureLearning(scopeId, { purposes: ["stage"], ttlMs: TTL_MS, privacy: "reject" }, signer);
      clock.now = EXPIRED_AT;
      await denied(engine.promoteLearningEvent(input, signer), "learning.purpose_denied");
      expect(engine.listEvidence(scopeId).map((row) => row.id)).toEqual([first.evidenceId]);
      expect(engine.listWorkOrders(scopeId).map((row) => row.id)).toEqual([first.workOrderId]);
    }
  });

  test("expired committed replay refuses forgotten evidence and mismatched revision without reactivation", async () => {
    {
      const { engine, signer, scopeId, clock, stage } = setup();
      const input = stage("evt-forgotten");
      const first = await engine.promoteLearningEvent(input, signer);
      engine.forget({ scopeId, evidenceId: first.evidenceId, reason: "user deletion" }, signer);
      clock.now = EXPIRED_AT;
      await denied(engine.promoteLearningEvent(input, signer));
      expect(engine.listEvidence(scopeId)).toHaveLength(0);
      expect(engine.listWorkOrders(scopeId).map((row) => row.id)).toEqual([first.workOrderId]);
    }
    {
      const { engine, signer, scopeId, clock, stage } = setup();
      const target = stage("evt-revision-target", "session:live100-target", 1);
      const competitor = stage("evt-revision-competitor", "session:live100-competitor", 1);
      const first = await engine.promoteLearningEvent(target, signer);
      const mutated = engine.appendLearningEvents({
        scopeId,
        sessionId: competitor.sessionId,
        consent: true,
        events: [
          {
            eventId: competitor.eventId,
            sequence: 1,
            role: "user",
            content: "Ordinary parcels route to Green depot.",
            timestamp: T0,
            final: true,
          },
        ],
      }, signer);
      expect(mutated.receipts[0]?.status).toBe("revision_required");
      clock.now = EXPIRED_AT;
      await denied(
        engine.promoteLearningEvent({ ...target, revision: competitor.revision }, signer),
        "learning.revision_conflict",
      );
      expect(engine.listEvidence(scopeId).map((row) => row.id)).toEqual([first.evidenceId]);
      expect(engine.listWorkOrders(scopeId).map((row) => row.id)).toEqual([first.workOrderId]);
    }
  });
});
