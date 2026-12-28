import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, type PrincipalKeypair } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const CONTENT = "Route ordinary parcels through Blue depot.";
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openEngine(dbPath: string, clock: { value: number }): CortexEngine {
  const engine = new CortexEngine({ dbPath, now: () => clock.value });
  engines.push(engine);
  return engine;
}

function persistedObservations(
  engine: CortexEngine,
  scopeId: string,
): Array<Record<string, unknown>> {
  const row = engine.db
    .prepare("SELECT result_json FROM p65_consolidated_observations WHERE scope_id = ?")
    .get<{ result_json: string }>(scopeId);
  if (!row || typeof row.result_json !== "string") return [];
  const parsed = JSON.parse(row.result_json) as { observations?: unknown };
  return Array.isArray(parsed.observations)
    ? parsed.observations.filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

async function promoteOne(engine: CortexEngine, signer: PrincipalKeypair, scopeId: string) {
  const { receipts } = engine.appendLearningEvents(
    {
      scopeId,
      sessionId: "session:p100-19",
      consent: true,
      events: [
        {
          eventId: "event-p100-19",
          sequence: 1,
          role: "user",
          content: CONTENT,
          timestamp: T0,
          final: true,
        },
      ],
    },
    signer,
  );
  const receipt = receipts[0];
  if (!receipt?.revision) throw new Error("staged event receipt requires revision");
  return engine.promoteLearningEvent(
    {
      scopeId,
      sessionId: "session:p100-19",
      eventId: "event-p100-19",
      revision: receipt.revision,
      consent: true,
    },
    signer,
  );
}

describe("p100-19 publication replay positive", () => {
  test("completed publication replay returns the original receipt without a second effect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live100-effects-positive-"));
    dirs.push(dir);
    const dbPath = join(dir, "core.sqlite");
    const clock = { value: T0 };
    let engine = openEngine(dbPath, clock);

    const signer = generateKeypair("human:p100-19", "human");
    engine.registerPrincipal(signer);
    const scopeId = engine.createScope({ name: "p100-19 replay", kind: "private" }, signer).id;
    const configured = engine.configureLearning(
      scopeId,
      { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
      signer,
    );
    expect(configured.changed).toBe(true);
    engine.grantContinuity(scopeId, signer.principalId);

    const promoted = await promoteOne(engine, signer, scopeId);
    expect(promoted.duplicate).toBe(false);
    expect(engine.getWorkOrder(promoted.workOrderId)).toMatchObject({
      scopeId,
      kind: "learning.consolidate",
      status: "open",
      operation: {
        target: promoted.evidenceId,
        revision: engine.getEvidence(promoted.evidenceId)?.seq,
      },
    });

    const drain = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(drain.failed).toEqual([]);
    expect(drain.processed).toBe(1);
    expect(drain.completed).toEqual([promoted.workOrderId]);
    expect(drain.proposed).toBe(1);

    const completed = engine.getWorkOrder(promoted.workOrderId);
    expect(completed?.status).toBe("done");
    expect(completed?.result).toBeDefined();
    const originalReceipt = { ...(completed?.result ?? {}) };
    expect(originalReceipt).toMatchObject({
      kind: "learning.consolidate",
      evidenceId: promoted.evidenceId,
      observations: 1,
      rejectedCandidates: 0,
      standing: "proposed",
    });

    const observationsBefore = persistedObservations(engine, scopeId);
    expect(observationsBefore).toHaveLength(1);
    expect(observationsBefore[0]?.["standing"]).toBe("proposed");
    expect(observationsBefore[0]?.["value"]).toBe(CONTENT);
    const sources = observationsBefore[0]?.["sources"];
    expect(Array.isArray(sources)).toBe(true);
    expect(sources as Array<Record<string, unknown>>).toContainEqual(
      expect.objectContaining({
        evidenceId: promoted.evidenceId,
        principalId: signer.principalId,
      }),
    );
    const auditBefore = engine.listAuditEntries(scopeId);
    expect(auditBefore.filter((entry) => entry.entryType === "work_order.submit")).toHaveLength(1);

    // Simulate a lost reply: reopen the store and replay the exact completed
    // output through the public work-order publication boundary.
    engine.close();
    engines.splice(engines.indexOf(engine), 1);
    engine = openEngine(dbPath, clock);

    const persisted = engine.getWorkOrder(promoted.workOrderId);
    if (!persisted) throw new Error("persisted work order was not found after reopen");
    expect(persisted.status).toBe("done");
    expect(persisted.result).toEqual(originalReceipt);
    const replayed = engine.submitWorkOrder(
      promoted.workOrderId,
      signer,
      originalReceipt,
      persisted.generation,
    );
    expect(replayed.id).toBe(promoted.workOrderId);
    expect(replayed.status).toBe("done");
    expect(replayed.result).toEqual(originalReceipt);
    expect(replayed.generation).toBe(persisted.generation);
    expect(replayed.updatedAt).toBe(persisted.updatedAt);

    const auditAfter = engine.listAuditEntries(scopeId);
    expect(auditAfter).toHaveLength(auditBefore.length);
    expect(auditAfter.filter((entry) => entry.entryType === "work_order.submit")).toHaveLength(1);
    expect(persistedObservations(engine, scopeId)).toEqual(observationsBefore);
    expect(engine.listWorkOrders(scopeId, { kind: "learning.consolidate" })).toHaveLength(1);

    // An idle drain retry after commit cannot mint a second effect or replace
    // the stored receipt.
    const secondDrain = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(secondDrain.failed).toEqual([]);
    expect(engine.getWorkOrder(promoted.workOrderId)?.result).toEqual(originalReceipt);
    expect(persistedObservations(engine, scopeId)).toEqual(observationsBefore);
  });
});
