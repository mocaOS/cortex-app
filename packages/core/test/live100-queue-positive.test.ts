import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import {
  listEligibleWorkOrders,
  listLearningWorkOrders,
} from "../src/p90-work-queue.ts";

const supportedLearningKinds = ["learning.consolidate", "learning.refresh_question"] as const;
const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // Already closed by the test before reopening the store.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live100-positive-"));
  dirs.push(dir);
  return dir;
}

function openStore(dbPath: string, clock: { value: number }): CortexEngine {
  const engine = new CortexEngine({ dbPath, now: () => clock.value });
  engines.push(engine);
  return engine;
}

function principals(): {
  human: ReturnType<typeof generateKeypair>;
  workerA: ReturnType<typeof generateKeypair>;
  workerB: ReturnType<typeof generateKeypair>;
} {
  const human = generateKeypair("human:live100-positive", "human");
  const workerA = generateKeypair("agent:live100-a", "agent", "m-live100-a", human.principalId);
  const workerB = generateKeypair("agent:live100-b", "agent", "m-live100-b", human.principalId);
  return { human, workerA, workerB };
}

function registerAll(engine: CortexEngine, keys: ReturnType<typeof principals>): void {
  for (const principal of [keys.human, keys.workerA, keys.workerB]) engine.registerPrincipal(principal);
}

test("reopens at exact lease expiry and reclaims a supported learning order with the next generation", () => {
  const dbPath = join(tempDir(), "queue.sqlite");
  const clock = { value: 1_800_000_000_000 };
  const keys = principals();
  let engine = openStore(dbPath, clock);
  registerAll(engine, keys);

  const scopeId = engine.createScope({ name: "live100-positive", kind: "private" }, keys.human).id;

  clock.value += 10;
  const consolidate = engine.enqueueWorkIntent(
    scopeId,
    "learning.consolidate",
    "learning:thread-a",
    1,
    keys.human,
  );
  clock.value += 10;
  const refresh = engine.enqueueWorkIntent(
    scopeId,
    "learning.refresh_question",
    "learning:question-b",
    1,
    keys.human,
  );
  clock.value += 10;
  const unsupported = engine.enqueueWorkIntent(
    scopeId,
    "learning.archive",
    "learning:thread-c",
    1,
    keys.human,
  );
  clock.value += 10;
  const ordinary = engine.enqueueWorkIntent(scopeId, "compile.ingest", "doc:ordinary", 1, keys.human);

  // Backwards-compatible default remains the ordinary queue, excluding learning.*.
  expect(listEligibleWorkOrders(engine, scopeId, 50).map((order) => order.id)).toEqual([ordinary.id]);
  expect(engine.listEligibleWorkOrders(scopeId, 50).map((order) => order.id)).toEqual([ordinary.id]);

  // Explicit kinds filter to the listed learning kinds only, regardless of creation order.
  expect(
    listEligibleWorkOrders(engine, scopeId, 1, ["learning.refresh_question"]).map((order) => order.id),
  ).toEqual([refresh.id]);
  expect(
    listEligibleWorkOrders(engine, scopeId, 50, [...supportedLearningKinds]).map((order) => order.id),
  ).toEqual([consolidate.id, refresh.id]);

  // The learning selector exposes only supported learning kinds in oldest-first order.
  const learning = listLearningWorkOrders(engine, scopeId, 50);
  expect(learning.map((order) => order.id)).toEqual([consolidate.id, refresh.id]);
  expect(learning.map((order) => order.kind)).toEqual([...supportedLearningKinds]);
  expect(learning.map((order) => order.id)).not.toContain(unsupported.id);
  expect(learning.map((order) => order.id)).not.toContain(ordinary.id);

  // Claim once, then close the store before the lease expires.
  clock.value += 100;
  const firstClaim = engine.claimWorkOrder(consolidate.id, keys.workerA, 1_000);
  expect([firstClaim.status, firstClaim.generation, firstClaim.attempt]).toEqual(["claimed", 1, 1]);
  expect(firstClaim.leaseOwner).toBe(keys.workerA.principalId);
  const leaseExpiresAt = firstClaim.leaseExpiresAt!;
  expect(leaseExpiresAt).toBe(clock.value + 1_000);
  engine.close();

  // One millisecond before expiry the claimed learning order is still hidden.
  clock.value = leaseExpiresAt - 1;
  engine = openStore(dbPath, clock);
  expect(listLearningWorkOrders(engine, scopeId, 50).map((order) => order.id)).toEqual([refresh.id]);
  expect(
    listEligibleWorkOrders(engine, scopeId, 50, [...supportedLearningKinds]).map((order) => order.id),
  ).toEqual([refresh.id]);
  engine.close();

  // Reopen at the exact expiry boundary: the expired claim is eligible again and
  // keeps its recorded generation/attempt until a claimant advances them.
  clock.value = leaseExpiresAt;
  engine = openStore(dbPath, clock);
  const due = listLearningWorkOrders(engine, scopeId, 50);
  expect(due.map((order) => order.id)).toEqual([consolidate.id, refresh.id]);
  expect(
    listEligibleWorkOrders(engine, scopeId, 50, [...supportedLearningKinds]).map((order) => order.id),
  ).toEqual([consolidate.id, refresh.id]);
  const expired = due[0];
  if (!expired) throw new Error("expected an expired learning work order");
  expect([expired.status, expired.generation, expired.attempt, expired.leaseOwner]).toEqual([
    "claimed",
    1,
    1,
    keys.workerA.principalId,
  ]);

  // Reclaim at expiry advances generation and attempt atomically to a new owner.
  const reclaimed = engine.claimWorkOrder(consolidate.id, keys.workerB, 2_000);
  expect([
    reclaimed.id,
    reclaimed.status,
    reclaimed.generation,
    reclaimed.attempt,
    reclaimed.leaseOwner,
    reclaimed.leaseExpiresAt,
  ]).toEqual([
    consolidate.id,
    "claimed",
    2,
    2,
    keys.workerB.principalId,
    clock.value + 2_000,
  ]);
  expect(engine.getWorkOrder(consolidate.id)).toMatchObject({
    status: "claimed",
    generation: 2,
    attempt: 2,
    leaseOwner: keys.workerB.principalId,
  });

  // The live reclaimed lease is no longer eligible, while the untouched
  // supported sibling and the ordinary queue remain unchanged.
  expect(listLearningWorkOrders(engine, scopeId, 50).map((order) => order.id)).toEqual([refresh.id]);
  expect(listEligibleWorkOrders(engine, scopeId, 50).map((order) => order.id)).toEqual([ordinary.id]);
});

