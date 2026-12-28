import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-31-"));
  const clock = { value: 1_700_000_000_000 }, engine = new CortexEngine({ dbPath: join(dir, "queue.sqlite"), now: () => clock.value });
  const signer = generateKeypair("human:p90-31", "human"); engine.registerPrincipal(signer);
  const make = (s: string) => engine.createScope({ id: `scope:p90-31-${s}`, name: s, kind: "private" }, signer).id;
  const alpha = make("a"), beta = make("b");
  const ids = (scopeId: string, limit: number) => engine.listEligibleWorkOrders(scopeId, limit).map((o) => o.id);
  return { engine, signer, clock, alpha, beta, ids, done: () => { engine.close(); rmSync(dir, { recursive: true, force: true }); } };
}
function run(fn: (f: ReturnType<typeof fixture>) => void) {
  const f = fixture();
  try { fn(f); } finally { f.done(); }
}

test("scope isolation, reserved learning kinds, deterministic oldest-first, limit validation", () => run((f) => {
  f.clock.value = 1_000; const older = f.engine.enqueueWorkIntent(f.alpha, "generic.refresh", "doc:a", 1, f.signer);
  f.clock.value = 2_000; const newer = f.engine.enqueueWorkIntent(f.alpha, "generic.refresh", "doc:b", 1, f.signer);
  f.engine.enqueueWorkIntent(f.alpha, "learning.consolidate", "doc:c", 1, f.signer);
  const other = f.engine.enqueueWorkIntent(f.beta, "generic.refresh", "doc:d", 1, f.signer);
  expect(f.ids(f.alpha, 10)).toEqual([older.id, newer.id]);
  expect(f.ids(f.beta, 10)).toEqual([other.id]);
  for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => f.engine.listEligibleWorkOrders(f.alpha, bad)).toThrow();
}));

test("retry deadlines, lease expiry boundary, exhausted expired claims, terminalization", () => run((f) => {
  f.clock.value = 10_000; const order = f.engine.enqueueWorkIntent(f.alpha, "generic.refresh", "doc:retry", 1, f.signer);
  let claim = f.engine.claimWorkOrder(order.id, f.signer, 1_000);
  expect([claim.generation, claim.attempt]).toEqual([1, 1]);
  for (const delay of [1_000, 4_000]) {
    f.engine.failWorkOrder(order.id, f.signer, "transient", true, claim.generation);
    expect(f.ids(f.alpha, 10)).not.toContain(order.id);
    f.clock.value += delay - 1;
    expect(f.ids(f.alpha, 10)).not.toContain(order.id);
    f.clock.value += 1;
    expect(f.ids(f.alpha, 10)).toContain(order.id);
    claim = f.engine.claimWorkOrder(order.id, f.signer, 1_000);
  }
  expect([claim.generation, claim.attempt]).toEqual([3, 3]);
  f.clock.value += 999;
  expect(f.ids(f.alpha, 10)).not.toContain(order.id);
  f.clock.value += 1;
  expect(f.ids(f.alpha, 10)).toContain(order.id);
  expect(() => f.engine.claimWorkOrder(order.id, f.signer, 1_000)).toThrow("work_order.already_claimed");
  expect(f.engine.getWorkOrder(order.id)?.status).toBe("failed");
}));

test("a flood of distinct targets is capped at 1000 and keeps deterministic idempotent order", () => run((f) => {
  f.clock.value = 50_000; const first = f.engine.enqueueWorkIntent(f.alpha, "generic.refresh", "flood:0", 0, f.signer);
  expect(f.engine.enqueueWorkIntent(f.alpha, "generic.refresh", "flood:0", 0, f.signer).id).toBe(first.id);
  const flooded = [first.id, ...Array.from({ length: 1_004 }, (_, i) => {
    f.clock.value += 1;
    return f.engine.enqueueWorkIntent(f.alpha, "generic.refresh", `flood:${i + 1}`, i + 1, f.signer).id;
  })];
  const page = f.engine.listEligibleWorkOrders(f.alpha, 1_000);
  expect(page.length).toBe(1_000);
  expect(page.map((order) => order.id)).toEqual(flooded.slice(0, 1_000));
  expect(f.ids(f.alpha, 5)).toEqual(flooded.slice(0, 5));
  const over = (() => { try { return f.engine.listEligibleWorkOrders(f.alpha, 100_000).length; } catch { return 1_000; } })();
  expect(over).toBeLessThanOrEqual(1_000);
}));
