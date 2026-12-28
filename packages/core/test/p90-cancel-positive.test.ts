import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, CortexError, generateKeypair } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 10, 0, 0);
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "p90-cancel-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "store.sqlite"), now: () => T0 });
  const owner = generateKeypair("human:owner", "human");
  const worker = generateKeypair("agent:worker", "agent", "m1", owner.principalId);
  const other = generateKeypair("agent:other", "agent", "m2", owner.principalId);
  for (const principal of [owner, worker, other]) engine.registerPrincipal(principal);
  const scope = engine.createScope({ name: "Cancel scope", kind: "team" }, owner);
  return { engine, owner, worker, other, scopeId: scope.id };
}

function errorCode(fn: () => unknown): string | undefined {
  try { fn(); return undefined; } catch (error) {
    return error instanceof CortexError ? error.code : undefined;
  }
}

describe("p90-22 cancellation", () => {
  test("authorized cancel fences late submit, rejects foreign claimant, leaves clean successor", () => {
    const { engine, owner, worker, other, scopeId } = setup();
    const order = engine.enqueueWorkIntent(scopeId, "refresh_page", "page:routes", 1, owner);
    const claimed = engine.claimWorkOrder(order.id, worker, 1_000);
    expect(claimed.status).toBe("claimed");
    expect(claimed.generation).toBe(1);
    expect(claimed.attempt).toBe(1);
    expect(errorCode(() => engine.cancelWorkOrder(order.id, other, 1))).toBe("work_order.not_lease_owner");
    expect(errorCode(() => engine.cancelWorkOrder(order.id, worker, 0))).toBe("work_order.stale_lease");
    const cancelled = engine.cancelWorkOrder(order.id, worker, 1);
    expect(cancelled.status).toBe("cancelled");
    expect(errorCode(() => engine.submitWorkOrder(order.id, worker, { done: true }, 1))).toBe(
      "work_order.stale_lease",
    );
    expect(engine.getWorkOrder(order.id)?.status).toBe("cancelled");
    expect(engine.getWorkOrder(order.id)?.result).toBeUndefined();

    const successor = engine.enqueueWorkIntent(scopeId, "refresh_page", "page:routes", 2, owner);
    expect(successor.id).not.toBe(order.id);
    expect(successor.status).toBe("open");
    expect(engine.listEligibleWorkOrders(scopeId, 10).map((o) => o.id)).toEqual([successor.id]);
    const reclaimed = engine.claimWorkOrder(successor.id, other, 1_000);
    expect(reclaimed.generation).toBe(1);
    const done = engine.submitWorkOrder(successor.id, other, { revision: 2 }, 1);
    expect(done.status).toBe("done");
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toEqual([]);
  });
});
