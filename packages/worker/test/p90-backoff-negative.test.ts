import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair } from "@mocaos/cortex-core";

let now = 1_000_000;
let engine: CortexEngine;
let dir = "";
afterEach(() => { engine?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

function setup() {
  dir = mkdtempSync(join(tmpdir(), "cortex-p90-"));
  engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
  const human = generateKeypair("human:p90", "human");
  const worker = generateKeypair("agent:p90", "agent", "machine-1", "human:p90");
  const other = generateKeypair("agent:p90-b", "agent", "machine-2", "human:p90");
  for (const key of [human, worker, other]) engine.registerPrincipal(key);
  return { engine, human, worker, other, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}
function codeOf(run: () => unknown): string | undefined {
  try { run(); } catch (error) { return error instanceof CortexError ? error.code : String(error); }
  return undefined;
}
test("p90 retryable failures back off 1s then 4s, cap at three attempts and end terminal", () => {
  const { engine, human, worker, other, scopeId } = setup();
  const order = engine.enqueueWorkIntent(scopeId, "extract_graph", "doc:p90", 1, human);
  const first = engine.claimWorkOrder(order.id, worker, 10_000);
  expect(first).toMatchObject({ generation: 1, attempt: 1 });
  expect(codeOf(() => engine.failWorkOrder(order.id, other, "transient", true, 1))).toBe("work_order.not_lease_owner");
  expect(codeOf(() => engine.failWorkOrder(order.id, worker, "transient", true, 0))).toBe("work_order.stale_lease");
  const failed1 = engine.failWorkOrder(order.id, worker, "transient", true, 1);
  expect(failed1).toMatchObject({ attempt: 1, failureCode: "transient", nextEligibleAt: now + 1_000 });
  now += 999;
  expect(engine.listEligibleWorkOrders(scopeId, 10)).toEqual([]);
  expect(codeOf(() => engine.claimWorkOrder(order.id, worker))).toBe("work_order.already_claimed");
  now += 1;
  expect(engine.listEligibleWorkOrders(scopeId, 10).map((o) => o.id)).toEqual([order.id]);
  const second = engine.claimWorkOrder(order.id, worker, 10_000);
  expect(second).toMatchObject({ generation: 2, attempt: 2 });
  const failed2 = engine.failWorkOrder(order.id, worker, "transient", true, 2);
  expect(failed2.nextEligibleAt).toBe(now + 4_000);
  now += 3_999;
  expect(engine.listEligibleWorkOrders(scopeId, 1)).toEqual([]);
  now += 1;
  const third = engine.claimWorkOrder(order.id, worker, 10_000);
  expect(third).toMatchObject({ generation: 3, attempt: 3 });
  const terminal = engine.failWorkOrder(order.id, worker, "permanent", true, 3);
  expect(terminal).toMatchObject({ status: "failed", attempt: 3, failureCode: "permanent" });
  now += 60_000;
  expect(engine.listEligibleWorkOrders(scopeId, 10)).toEqual([]);
  expect(codeOf(() => engine.submitWorkOrder(order.id, worker, { status: "done" }, 3))).toBe("work_order.stale_lease");
  expect(engine.getWorkOrder(order.id)?.status).toBe("failed");
});

test("p90 expired leases reject submit and fail at expiry, reclaim advances generation", () => {
  const { engine, human, worker, scopeId } = setup();
  const order = engine.enqueueWorkIntent(scopeId, "extract_graph", "doc:p90-exp", 1, human);
  engine.claimWorkOrder(order.id, worker, 1_000);
  now += 1_000;
  expect(codeOf(() => engine.submitWorkOrder(order.id, worker, {}, 1))).toBe("work_order.stale_lease");
  expect(codeOf(() => engine.failWorkOrder(order.id, worker, "expired", true, 1))).toBe("work_order.stale_lease");
  const reclaimed = engine.claimWorkOrder(order.id, worker, 1_000);
  expect(reclaimed).toMatchObject({ generation: 2, attempt: 2 });
});
