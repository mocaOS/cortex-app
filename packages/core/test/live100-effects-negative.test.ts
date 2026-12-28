/**
 * p100-27 negative consumer test — publication must leave zero effect when a
 * learning work order is cancelled, revised, or loses its producer grant after
 * preparation but before the guarded commit. The matched control uses the same
 * real promoted event and setup without an intervention.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, type WorkOrder } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p100-27-"));
  dirs.push(dir);
  const clock = { value: T0 };
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.value });
  engines.push(engine);
  const signer = generateKeypair("human:p100-27", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ name: "p100-27 publication", kind: "private" }, signer).id;
  const configured = engine.configureLearning(
    scopeId,
    { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
    signer,
  );
  expect(configured.changed).toBe(true);
  engine.grantContinuity(scopeId, signer.principalId);
  return { engine, signer, scopeId, clock };
}

async function promoteOne(
  engine: CortexEngine,
  signer: ReturnType<typeof generateKeypair>,
  scopeId: string,
  eventId: string,
) {
  const sessionId = `session:p100-27:${eventId}`;
  const content = `Route ordinary parcels for ${eventId} through Blue depot.`;
  const appended = engine.appendLearningEvents(
    {
      scopeId,
      sessionId,
      consent: true,
      events: [{ eventId, sequence: 1, role: "user", content, timestamp: T0, final: true }],
    },
    signer,
  );
  const receipt = appended.receipts[0];
  expect(receipt).toMatchObject({ eventId, status: "staged" });
  if (!receipt?.revision) throw new Error("staged learning receipt requires a revision");
  const promoted = await engine.promoteLearningEvent(
    { scopeId, sessionId, eventId, revision: receipt.revision, consent: true },
    signer,
  );
  expect(promoted.duplicate).toBe(false);
  return promoted;
}

function tableExists(engine: CortexEngine, name: string): boolean {
  return engine.writeGateway.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [name],
  ) != null;
}

function storedObservationCount(engine: CortexEngine, scopeId: string): number {
  if (!tableExists(engine, "p65_consolidated_observations")) return 0;
  const row = engine.writeGateway.get<{ result_json: string }>(
    "SELECT result_json FROM p65_consolidated_observations WHERE scope_id = ?",
    [scopeId],
  );
  if (!row) return 0;
  const parsed = JSON.parse(row.result_json) as { observations?: unknown };
  return Array.isArray(parsed.observations) ? parsed.observations.length : 0;
}

function lastSuccessfulDrainMs(engine: CortexEngine, scopeId: string): number | undefined {
  if (!tableExists(engine, "learning_drain_state")) return undefined;
  const row = engine.writeGateway.get<{ last_successful_drain_ms: number }>(
    "SELECT last_successful_drain_ms FROM learning_drain_state WHERE scope_id = ?",
    [scopeId],
  );
  return row ? Number(row.last_successful_drain_ms) : undefined;
}

/**
 * Intervene at the first WriteGateway transaction observed after the work
 * order became claimed. Preparation has happened before the guarded commit
 * transaction, so this is the "cancel or revise after preparation" boundary.
 */
function interceptFirstClaimedTransaction(
  engine: CortexEngine,
  workOrderId: string,
  intervene: (current: WorkOrder) => void,
): { fired: () => boolean } {
  const gateway = engine.writeGateway;
  const runTransaction = gateway.transaction.bind(gateway);
  const runTransactionAsync = gateway.transactionAsync.bind(gateway);
  let fired = false;
  const trigger = (): void => {
    if (fired) return;
    const current = engine.getWorkOrder(workOrderId);
    if (!current || current.status !== "claimed") return;
    fired = true;
    intervene(current);
  };
  gateway.transaction = (<T>(fn: () => T): T => {
    trigger();
    return runTransaction(fn);
  }) as unknown as typeof gateway.transaction;
  gateway.transactionAsync = (<T>(fn: () => Promise<T>): Promise<T> => {
    trigger();
    return runTransactionAsync(fn);
  }) as unknown as typeof gateway.transactionAsync;
  return { fired: () => fired };
}

