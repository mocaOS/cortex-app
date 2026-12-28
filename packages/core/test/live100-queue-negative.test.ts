/**
 * p100 eligibility negative consumer controls.
 *
 * Directly imports the p90-work-queue selectors and exercises a real SQLite
 * CortexEngine. The known-bad counterexamples are older orders with a live
 * lease or a future retry deadline placed ahead of a due matched control at
 * limit=1, so a selector that ignores lease/retry state or applies LIMIT
 * before eligibility returns the wrong row. Each absent order is paired with
 * its exact-boundary control (lease expiry / retry due) and persisted state
 * checks proving the list call left the order untouched.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import {
  listEligibleWorkOrders,
  listLearningWorkOrders,
} from "../src/p90-work-queue.ts";

const T0 = 1_900_000_000_000;
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p100-26-"));
  const clock = { now: T0 };
  const engine = new CortexEngine({
    dbPath: join(dir, "queue.sqlite"),
    now: () => clock.now,
  });
  cleanups.push(() => {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const human = generateKeypair("human:p100-26", "human");
  const worker = generateKeypair(
    "agent:p100-26-worker",
    "agent",
    "machine-p100-26",
    human.principalId,
  );
  engine.registerPrincipal(human);
  engine.registerPrincipal(worker);
  const scopeId = engine.createScope(
    { id: "scope:p100-26", name: "p100-26", kind: "private" },
    human,
  ).id;
  return { engine, clock, human, worker, scopeId };
}

function ids(orders: ReadonlyArray<{ id: string }>): string[] {
  return orders.map((order) => order.id);
}

function byContractOrder(
  orders: ReadonlyArray<{ id: string; createdAt: number }>,
): string[] {
  return [...orders]
    .sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((order) => order.id);
}

describe("p100 eligibility negative controls", () => {
  test("live lease is skipped before LIMIT; exact lease expiry is the matched control", () => {
    const { engine, clock, human, worker, scopeId } = fixture();

    clock.now = T0;
    const live = engine.enqueueWorkIntent(
      scopeId,
      "compile.ingest",
      "lease:live",
      1,
      human,
    );
    const claimed = engine.claimWorkOrder(live.id, worker, 1_000);
    const expiresAt = claimed.leaseExpiresAt!;
    expect(expiresAt).toBe(T0 + 1_000);

    clock.now = T0 + 1;
    const control = engine.enqueueWorkIntent(
      scopeId,
      "compile.ingest",
      "lease:control",
      1,
      human,
    );

    clock.now = expiresAt - 1;
    // Known-bad counterexample: the older claimed order still has a live
    // lease. Treating claimed as eligible (or filtering after LIMIT) returns
    // it here instead of the newer matched control.
    expect(ids(listEligibleWorkOrders(engine, scopeId, 1))).toEqual([
      control.id,
    ]);
    expect(ids(listEligibleWorkOrders(engine, scopeId, 10))).toEqual([
      control.id,
    ]);
    expect(
      ids(listEligibleWorkOrders(engine, scopeId, 1, ["compile.ingest"])),
    ).toEqual([control.id]);
    expect(ids(listLearningWorkOrders(engine, scopeId, 10))).toEqual([]);
    expect(
      ids(
        listEligibleWorkOrders(engine, scopeId, 10, [
          "learning.consolidate",
        ]),
      ),
    ).toEqual([]);

    const afterAbsence = engine.getWorkOrder(live.id);
    expect(afterAbsence?.status).toBe("claimed");
    expect(afterAbsence?.leaseOwner).toBe(worker.principalId);
    expect(afterAbsence?.leaseExpiresAt).toBe(expiresAt);
    expect(afterAbsence?.generation).toBe(1);
    expect(afterAbsence?.attempt).toBe(1);

    // Matched control: at the exact deadline the expired claim is eligible.
    clock.now = expiresAt;
    const expectedAtDeadline = byContractOrder([live, control]);
    expect(ids(listEligibleWorkOrders(engine, scopeId, 10))).toEqual(
      expectedAtDeadline,
    );
    expect(ids(listEligibleWorkOrders(engine, scopeId, 1))).toEqual([
      expectedAtDeadline[0]!,
    ]);
    expect(
      ids(listEligibleWorkOrders(engine, scopeId, 10, ["compile.ingest"])),
    ).toEqual(expectedAtDeadline);
    expect(ids(listLearningWorkOrders(engine, scopeId, 10))).toEqual([]);

    const returned = listEligibleWorkOrders(engine, scopeId, 10).find(
      (order) => order.id === live.id,
    );
    expect(returned?.status).toBe("claimed");
    expect(returned?.leaseOwner).toBe(worker.principalId);
    expect(returned?.leaseExpiresAt).toBe(expiresAt);
    expect(returned?.generation).toBe(1);
    expect(returned?.attempt).toBe(1);

    const reclaimed = engine.claimWorkOrder(live.id, worker, 1_000);
    expect([reclaimed.generation, reclaimed.attempt]).toEqual([2, 2]);
  });

  test("future retry is skipped before LIMIT; exact retry deadline is the matched control", () => {
    const { engine, clock, human, worker, scopeId } = fixture();

    clock.now = T0;
    const future = engine.enqueueWorkIntent(
      scopeId,
      "compile.ingest",
      "retry:future",
      1,
      human,
    );
    const claim = engine.claimWorkOrder(future.id, worker, 1_000);
    const failed = engine.failWorkOrder(
      future.id,
      worker,
      "transient",
      true,
      claim.generation,
    );
    expect(failed.status).toBe("open");
    const dueAt = failed.nextEligibleAt!;
    expect(dueAt).toBe(T0 + 1_000);
    expect([failed.generation, failed.attempt]).toEqual([1, 1]);

    clock.now = T0 + 1;
    const control = engine.enqueueWorkIntent(
      scopeId,
      "compile.ingest",
      "retry:control",
      1,
      human,
    );

    clock.now = dueAt - 1;
    // Known-bad counterexample: the older order is open again after a
    // retryable failure, but its retry deadline is still in the future.
    // Ignoring next_eligible_at (or filtering after LIMIT) exposes it here.
    expect(ids(listEligibleWorkOrders(engine, scopeId, 1))).toEqual([
      control.id,
    ]);
    expect(ids(listEligibleWorkOrders(engine, scopeId, 10))).toEqual([
      control.id,
    ]);
    expect(
      ids(listEligibleWorkOrders(engine, scopeId, 1, ["compile.ingest"])),
    ).toEqual([control.id]);
    expect(ids(listLearningWorkOrders(engine, scopeId, 10))).toEqual([]);

    const afterAbsence = engine.getWorkOrder(future.id);
    expect(afterAbsence?.status).toBe("open");
    expect(afterAbsence?.leaseOwner).toBeUndefined();
    expect(afterAbsence?.nextEligibleAt).toBe(dueAt);
    expect(afterAbsence?.generation).toBe(1);
    expect(afterAbsence?.attempt).toBe(1);

    // Matched control: at the exact retry deadline the order is eligible.
    clock.now = dueAt;
    const expectedAtDue = byContractOrder([future, control]);
    expect(ids(listEligibleWorkOrders(engine, scopeId, 10))).toEqual(
      expectedAtDue,
    );
    expect(ids(listEligibleWorkOrders(engine, scopeId, 1))).toEqual([
      expectedAtDue[0]!,
    ]);
    expect(
      ids(listEligibleWorkOrders(engine, scopeId, 10, ["compile.ingest"])),
    ).toEqual(expectedAtDue);

    const returned = listEligibleWorkOrders(engine, scopeId, 10).find(
      (order) => order.id === future.id,
    );
    expect(returned?.status).toBe("open");
    expect(returned?.nextEligibleAt).toBe(dueAt);
    expect([returned?.generation, returned?.attempt]).toEqual([1, 1]);

    const reclaimed = engine.claimWorkOrder(future.id, worker, 1_000);
    expect([reclaimed.generation, reclaimed.attempt]).toEqual([2, 2]);
  });

  test("learning selector keeps live leases and future retries out while supported boundaries control", () => {
    const { engine, clock, human, worker, scopeId } = fixture();

    clock.now = T0;
    const live = engine.enqueueWorkIntent(
      scopeId,
      "learning.consolidate",
      "learning:live",
      1,
      human,
    );
    const liveClaim = engine.claimWorkOrder(live.id, worker, 1_000);
    const expiresAt = liveClaim.leaseExpiresAt!;
    expect(expiresAt).toBe(T0 + 1_000);

    const future = engine.enqueueWorkIntent(
      scopeId,
      "learning.refresh_question",
      "learning:future",
      1,
      human,
    );
    const futureClaim = engine.claimWorkOrder(future.id, worker, 1_000);
    const futureFailed = engine.failWorkOrder(
      future.id,
      worker,
      "transient",
      true,
      futureClaim.generation,
    );
    const dueAt = futureFailed.nextEligibleAt!;
    expect(dueAt).toBe(T0 + 1_000);

    const unsupported = engine.enqueueWorkIntent(
      scopeId,
      "learning.other",
      "learning:unsupported",
      1,
      human,
    );

    clock.now = T0 + 1;
    const control = engine.enqueueWorkIntent(
      scopeId,
      "learning.consolidate",
      "learning:control",
      1,
      human,
    );

    clock.now = expiresAt - 1;
    // Known-bad counterexample: older live-lease and future-retry orders exist
    // beside an already due supported control and an unsupported learning kind.
    // At limit=1 only the control may be returned by the learning selector.
    expect(ids(listLearningWorkOrders(engine, scopeId, 1))).toEqual([
      control.id,
    ]);
    expect(ids(listLearningWorkOrders(engine, scopeId, 10))).toEqual([
      control.id,
    ]);
    expect(
      ids(
        listEligibleWorkOrders(engine, scopeId, 10, [
          "learning.consolidate",
          "learning.refresh_question",
        ]),
      ),
    ).toEqual([control.id]);
    expect(
      ids(
        listEligibleWorkOrders(engine, scopeId, 10, [
          "learning.consolidate",
        ]),
      ),
    ).toEqual([control.id]);
    expect(ids(listEligibleWorkOrders(engine, scopeId, 10))).toEqual([]);

    const liveAfterAbsence = engine.getWorkOrder(live.id);
    expect(liveAfterAbsence?.status).toBe("claimed");
    expect(liveAfterAbsence?.leaseOwner).toBe(worker.principalId);
    expect(liveAfterAbsence?.leaseExpiresAt).toBe(expiresAt);
    expect([liveAfterAbsence?.generation, liveAfterAbsence?.attempt]).toEqual([
      1, 1,
    ]);
    const futureAfterAbsence = engine.getWorkOrder(future.id);
    expect(futureAfterAbsence?.status).toBe("open");
    expect(futureAfterAbsence?.leaseOwner).toBeUndefined();
    expect(futureAfterAbsence?.nextEligibleAt).toBe(dueAt);
    expect([
      futureAfterAbsence?.generation,
      futureAfterAbsence?.attempt,
    ]).toEqual([1, 1]);

    // Matched control: at the exact lease-expiry and retry deadlines both
    // supported orders appear, the unsupported learning kind stays absent, and
    // the default ordinary selector still excludes all learning kinds.
    clock.now = expiresAt;
    const expectedAtBoundary = byContractOrder([live, future, control]);
    expect(ids(listLearningWorkOrders(engine, scopeId, 10))).toEqual(
      expectedAtBoundary,
    );
    expect(ids(listLearningWorkOrders(engine, scopeId, 1))).toEqual([
      expectedAtBoundary[0]!,
    ]);
    expect(
      ids(
        listEligibleWorkOrders(engine, scopeId, 10, [
          "learning.consolidate",
          "learning.refresh_question",
        ]),
      ),
    ).toEqual(expectedAtBoundary);
    const consolidateOnly = byContractOrder([live, control]);
    expect(
      ids(
        listEligibleWorkOrders(engine, scopeId, 10, [
          "learning.consolidate",
        ]),
      ),
    ).toEqual(consolidateOnly);
    expect(ids(listLearningWorkOrders(engine, scopeId, 10))).not.toContain(
      unsupported.id,
    );
    expect(ids(listEligibleWorkOrders(engine, scopeId, 10))).toEqual([]);

    const claimedLive = engine.claimWorkOrder(live.id, worker, 1_000);
    const claimedFuture = engine.claimWorkOrder(future.id, worker, 1_000);
    expect([claimedLive.generation, claimedLive.attempt]).toEqual([2, 2]);
    expect([claimedFuture.generation, claimedFuture.attempt]).toEqual([2, 2]);
  });
});
