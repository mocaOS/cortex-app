import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, listEligibleWorkOrders } from "../src/index.ts";

let now = 1_800_000_000_000;
const dir = mkdtempSync(join(tmpdir(), "p90-queue-"));
const engine = new CortexEngine({ dbPath: join(dir, "queue.sqlite"), now: () => now });
const human = generateKeypair("human:p90-queue", "human");
const workerA = generateKeypair("agent:p90-a", "agent", "m-a", human.principalId);
const workerB = generateKeypair("agent:p90-b", "agent", "m-b", human.principalId);
for (const principal of [human, workerA, workerB]) engine.registerPrincipal(principal);
afterAll(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });

const newScope = (name: string): string => engine.createScope({ name, kind: "private" }, human).id;
function eligible(scopeId: string, limit: number): string[] {
  const rows = listEligibleWorkOrders(engine, scopeId, limit);
  expect(engine.listEligibleWorkOrders(scopeId, limit).map((o) => o.id)).toEqual(rows.map((o) => o.id));
  return rows.map((o) => o.id);
}
const has = (scopeId: string, id: string): boolean => eligible(scopeId, 10).includes(id);

test("lists oldest eligible orders per scope and excludes learning kinds", () => {
  const s1 = newScope("queue-one"); const s2 = newScope("queue-two");
  const a = engine.enqueueWorkIntent(s1, "compile.ingest", "doc:1", 1, human);
  now += 25;
  const b = engine.enqueueWorkIntent(s1, "compile.link", "doc:2", 1, human);
  const reserved = engine.enqueueWorkIntent(s1, "learning.consolidate", "doc:3", 1, human);
  const other = engine.enqueueWorkIntent(s2, "compile.ingest", "doc:4", 1, human);
  now += 25;
  const c = engine.enqueueWorkIntent(s1, "compile.ingest", "doc:5", 1, human);
  const tie = engine.enqueueWorkIntent(s1, "compile.ingest", "doc:6", 1, human);
  const tail = [b, c, tie].sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)).map((o) => o.id);
  const ids = eligible(s1, 10);
  expect(ids).toEqual([a.id, ...tail]);
  expect(ids).not.toContain(reserved.id);
  expect(ids).not.toContain(other.id);
  expect(listEligibleWorkOrders(engine, s1, 10).every((o) => Number.isInteger(o.generation) && Number.isInteger(o.attempt))).toBe(true);
});

test("reclaims expired claims at deadline and surfaces exhausted claims", () => {
  const s = newScope("queue-deadline");
  const o = engine.enqueueWorkIntent(s, "compile.ingest", "doc:expire", 1, human);
  now += 1000;
  const first = engine.claimWorkOrder(o.id, workerA, 1000);
  expect(first.generation).toBe(1); expect(first.attempt).toBe(1);
  now = first.leaseExpiresAt! - 1; expect(has(s, o.id)).toBe(false);
  now = first.leaseExpiresAt!; expect(has(s, o.id)).toBe(true);
  const second = engine.claimWorkOrder(o.id, workerB, 1000);
  expect(second.generation).toBe(2); expect(second.attempt).toBe(2);
  now = second.leaseExpiresAt!;
  const third = engine.claimWorkOrder(o.id, workerA, 1000);
  expect(third.generation).toBe(3); expect(third.attempt).toBe(3);
  now = third.leaseExpiresAt!;
  const exhausted = listEligibleWorkOrders(engine, s, 10).find((x) => x.id === o.id);
  expect(exhausted?.generation).toBe(3); expect(exhausted?.attempt).toBe(3);
});

test("hides future retries with 1000/4000ms waits and terminalizes on attempt three", () => {
  const s = newScope("queue-retry");
  const o = engine.enqueueWorkIntent(s, "compile.ingest", "doc:retry", 1, human);
  const failClaimed = (code: string) => {
    const claimed = engine.claimWorkOrder(o.id, workerA, 5000);
    return { claimed, failed: engine.failWorkOrder(o.id, workerA, code, true, claimed.generation) };
  };
  const one = failClaimed("transient");
  expect(one.failed.nextEligibleAt).toBe(now + 1000); expect(one.failed.failureCode).toBe("transient");
  now += 999; expect(has(s, o.id)).toBe(false);
  now += 1; expect(has(s, o.id)).toBe(true);
  const two = failClaimed("transient");
  expect(two.claimed.generation).toBe(2); expect(two.claimed.attempt).toBe(2);
  expect(two.failed.nextEligibleAt).toBe(now + 4000);
  now += 3999; expect(has(s, o.id)).toBe(false);
  now += 1;
  const three = failClaimed("transient");
  expect(three.claimed.attempt).toBe(3);
  expect(three.failed.status).toBe("failed"); expect(three.failed.failureCode).toBe("transient");
  now += 100_000; expect(has(s, o.id)).toBe(false);
});

test("bounds pages to 1000, validates limit and orders a flood oldest first", () => {
  const s = newScope("queue-flood");
  const created: string[] = [];
  for (let i = 0; i < 1005; i += 1) {
    now += 1; created.push(engine.enqueueWorkIntent(s, "compile.ingest", `doc:${i}`, 1, human).id);
  }
  expect(eligible(s, 50)).toEqual(created.slice(0, 50));
  expect(eligible(s, 5000)).toEqual(created.slice(0, 1000));
  for (const bad of [0, -3, 1.5]) expect(() => listEligibleWorkOrders(engine, s, bad)).toThrow();
});
