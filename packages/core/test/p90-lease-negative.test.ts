import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, replaySubmission, requireCurrentLease, type WorkOrder } from "../src/index.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

function codeOf(fn: () => unknown): string | undefined {
  try { fn(); return undefined; } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
}

function setup() {
  let now = 1_000;
  const dir = mkdtempSync(join(tmpdir(), "p90-lease-"));
  const engine = new CortexEngine({ dbPath: join(dir, "core.sqlite"), now: () => now });
  cleanups.push(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = generateKeypair("agent:p90-owner", "agent");
  const other = generateKeypair("agent:p90-other", "agent");
  engine.registerPrincipal(owner);
  engine.registerPrincipal(other);
  const scopeId = engine.createScope({ id: "scope:p90-lease", name: "lease", kind: "team" }, owner).id;
  return { engine, owner, other, scopeId, advance: (ms: number) => { now += ms; } };
}

test("p90-27 repeated owner reclaims fence stale generation and allow exact replay once", () => {
  const { engine, owner, other, scopeId, advance } = setup();
  const order = engine.createWorkOrder({ scopeId, kind: "reembed", operation: { target: "belief:b1", revision: 1 } }, owner);
  const first = engine.claimWorkOrder(order.id, owner, 1_000);
  expect([first.generation, first.attempt]).toEqual([1, 1]);
  advance(1_000);
  expect(codeOf(() => engine.submitWorkOrder(order.id, owner, { ok: true }, 1))).toBe("work_order.stale_lease");
  const second = engine.claimWorkOrder(order.id, owner, 1_000);
  expect([second.generation, second.attempt]).toEqual([2, 2]);
  expect(codeOf(() => engine.submitWorkOrder(order.id, owner, { ok: true }, 1))).toBe("work_order.stale_lease");
  expect(codeOf(() => engine.submitWorkOrder(order.id, owner, { ok: true }))).toBe("work_order.stale_lease");
  expect(codeOf(() => engine.submitWorkOrder(order.id, other, { ok: true }, 2))).toBe("work_order.not_lease_owner");
  expect(engine.submitWorkOrder(order.id, owner, { ok: true, n: 1 }, 2).status).toBe("done");
  const replay = engine.submitWorkOrder(order.id, owner, { n: 1, ok: true }, 2);
  expect(replay.status).toBe("done");
  expect(replay.result).toEqual({ ok: true, n: 1 });
  expect(codeOf(() => engine.submitWorkOrder(order.id, owner, { ok: true, n: 2 }, 2))).toBe("work_order.stale_lease");
  expect(engine.getWorkOrder(order.id)?.result).toEqual({ ok: true, n: 1 });
});

test("p90-27 lease helpers reject foreign, stale, missing-generation and conflicting replays", () => {
  const { owner, other } = setup();
  const base: WorkOrder = { id: "w-p90", scopeId: "scope:p90", kind: "reembed", operation: {}, status: "claimed",
    createdBy: owner.principalId, createdAt: 1, leaseOwner: owner.principalId, leaseExpiresAt: 50, updatedAt: 1, generation: 2 };
  expect(codeOf(() => requireCurrentLease(base, other.principalId, 10, 2))).toBe("work_order.not_lease_owner");
  expect(codeOf(() => requireCurrentLease(base, owner.principalId, 10))).toBe("work_order.stale_lease");
  expect(codeOf(() => requireCurrentLease({ ...base, leaseExpiresAt: 10 }, owner.principalId, 10, 2))).toBe("work_order.stale_lease");
  expect(() => requireCurrentLease(base, owner.principalId, 10, 2)).not.toThrow();
  expect(replaySubmission(base, owner.principalId, { a: 1 }, 2)).toBe(false);
  const done: WorkOrder = { ...base, status: "done", result: { a: 1, b: 2 } };
  expect(replaySubmission(done, owner.principalId, { b: 2, a: 1 }, 2)).toBe(true);
  expect(codeOf(() => replaySubmission(done, owner.principalId, { a: 9 }, 2))).toBeDefined();
  expect(codeOf(() => replaySubmission(done, other.principalId, { a: 1, b: 2 }, 2))).toBe("work_order.not_lease_owner");
  expect(codeOf(() => replaySubmission(done, owner.principalId, { a: 1, b: 2 }))).toBe("work_order.stale_lease");
});

test("p90 attempt-3 release and open exhausted rows terminalize instead of sticking", () => {
  const { engine, owner, scopeId } = setup();
  const order = engine.createWorkOrder({ scopeId, kind: "reembed", operation: { target: "belief:b2" } }, owner);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const claimed = engine.claimWorkOrder(order.id, owner, 1_000);
    expect(claimed.attempt).toBe(attempt);
    const released = engine.releaseWorkOrder(order.id, owner, claimed.generation);
    if (attempt < 3) {
      expect(released.status).toBe("open");
    } else {
      expect(released.status).toBe("failed");
      expect(released.failureCode).toBe("work_order.attempts_exhausted");
    }
  }
  expect(engine.listEligibleWorkOrders(scopeId, 10).some((row) => row.id === order.id)).toBe(false);
  expect(engine.listAuditEntries(scopeId).some((entry) => entry.entryType === "work_order.fail" && entry.targetId === order.id)).toBe(true);
  expect(codeOf(() => engine.claimWorkOrder(order.id, owner, 1_000))).toBe("work_order.already_claimed");

  const legacy = engine.createWorkOrder({ scopeId, kind: "reembed", operation: { target: "belief:b3" } }, owner);
  engine.claimWorkOrder(legacy.id, owner, 1_000);
  engine.writeGateway.run(
    `UPDATE work_orders SET status = 'open', attempt = 3, lease_owner = NULL,
       lease_expires_at = NULL, next_eligible_at = 0 WHERE id = ?`,
    [legacy.id],
  );
  expect(codeOf(() => engine.claimWorkOrder(legacy.id, owner, 1_000))).toBe("work_order.already_claimed");
  expect(engine.getWorkOrder(legacy.id)).toMatchObject({
    status: "failed",
    failureCode: "work_order.attempts_exhausted",
  });
  expect(engine.listEligibleWorkOrders(scopeId, 10).some((row) => row.id === legacy.id)).toBe(false);
});
