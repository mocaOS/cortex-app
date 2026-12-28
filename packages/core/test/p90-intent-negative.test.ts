import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, type PrincipalKeypair, type WorkOrder } from "../src/index.ts";

type IntentEngine = CortexEngine & {
  enqueueWorkIntent(scopeId: string, kind: string, target: string, revision: number, signer: PrincipalKeypair): WorkOrder;
};
const dirs: string[] = [];
const engines: CortexEngine[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-28-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => 1_800_000_000_000 }) as IntentEngine;
  engines.push(engine);
  const signer = generateKeypair("human:p90-28", "human");
  engine.registerPrincipal(signer);
  const scope = engine.createScope({ name: "p90 intent", kind: "private" }, signer);
  return { engine, signer, scopeId: scope.id };
}
describe("p90-28 intent enqueue negative controls", () => {
  test("rollback leaves no orphan order and allows a clean re-enqueue", () => {
    const { engine, signer, scopeId } = setup();
    expect(() => engine.writeGateway.transaction(() => {
      engine.enqueueWorkIntent(scopeId, "compile", "doc-1", 1, signer);
      throw new Error("abort-intent");
    })).toThrow("abort-intent");
    expect(engine.listWorkOrders(scopeId)).toHaveLength(0);
    const clean = engine.enqueueWorkIntent(scopeId, "compile", "doc-1", 1, signer);
    expect(clean.status).toBe("open");
    expect(clean.operation).toEqual({ target: "doc-1", revision: 1 });
    expect(engine.listWorkOrders(scopeId)).toHaveLength(1);
  });
  test("pending revisions coalesce on one stable id; identical or older is skipped", () => {
    const { engine, signer, scopeId } = setup();
    const v1 = engine.enqueueWorkIntent(scopeId, "compile", "doc-2", 1, signer);
    expect(engine.enqueueWorkIntent(scopeId, "compile", "doc-2", 1, signer).id).toBe(v1.id);
    const v2 = engine.enqueueWorkIntent(scopeId, "compile", "doc-2", 2, signer);
    expect(v2.id).toBe(v1.id);
    expect(v2.operation).toEqual({ target: "doc-2", revision: 2 });
    expect(engine.enqueueWorkIntent(scopeId, "compile", "doc-2", 1, signer).id).toBe(v1.id);
    const orders = engine.listWorkOrders(scopeId);
    expect(orders).toHaveLength(1);
    expect(orders[0]?.operation).toEqual({ target: "doc-2", revision: 2 });
  });
  test("a write during a claim schedules a distinct successor, never mutates the claimed snapshot", () => {
    const { engine, signer, scopeId } = setup();
    const pending = engine.enqueueWorkIntent(scopeId, "compile", "doc-3", 1, signer);
    const claimed = engine.claimWorkOrder(pending.id, signer, 60_000);
    expect(claimed.status).toBe("claimed");
    const successor = engine.enqueueWorkIntent(scopeId, "compile", "doc-3", 2, signer);
    expect(successor.id).not.toBe(claimed.id);
    expect(successor.status).toBe("open");
    expect(successor.operation).toEqual({ target: "doc-3", revision: 2 });
    expect(engine.enqueueWorkIntent(scopeId, "compile", "doc-3", 2, signer).id).toBe(successor.id);
    const original = engine.getWorkOrder(claimed.id);
    expect(original?.status).toBe("claimed");
    expect(original?.leaseOwner).toBe(signer.principalId);
    expect(original?.operation).toEqual({ target: "doc-3", revision: 1 });
    expect(engine.listWorkOrders(scopeId)).toHaveLength(2);
  });
});
