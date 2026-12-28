import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair } from "../src/index.ts";

const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => {
  for (const { engine, dir } of cleanups.splice(0)) {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-30-"));
  const now = 1_800_000_000_000;
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
  cleanups.push({ engine, dir });
  const owner = generateKeypair("human:owner", "human");
  const worker = generateKeypair("agent:worker", "agent");
  const foreign = generateKeypair("agent:foreign", "agent");
  for (const principal of [owner, worker, foreign]) engine.registerPrincipal(principal);
  return { engine, owner, worker, foreign };
}

function errorCode(fn: () => unknown): string | undefined {
  try { fn(); return undefined; } catch (error) {
    return error instanceof CortexError ? error.code : "unexpected";
  }
}

describe("p90 cancellation negative", () => {
  test("cancel fences late completion and leaves beliefs untouched", () => {
    const { engine, owner, worker, foreign } = setup();
    const scope = DEFAULT_PRIVATE_SCOPE_ID;
    const order = engine.enqueueWorkIntent(scope, "maintain", "doc:1", 1, owner);
    const claimed = engine.claimWorkOrder(order.id, worker, 60_000);
    expect(claimed.status).toBe("claimed");
    expect(claimed.generation).toBe(1);
    expect(claimed.attempt).toBe(1);
    expect(claimed.leaseOwner).toBe(worker.principalId);
    expect(errorCode(() => engine.claimWorkOrder(order.id, foreign))).toBe("work_order.already_claimed");
    expect(errorCode(() => engine.submitWorkOrder(order.id, foreign, {}, claimed.generation))).toBe("work_order.not_lease_owner");
    expect(errorCode(() => engine.cancelWorkOrder(order.id, foreign, claimed.generation))).toBe("work_order.not_lease_owner");
    const before = engine.listBeliefs(scope).length;
    expect(engine.cancelWorkOrder(order.id, worker, claimed.generation).status).toBe("cancelled");
    expect(errorCode(() => engine.submitWorkOrder(order.id, worker, { late: true }, claimed.generation))).toBe("work_order.stale_lease");
    expect(engine.getWorkOrder(order.id)?.status).toBe("cancelled");
    expect(engine.getWorkOrder(order.id)?.result).toBeUndefined();
    expect(engine.listBeliefs(scope)).toHaveLength(before);
  });

  test("cancel requires the active lease generation", () => {
    const { engine, owner, worker } = setup();
    const scope = DEFAULT_PRIVATE_SCOPE_ID;
    const order = engine.createWorkOrder({ scopeId: scope, kind: "maintain" }, owner);
    const claimed = engine.claimWorkOrder(order.id, worker, 60_000);
    expect(errorCode(() => engine.cancelWorkOrder(order.id, worker, (claimed.generation ?? 0) + 1))).toBe("work_order.stale_lease");
    expect(engine.getWorkOrder(order.id)?.status).toBe("claimed");
    expect(engine.getWorkOrder(order.id)?.leaseOwner).toBe(worker.principalId);
    expect(engine.cancelWorkOrder(order.id, worker, claimed.generation).status).toBe("cancelled");
    expect(engine.listEligibleWorkOrders(scope, 10).some((o) => o.id === order.id)).toBe(false);
  });
});
