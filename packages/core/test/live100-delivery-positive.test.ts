import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try { engine.close(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("live100 delivery positive", () => {
  test("identical retry after lost reply and staging TTL yields one root and one work intent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live100-delivery-positive-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.db");
    const clock = { now: T0 };
    const human = generateKeypair("human:live100-delivery", "human");
    const open = (): CortexEngine => {
      const next = new CortexEngine({ dbPath, now: () => clock.now });
      engines.push(next);
      return next;
    };

    let engine = open();
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "live100 delivery positive", kind: "private" }, human);
    const configured = engine.configureLearning(
      scope.id,
      { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
      human,
    );
    expect(configured.changed).toBe(true);
    engine.grantContinuity(scope.id, human.principalId);

    const sessionId = "sess-live100-delivery";
    const content = "Route ordinary parcels through Blue depot.";
    const appended = engine.appendLearningEvents({
      scopeId: scope.id,
      sessionId,
      consent: true,
      events: [{
        eventId: "evt-live100-delivery",
        sequence: 1,
        role: "user",
        content,
        timestamp: T0,
        final: true,
      }],
    }, human);
    const receipt = appended.receipts[0];
    expect(appended.cursor).toBe(1);
    expect(receipt).toMatchObject({ eventId: "evt-live100-delivery", status: "staged" });
    const revision = receipt?.revision;
    if (!revision) throw new Error("staged receipt requires a revision");
    const input = {
      scopeId: scope.id,
      sessionId,
      eventId: "evt-live100-delivery",
      revision,
      consent: true,
    };

    const first = await engine.promoteLearningEvent(input, human);
    expect(first.duplicate).toBe(false);
    expect(first.evidenceId.length).toBeGreaterThan(0);
    expect(first.workOrderId.length).toBeGreaterThan(0);

    const committedRoots = engine.listEvidence(scope.id);
    const committedIntents = engine.listWorkOrders(scope.id, { kind: "learning.consolidate" });
    expect(committedRoots.map((root) => root.id)).toEqual([first.evidenceId]);
    expect(committedIntents.map((order) => order.id)).toEqual([first.workOrderId]);
    expect(committedRoots[0]).toMatchObject({
      scopeId: scope.id,
      content,
      status: "active",
      recordedBy: human.principalId,
    });
    expect(committedIntents[0]).toMatchObject({
      scopeId: scope.id,
      kind: "learning.consolidate",
      status: "open",
      operation: { target: first.evidenceId, revision: committedRoots[0]?.seq },
    });

    // A lost reply is retried by a fresh client after the staging TTL has elapsed.
    engine.close();
    clock.now = T0 + 60_001;
    engine = open();
    const auditBefore = JSON.stringify(engine.listAuditEntries(scope.id));
    const rootsBefore = engine.listEvidence(scope.id);
    const intentsBefore = engine.listWorkOrders(scope.id, { kind: "learning.consolidate" });
    expect(rootsBefore).toEqual(committedRoots);
    expect(intentsBefore).toEqual(committedIntents);

    const retry = await engine.promoteLearningEvent(input, human);
    expect(retry).toEqual({
      evidenceId: first.evidenceId,
      workOrderId: first.workOrderId,
      duplicate: true,
    });
    expect(retry.evidenceId).toBe(first.evidenceId);
    expect(retry.workOrderId).toBe(first.workOrderId);

    expect(engine.listEvidence(scope.id)).toEqual(rootsBefore);
    expect(engine.listWorkOrders(scope.id, { kind: "learning.consolidate" })).toEqual(intentsBefore);
    expect(JSON.stringify(engine.listAuditEntries(scope.id))).toBe(auditBefore);
    expect(engine.listEvidence(scope.id)).toHaveLength(1);
    expect(engine.listWorkOrders(scope.id, { kind: "learning.consolidate" })).toHaveLength(1);
    expect(engine.getEvidence(first.evidenceId)?.content).toBe(content);
    expect(engine.getWorkOrder(first.workOrderId)?.operation).toEqual({
      target: first.evidenceId,
      revision: rootsBefore[0]?.seq,
    });
  });
});
