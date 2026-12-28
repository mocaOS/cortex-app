import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair } from "../src/index.ts";
const T0 = 1_700_000_000_000;
const dirs: string[] = [];
const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) try { engine.close(); } catch {}
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-18-"));
  dirs.push(dir);
  return join(dir, "core.sqlite");
}
function seed(dbPath: string, clock: { now: number }) {
  const engine = new CortexEngine({ dbPath, now: () => clock.now });
  engines.push(engine);
  const human = generateKeypair("human:alice", "human");
  const workerA = generateKeypair("agent:worker-a", "agent", "m1", human.principalId);
  const workerB = generateKeypair("agent:worker-b", "agent", "m2", human.principalId);
  for (const principal of [human, workerA, workerB]) engine.registerPrincipal(principal);
  const scope = engine.createScope({ name: "p90 scope", kind: "team" }, human);
  const order = engine.createWorkOrder({ scopeId: scope.id, kind: "rebuild_summary" }, human);
  return { engine, workerA, workerB, order };
}
function errorCode(fn: () => unknown): string {
  try { fn(); } catch (err) { return err instanceof CortexError ? err.code : String(err); }
  return "";
}
describe("p90 work-order claim fencing", () => {
  test("exactly one concurrent claimant wins with generation 1 and attempt 1", async () => {
    const dbPath = tempDb();
    const { engine, workerA, workerB, order } = seed(dbPath, { now: T0 });
    const second = new CortexEngine({ dbPath, now: () => T0 });
    engines.push(second);
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() => engine.claimWorkOrder(order.id, workerA, 1_000)),
      Promise.resolve().then(() => second.claimWorkOrder(order.id, workerB, 1_000)),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === "rejected");
    if (!rejected || rejected.status !== "rejected") throw new Error("expected one rejection");
    expect((rejected.reason as CortexError).code).toBe("work_order.already_claimed");
    const claimed = engine.getWorkOrder(order.id);
    expect([claimed?.status, claimed?.generation, claimed?.attempt]).toEqual(["claimed", 1, 1]);
  });
  test("expired claim reclaims after close/reopen at TTL equality; pre-expiry rejected", () => {
    const clock = { now: T0 };
    const dbPath = tempDb();
    const { engine, workerA, workerB, order } = seed(dbPath, clock);
    const claimed = engine.claimWorkOrder(order.id, workerA, 1_000);
    expect([claimed.generation, claimed.attempt, claimed.leaseExpiresAt]).toEqual([1, 1, T0 + 1_000]);
    clock.now = T0 + 999;
    expect(errorCode(() => engine.claimWorkOrder(order.id, workerB, 1_000))).toBe("work_order.already_claimed");
    clock.now = T0 + 1_000;
    engine.close();
    const reopened = new CortexEngine({ dbPath, now: () => clock.now });
    engines.push(reopened);
    const reclaimed = reopened.claimWorkOrder(order.id, workerB, 1_000);
    expect([reclaimed.status, reclaimed.leaseOwner, reclaimed.generation, reclaimed.attempt]).toEqual(["claimed", workerB.principalId, 2, 2]);
  });
});