function expectZeroPublishedEffect(
  engine: CortexEngine,
  scopeId: string,
  workOrderId: string,
  result: Awaited<ReturnType<CortexEngine["drainLearningIntents"]>>,
): void {
  expect(result.processed).toBe(0);
  expect(result.proposed).toBe(0);
  expect(result.completed).toEqual([]);
  expect(result.failed.length + result.skipped).toBeGreaterThan(0);
  expect(storedObservationCount(engine, scopeId)).toBe(0);
  expect(lastSuccessfulDrainMs(engine, scopeId)).toBeUndefined();
  expect(engine.listBeliefs(scopeId)).toHaveLength(0);
  const order = engine.getWorkOrder(workOrderId);
  expect(order?.status).not.toBe("done");
  expect(order?.result).toBeUndefined();
  const submitted = engine.listAuditEntries(scopeId).filter(
    (entry) => entry.entryType === "work_order.submit" && entry.targetId === workOrderId,
  );
  expect(submitted).toHaveLength(0);
}

describe("p100-27 learning publication negative effects", () => {
  test("matched control: uninterrupted drain publishes one proposal and records progress", async () => {
    const { engine, signer, scopeId } = setup();
    const promoted = await promoteOne(engine, signer, scopeId, "control");
    expect(engine.getWorkOrder(promoted.workOrderId)).toMatchObject({
      status: "open",
      kind: "learning.consolidate",
    });

    const result = await engine.drainLearningIntents(scopeId, 10, signer);

    expect(result.processed).toBe(1);
    expect(result.proposed).toBe(1);
    expect(result.completed).toEqual([promoted.workOrderId]);
    expect(result.failed).toEqual([]);
    expect(storedObservationCount(engine, scopeId)).toBe(1);
    expect(engine.getWorkOrder(promoted.workOrderId)?.status).toBe("done");
    expect(typeof lastSuccessfulDrainMs(engine, scopeId)).toBe("number");
  });

  test("negative: cancel after preparation publishes zero effect", async () => {
    const { engine, signer, scopeId } = setup();
    const promoted = await promoteOne(engine, signer, scopeId, "cancel");
    const hook = interceptFirstClaimedTransaction(engine, promoted.workOrderId, (current) => {
      expect(current.status).toBe("claimed");
      engine.cancelWorkOrder(promoted.workOrderId, signer, current.generation);
    });

    const result = await engine.drainLearningIntents(scopeId, 10, signer);

    expect(hook.fired()).toBe(true);
    expect(engine.getWorkOrder(promoted.workOrderId)?.status).toBe("cancelled");
    expectZeroPublishedEffect(engine, scopeId, promoted.workOrderId, result);
  });

  test("negative: revised operation after preparation publishes zero effect", async () => {
    const { engine, signer, scopeId, clock } = setup();
    const promoted = await promoteOne(engine, signer, scopeId, "revise");
    const hook = interceptFirstClaimedTransaction(engine, promoted.workOrderId, (current) => {
      const rawRevision = current.operation["revision"];
      const revision = typeof rawRevision === "number" ? rawRevision + 1 : 1;
      const operation = { ...current.operation, revision };
      engine.writeGateway.run(
        `UPDATE work_orders
         SET operation_json = ?, input_revision = ?, updated_at = ?
         WHERE id = ? AND status = 'claimed'`,
        [JSON.stringify(operation), String(revision), clock.value, promoted.workOrderId],
      );
    });

    const result = await engine.drainLearningIntents(scopeId, 10, signer);

    expect(hook.fired()).toBe(true);
    expectZeroPublishedEffect(engine, scopeId, promoted.workOrderId, result);
  });

  test("negative: producer grant revoked after preparation publishes zero effect", async () => {
    const { engine, signer, scopeId } = setup();
    const promoted = await promoteOne(engine, signer, scopeId, "revoke");
    const hook = interceptFirstClaimedTransaction(engine, promoted.workOrderId, () => {
      engine.revokeContinuity(scopeId, signer.principalId);
    });

    const result = await engine.drainLearningIntents(scopeId, 10, signer);

    expect(hook.fired()).toBe(true);
    expect(engine.hasContinuityGrant(scopeId, signer.principalId)).toBe(false);
    expectZeroPublishedEffect(engine, scopeId, promoted.workOrderId, result);
  });
});
