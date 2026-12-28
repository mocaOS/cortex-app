import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
const dirs: string[] = [];
const engines: CortexEngine[] = [];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-intent-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => Date.UTC(2026, 11, 28, 12) });
  engines.push(engine);
  const signer = generateKeypair("agent:p90-intent", "agent");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p90-intent", name: "p90 intent", kind: "team" }, signer).id;
  return { engine, signer, scopeId };
}
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("p90 committed work intent", () => {
  test("pending intent coalesces revisions and rolls back with the outer transaction", () => {
    const { engine, signer, scopeId } = setup();
    const target = "range:notes";
    const kind = "continuity.consolidate";
    const first = engine.enqueueWorkIntent(scopeId, kind, target, 1, signer);
    expect(first).toMatchObject({ scopeId, kind, status: "open", operation: { target, revision: 1 }, inputRevision: "1" });
    expect(engine.enqueueWorkIntent(scopeId, kind, target, 1, signer).id).toBe(first.id);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(1);
    const coalesced = engine.enqueueWorkIntent(scopeId, kind, target, 2, signer);
    expect(coalesced.id).toBe(first.id);
    expect(coalesced.operation).toEqual({ target, revision: 2 });
    expect(coalesced.inputRevision).toBe("2");
    expect(() => engine.writeGateway.transaction(() => {
      engine.enqueueWorkIntent(scopeId, kind, target, 3, signer);
      throw new Error("rollback intent");
    })).toThrow("rollback intent");
    expect(engine.getWorkOrder(first.id)?.operation).toEqual({ target, revision: 2 });
    expect(engine.listWorkOrders(scopeId)).toHaveLength(1);
  });

  test("claimed intent keeps its snapshot, schedules a distinct successor, and drains by polling", () => {
    const { engine, signer, scopeId } = setup();
    const target = "range:notes";
    const kind = "continuity.consolidate";
    const first = engine.enqueueWorkIntent(scopeId, kind, target, 1, signer);
    expect(engine.listEligibleWorkOrders(scopeId, 10).map((order) => order.id)).toEqual([first.id]);
    const claimed = engine.claimWorkOrder(first.id, signer, 1_000);
    expect(claimed.generation).toBe(1);
    expect(engine.enqueueWorkIntent(scopeId, kind, target, 1, signer).id).toBe(first.id);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(1);
    const successor = engine.enqueueWorkIntent(scopeId, kind, target, 2, signer);
    expect(successor.id).not.toBe(first.id);
    expect(successor.status).toBe("open");
    expect(engine.getWorkOrder(first.id)).toMatchObject({ status: "claimed", operation: { revision: 1 } });
    expect(engine.listEligibleWorkOrders(scopeId, 10).map((order) => order.id)).toEqual([successor.id]);
    expect(engine.submitWorkOrder(first.id, signer, { drained: true }, claimed.generation).status).toBe("done");
    const next = engine.claimWorkOrder(successor.id, signer, 1_000);
    expect(next.generation).toBe(1);
    expect(engine.submitWorkOrder(successor.id, signer, { drained: true }, next.generation).status).toBe("done");
    expect(engine.listEligibleWorkOrders(scopeId, 10)).toEqual([]);
  });
});
