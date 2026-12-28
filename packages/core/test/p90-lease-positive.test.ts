import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair, replaySubmission, requireCurrentLease, type WorkOrder } from "../src/index.ts";

function codeOf(fn: () => unknown): string {
  try { fn(); } catch (error) { expect(error).toBeInstanceOf(CortexError); return (error as CortexError).code; }
  throw new Error("expected CortexError");
}

describe("p90-19 current owner publishes once with audit", () => {
  test("repeated owner reclaims fence stale generations and replay completion once", () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p90-"));
    const clock = { now: 10_000 };
    const engine = new CortexEngine({ dbPath: join(dir, "core.sqlite"), now: () => clock.now });
    try {
      const owner = generateKeypair("agent:p90-owner", "agent");
      const other = generateKeypair("agent:p90-other", "agent");
      engine.registerPrincipal(owner);
      engine.registerPrincipal(other);
      engine.createScope({ id: "scope:p90", name: "p90", kind: "team" }, owner);
      const order = engine.enqueueWorkIntent("scope:p90", "learning.refresh", "target:1", 1, owner);
      expect(order.status).toBe("open");
      const first = engine.claimWorkOrder(order.id, owner, 1_000);
      expect([first.generation, first.attempt]).toEqual([1, 1]);
      clock.now = first.leaseExpiresAt ?? 0;
      const second = engine.claimWorkOrder(order.id, owner, 1_000);
      expect([second.generation, second.attempt]).toEqual([2, 2]);
      clock.now = second.leaseExpiresAt ?? 0;
      const third = engine.claimWorkOrder(order.id, owner, 1_000);
      expect([third.generation, third.attempt]).toEqual([3, 3]);
      const result = { effectKey: "scope:p90:target:1:1", delivered: true };
      expect(codeOf(() => engine.submitWorkOrder(order.id, owner, result, 1))).toBe("work_order.stale_lease");
      expect(codeOf(() => engine.submitWorkOrder(order.id, owner, result))).toBe("work_order.stale_lease");
      expect(codeOf(() => engine.submitWorkOrder(order.id, other, result, 3))).toBe("work_order.not_lease_owner");
      expect(engine.getWorkOrder(order.id)?.status).toBe("claimed");
      const done = engine.submitWorkOrder(order.id, owner, result, 3);
      expect([done.status, done.result]).toEqual(["done", result]);
      const replay = engine.submitWorkOrder(order.id, owner, { delivered: true, effectKey: "scope:p90:target:1:1" }, 3);
      expect([replay.status, replay.result]).toEqual(["done", result]);
      expect(() => engine.submitWorkOrder(order.id, owner, { ...result, delivered: false }, 3)).toThrow(CortexError);
      expect(engine.listAuditEntries("scope:p90").filter((e) => e.entryType === "work_order.submit")).toHaveLength(1);
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  test("lease and replay helpers enforce owner, expiry, generation and canonical result", () => {
    const lease: WorkOrder = {
      id: "wo_p90", scopeId: "scope:p90", kind: "learning.refresh", operation: {}, status: "claimed",
      createdBy: "agent:p90-owner", createdAt: 1, updatedAt: 2, leaseOwner: "agent:p90-owner",
      leaseExpiresAt: 1_000, generation: 2, attempt: 2,
    };
    expect(() => requireCurrentLease(lease, "agent:p90-owner", 999, 2)).not.toThrow();
    expect(codeOf(() => requireCurrentLease(lease, "agent:p90-owner", 1_000, 2))).toBe("work_order.stale_lease");
    expect(codeOf(() => requireCurrentLease(lease, "agent:p90-owner", 999, 1))).toBe("work_order.stale_lease");
    expect(codeOf(() => requireCurrentLease(lease, "agent:p90-owner", 999))).toBe("work_order.stale_lease");
    expect(codeOf(() => requireCurrentLease(lease, "agent:p90-other", 999, 2))).toBe("work_order.not_lease_owner");
    expect(codeOf(() => requireCurrentLease({ ...lease, status: "open" }, "agent:p90-owner", 999, 2))).toBe("work_order.stale_lease");
    expect(replaySubmission(lease, "agent:p90-owner", { a: 1 }, 2)).toBe(false);
    const done: WorkOrder = { ...lease, status: "done", result: { a: 1, nested: { x: 1, y: 2 } } };
    expect(replaySubmission(done, "agent:p90-owner", { nested: { y: 2, x: 1 }, a: 1 }, 2)).toBe(true);
    expect(() => replaySubmission(done, "agent:p90-owner", { a: 2 }, 2)).toThrow(CortexError);
    expect(() => replaySubmission(done, "agent:p90-other", { a: 1, nested: { x: 1, y: 2 } }, 2)).toThrow(CortexError);
    expect(() => replaySubmission(done, "agent:p90-owner", { a: 1, nested: { x: 1, y: 2 } }, 1)).toThrow(CortexError);
  });
});

test("p90 durable scoped effect_key is idempotent, conflicts on mismatch and fences publication", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-effect-"));
  const engine = new CortexEngine({ dbPath: join(dir, "core.sqlite"), now: () => 20_000 });
  try {
    const owner = generateKeypair("agent:p90-effect-owner", "agent");
    engine.registerPrincipal(owner);
    const scopeId = engine.createScope({ id: "scope:p90-effect", name: "effect", kind: "team" }, owner).id;
    const first = engine.createWorkOrder(
      { scopeId, kind: "reembed", operation: { target: "belief:e1" }, effectKey: "eff-1", inputRevision: "r1" },
      owner,
    );
    expect(first).toMatchObject({ effectKey: "eff-1", inputRevision: "r1" });
    const same = engine.createWorkOrder(
      { scopeId, kind: "reembed", operation: { target: "belief:e1" }, effectKey: "eff-1" },
      owner,
    );
    expect(same.id).toBe(first.id);
    expect(codeOf(() => engine.createWorkOrder(
      { scopeId, kind: "reembed", operation: { target: "belief:other" }, effectKey: "eff-1" },
      owner,
    ))).toBe("work_order.effect_conflict");
    const otherScope = engine.createScope({ id: "scope:p90-effect-2", name: "effect2", kind: "team" }, owner).id;
    expect(engine.createWorkOrder(
      { scopeId: otherScope, kind: "reembed", operation: { target: "belief:e1" }, effectKey: "eff-1" },
      owner,
    ).id).not.toBe(first.id);

    const prior = engine.createWorkOrder({ scopeId, kind: "reembed", operation: { target: "prior" } }, owner);
    const priorClaim = engine.claimWorkOrder(prior.id, owner, 1_000);
    expect(engine.submitWorkOrder(prior.id, owner, { effectKey: "shared-effect" }, priorClaim.generation).status).toBe("done");

    const blocked = engine.createWorkOrder({ scopeId, kind: "reembed", operation: { target: "blocked" } }, owner);
    const blockedClaim = engine.claimWorkOrder(blocked.id, owner, 1_000);
    expect(codeOf(() => engine.submitWorkOrder(blocked.id, owner, { effectKey: "shared-effect" }, blockedClaim.generation))).toBe("work_order.effect_conflict");
    expect(engine.getWorkOrder(blocked.id)?.status).toBe("claimed");

    const evidence = await engine.recordEvidence({ scopeId, content: "Effect barrier evidence." }, owner);
    const publisher = engine.createWorkOrder({ scopeId, kind: "reembed", operation: { target: "publish" } }, owner);
    const publisherClaim = engine.claimWorkOrder(publisher.id, owner, 1_000);
    const before = engine.listBeliefs(scopeId).length;
    let publishCode: string | undefined;
    try {
      await engine.publishWorkOrderBeliefs(
        publisher.id,
        owner,
        publisherClaim.generation,
        [{
          scopeId,
          operation: "add",
          kind: "fact",
          claimKey: "effect.claim",
          content: "Effect barrier claim.",
          derivedFrom: [evidence.id],
          quotes: ["Effect barrier evidence."],
        }],
        () => ({ effectKey: "shared-effect" }),
      );
    } catch (error) {
      publishCode = (error as { code?: string }).code;
    }
    expect(publishCode).toBe("work_order.effect_conflict");
    expect(engine.getWorkOrder(publisher.id)?.status).toBe("claimed");
    expect(engine.listBeliefs(scopeId)).toHaveLength(before);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
