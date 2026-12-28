import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";

const dirs: string[] = [];
const liveEngines = new Set<CortexEngine>();

afterEach(() => {
  for (const engine of liveEngines) engine.close();
  liveEngines.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live100-retry-positive-"));
  dirs.push(dir);
  return dir;
}

function track(engine: CortexEngine): CortexEngine {
  liveEngines.add(engine);
  return engine;
}

function closeEngine(engine: CortexEngine): void {
  liveEngines.delete(engine);
  engine.close();
}

describe("live100 retry positive: transient failure recovers on schedule", () => {
  test("transient failures wait exactly 1s and 4s, then recovery succeeds on the third attempt", () => {
    const dbPath = join(temp(), "schedule.db");
    let now = 1_800_000_000_000;
    const engine = track(new CortexEngine({ dbPath, now: () => now }));
    const creator = generateKeypair("human:p100-20-schedule-creator", "human");
    const worker = generateKeypair(
      "agent:p100-20-schedule-worker",
      "agent",
      "model:p100-20",
      creator.principalId,
    );
    engine.registerPrincipal(creator);
    engine.registerPrincipal(worker);
    const scope = engine.createScope({ name: "p100-20-schedule", kind: "private" }, creator);

    const order = engine.enqueueWorkIntent(scope.id, "compile.ingest", "doc:schedule", 7, creator);
    expect(order.inputRevision).toBe("7");
    expect(order.operation).toMatchObject({ target: "doc:schedule", revision: 7 });

    const firstClaim = engine.claimWorkOrder(order.id, worker, 5_000);
    expect(firstClaim).toMatchObject({ status: "claimed", generation: 1, attempt: 1 });
    const firstFailure = engine.failWorkOrder(
      order.id,
      worker,
      "transient",
      true,
      firstClaim.generation,
    );
    expect(firstFailure).toMatchObject({
      id: order.id,
      status: "open",
      failureCode: "transient",
      nextEligibleAt: now + 1_000,
    });

    now += 999;
    expect(engine.listEligibleWorkOrders(scope.id, 10).map((entry) => entry.id)).not.toContain(
      order.id,
    );
    now += 1;
    expect(engine.listEligibleWorkOrders(scope.id, 10).map((entry) => entry.id)).toContain(order.id);

    const secondClaim = engine.claimWorkOrder(order.id, worker, 5_000);
    expect(secondClaim).toMatchObject({ status: "claimed", generation: 2, attempt: 2 });
    const secondFailure = engine.failWorkOrder(
      order.id,
      worker,
      "transient",
      true,
      secondClaim.generation,
    );
    expect(secondFailure).toMatchObject({
      id: order.id,
      status: "open",
      failureCode: "transient",
      nextEligibleAt: now + 4_000,
    });

    now += 3_999;
    expect(engine.listEligibleWorkOrders(scope.id, 10).map((entry) => entry.id)).not.toContain(
      order.id,
    );
    now += 1;
    expect(engine.listEligibleWorkOrders(scope.id, 10).map((entry) => entry.id)).toContain(order.id);

    const thirdClaim = engine.claimWorkOrder(order.id, worker, 5_000);
    expect(thirdClaim).toMatchObject({ status: "claimed", generation: 3, attempt: 3 });
    const recovered = engine.submitWorkOrder(
      order.id,
      worker,
      { recovered: true },
      thirdClaim.generation,
    );
    expect(recovered).toMatchObject({
      id: order.id,
      status: "done",
      result: { recovered: true },
      generation: 3,
      attempt: 3,
    });
    expect(recovered.failureCode).toBeUndefined();
    expect(engine.listEligibleWorkOrders(scope.id, 10).map((entry) => entry.id)).not.toContain(
      order.id,
    );
    expect(engine.getWorkOrder(order.id)).toEqual(recovered);
  });

  test("creator retry of a terminal failure makes one linked idempotent successor and leaves the parent untouched", () => {
    const dbPath = join(temp(), "terminal.db");
    let now = 1_800_000_100_000;
    const engine = track(new CortexEngine({ dbPath, now: () => now }));
    const creator = generateKeypair("human:p100-20-terminal-creator", "human");
    const worker = generateKeypair(
      "agent:p100-20-terminal-worker",
      "agent",
      "model:p100-20",
      creator.principalId,
    );
    engine.registerPrincipal(creator);
    engine.registerPrincipal(worker);
    const scope = engine.createScope({ name: "p100-20-terminal", kind: "private" }, creator);

    const parent = engine.enqueueWorkIntent(scope.id, "compile.ingest", "doc:terminal", 5, creator);
    expect(parent.inputRevision).toBe("5");
    expect(parent.operation).toMatchObject({ target: "doc:terminal", revision: 5 });

    const exhaust = () => {
      const claimed = engine.claimWorkOrder(parent.id, worker, 5_000);
      return engine.failWorkOrder(parent.id, worker, "transient", true, claimed.generation);
    };
    exhaust();
    now += 1_000;
    exhaust();
    now += 4_000;
    const terminal = exhaust();
    expect(terminal).toMatchObject({
      id: parent.id,
      status: "failed",
      failureCode: "transient",
      generation: 3,
      attempt: 3,
    });

    const parentBefore = engine.getWorkOrder(parent.id);
    expect(parentBefore).toBeDefined();

    const successor = engine.retryWorkOrder(parent.id, creator);
    expect(successor.id).not.toBe(parent.id);
    expect(successor).toMatchObject({
      scopeId: scope.id,
      kind: parent.kind,
      status: "open",
      createdBy: creator.principalId,
      inputRevision: parent.inputRevision,
    });
    expect(successor.operation.retryOf).toBe(parent.id);
    expect(successor.operation.target).toBe("doc:terminal");
    expect(successor.operation.revision).toBe(5);
    expect(engine.getWorkOrder(successor.id)).toEqual(successor);
    expect(engine.getWorkOrder(parent.id)).toEqual(parentBefore);

    const replay = engine.retryWorkOrder(parent.id, creator);
    expect(replay.id).toBe(successor.id);
    expect(replay.createdBy).toBe(creator.principalId);
    expect(replay.operation.retryOf).toBe(parent.id);
    expect(
      engine
        .listWorkOrders(scope.id)
        .filter((entry) => entry.operation.retryOf === parent.id)
        .map((entry) => entry.id),
    ).toEqual([successor.id]);
    expect(engine.listWorkOrders(scope.id)).toHaveLength(2);
    expect(engine.getWorkOrder(parent.id)).toEqual(parentBefore);

    const successorClaim = engine.claimWorkOrder(successor.id, worker, 5_000);
    expect(successorClaim).toMatchObject({
      id: successor.id,
      status: "claimed",
      generation: 1,
      attempt: 1,
    });
    expect(successorClaim.createdBy).toBe(creator.principalId);
    const successorDone = engine.submitWorkOrder(
      successor.id,
      worker,
      { recovered: true },
      successorClaim.generation,
    );
    expect(successorDone).toMatchObject({
      id: successor.id,
      status: "done",
      result: { recovered: true },
    });

    const replayAfterCompletion = engine.retryWorkOrder(parent.id, creator);
    expect(replayAfterCompletion.id).toBe(successor.id);
    expect(
      engine
        .listWorkOrders(scope.id)
        .filter((entry) => entry.operation.retryOf === parent.id)
        .map((entry) => entry.id),
    ).toEqual([successor.id]);
    expect(engine.listWorkOrders(scope.id)).toHaveLength(2);
    expect(engine.getWorkOrder(parent.id)).toEqual(parentBefore);
  });

  test("retry linkage persists across close and reopen with the same signer", () => {
    const dbPath = join(temp(), "reopen.db");
    let now = 1_800_000_200_000;
    const creator = generateKeypair("human:p100-20-reopen-creator", "human");
    const worker = generateKeypair(
      "agent:p100-20-reopen-worker",
      "agent",
      "model:p100-20",
      creator.principalId,
    );

    const first = track(new CortexEngine({ dbPath, now: () => now }));
    first.registerPrincipal(creator);
    first.registerPrincipal(worker);
    const scope = first.createScope({ name: "p100-20-reopen", kind: "private" }, creator);
    const parent = first.enqueueWorkIntent(scope.id, "compile.ingest", "doc:reopen", 3, creator);

    const exhaust = (engine: CortexEngine) => {
      const claimed = engine.claimWorkOrder(parent.id, worker, 5_000);
      return engine.failWorkOrder(parent.id, worker, "transient", true, claimed.generation);
    };
    exhaust(first);
    now += 1_000;
    exhaust(first);
    now += 4_000;
    const failed = exhaust(first);
    expect(failed).toMatchObject({ id: parent.id, status: "failed", attempt: 3, generation: 3 });
    const parentBefore = first.getWorkOrder(parent.id);
    expect(parentBefore).toBeDefined();
    closeEngine(first);

    const second = track(new CortexEngine({ dbPath, now: () => now }));
    const successor = second.retryWorkOrder(parent.id, creator);
    expect(successor).toMatchObject({
      scopeId: scope.id,
      kind: parent.kind,
      status: "open",
      createdBy: creator.principalId,
      inputRevision: parent.inputRevision,
    });
    expect(successor.operation.retryOf).toBe(parent.id);
    expect(successor.operation.target).toBe("doc:reopen");
    expect(second.getWorkOrder(parent.id)).toEqual(parentBefore);
    expect(second.retryWorkOrder(parent.id, creator).id).toBe(successor.id);
    closeEngine(second);

    const third = track(new CortexEngine({ dbPath, now: () => now }));
    const replay = third.retryWorkOrder(parent.id, creator);
    expect(replay.id).toBe(successor.id);
    expect(replay.createdBy).toBe(creator.principalId);
    expect(replay.operation.retryOf).toBe(parent.id);
    expect(
      third
        .listWorkOrders(scope.id)
        .filter((entry) => entry.operation.retryOf === parent.id)
        .map((entry) => entry.id),
    ).toEqual([successor.id]);
    expect(third.getWorkOrder(parent.id)).toEqual(parentBefore);
  });
});