test("bounded learning pages keep exact-kind filtering before LIMIT and surface due retries and expired exhausted claims", () => {
  const dbPath = join(tempDir(), "queue.sqlite");
  const clock = { value: 1_900_000_000_000 };
  const keys = principals();
  const engine = openStore(dbPath, clock);
  registerAll(engine, keys);
  const scopeId = engine.createScope({ name: "live100-positive-bounds", kind: "private" }, keys.human).id;

  // Older ordinary and unsupported learning orders must not consume the page
  // before the supported learning kinds are selected.
  clock.value += 1;
  const ordinary = engine.enqueueWorkIntent(scopeId, "compile.ingest", "doc:0", 1, keys.human);
  clock.value += 1;
  const unsupported = engine.enqueueWorkIntent(scopeId, "learning.archive", "learning:unsupported", 1, keys.human);
  clock.value += 1;
  const firstSupported = engine.enqueueWorkIntent(
    scopeId,
    "learning.refresh_question",
    "learning:bounds:0",
    1,
    keys.human,
  );
  expect(listEligibleWorkOrders(engine, scopeId, 1, ["learning.refresh_question"]).map((o) => o.id)).toEqual([
    firstSupported.id,
  ]);
  expect(listLearningWorkOrders(engine, scopeId, 1).map((o) => o.id)).toEqual([firstSupported.id]);
  expect(listEligibleWorkOrders(engine, scopeId, 50).map((o) => o.id)).toEqual([ordinary.id]);
  expect(listLearningWorkOrders(engine, scopeId, 50).map((o) => o.id)).not.toContain(unsupported.id);

  // Due retry: hidden before its scheduled time, listed and claimable at it.
  const retry = engine.enqueueWorkIntent(
    scopeId,
    "learning.consolidate",
    "learning:bounds:retry",
    1,
    keys.human,
  );
  clock.value += 10;
  const retryClaim = engine.claimWorkOrder(retry.id, keys.workerA, 1_000);
  expect([retryClaim.generation, retryClaim.attempt]).toEqual([1, 1]);
  const failed = engine.failWorkOrder(retry.id, keys.workerA, "transient", true, retryClaim.generation);
  expect(failed.nextEligibleAt).toBe(clock.value + 1_000);
  clock.value += 999;
  expect(listLearningWorkOrders(engine, scopeId, 50).map((o) => o.id)).not.toContain(retry.id);
  clock.value += 1;
  const dueRetry = listLearningWorkOrders(engine, scopeId, 50).find((o) => o.id === retry.id);
  expect(dueRetry).toMatchObject({ status: "open", generation: 1, attempt: 1 });
  const secondClaim = engine.claimWorkOrder(retry.id, keys.workerB, 1_000);
  expect([secondClaim.generation, secondClaim.attempt]).toEqual([2, 2]);
  expect(engine.failWorkOrder(retry.id, keys.workerB, "permanent", false, secondClaim.generation).status).toBe(
    "failed",
  );

  // Exhausted claim: expire the third attempt and verify it is still listed at
  // the deadline, then terminalizes when claim is attempted.
  const exhausted = engine.enqueueWorkIntent(
    scopeId,
    "learning.consolidate",
    "learning:bounds:exhausted",
    1,
    keys.human,
  );
  const ex1 = engine.claimWorkOrder(exhausted.id, keys.workerA, 1_000);
  engine.failWorkOrder(exhausted.id, keys.workerA, "transient", true, ex1.generation);
  clock.value += 1_000;
  const ex2 = engine.claimWorkOrder(exhausted.id, keys.workerA, 1_000);
  engine.failWorkOrder(exhausted.id, keys.workerA, "transient", true, ex2.generation);
  clock.value += 4_000;
  const ex3 = engine.claimWorkOrder(exhausted.id, keys.workerA, 1_000);
  expect([ex3.generation, ex3.attempt]).toEqual([3, 3]);
  clock.value = ex3.leaseExpiresAt! - 1;
  expect(listLearningWorkOrders(engine, scopeId, 50).map((o) => o.id)).not.toContain(exhausted.id);
  clock.value = ex3.leaseExpiresAt!;
  expect(listLearningWorkOrders(engine, scopeId, 50).map((o) => o.id)).toContain(exhausted.id);
  expect(() => engine.claimWorkOrder(exhausted.id, keys.workerB, 1_000)).toThrow("work_order.already_claimed");
  expect(engine.getWorkOrder(exhausted.id)?.status).toBe("failed");
  expect(listLearningWorkOrders(engine, scopeId, 50).map((o) => o.id)).not.toContain(exhausted.id);

  // Stable oldest-first order, capped at 100 for the learning selector.
  const flooded: { id: string; createdAt: number }[] = [
    { id: firstSupported.id, createdAt: firstSupported.createdAt },
  ];
  for (let i = 1; i <= 104; i += 1) {
    if (i % 2 === 1) clock.value += 1;
    const kind = i % 2 === 0 ? "learning.consolidate" : "learning.refresh_question";
    const order = engine.enqueueWorkIntent(scopeId, kind, `learning:bounds:flood:${i}`, 1, keys.human);
    flooded.push({ id: order.id, createdAt: order.createdAt });
  }
  const ordered = [...flooded]
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((order) => order.id);
  expect(ordered.length).toBe(105);
  expect(listLearningWorkOrders(engine, scopeId, 5).map((o) => o.id)).toEqual(ordered.slice(0, 5));
  const capped = listLearningWorkOrders(engine, scopeId, 5_000);
  expect(capped.length).toBe(100);
  expect(capped.map((o) => o.id)).toEqual(ordered.slice(0, 100));
  expect(listLearningWorkOrders(engine, scopeId, 100).map((o) => o.id)).toEqual(ordered.slice(0, 100));
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    expect(() => listLearningWorkOrders(engine, scopeId, bad)).toThrow();
  }
});
