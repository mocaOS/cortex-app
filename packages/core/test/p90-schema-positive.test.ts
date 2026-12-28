import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, WriteGateway, generateKeypair, openDatabase } from "../src/index.ts";
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), "cortex-p90-17-")); dirs.push(d); return d; };
function expectCode(fn: () => unknown, code: string): void { let actual = ""; try { fn(); } catch (err) { actual = (err as { code?: string }).code ?? ""; } expect(actual).toBe(code); }
describe("p90-17 work order schema and fencing", () => {
  test("migrates prior work_orders on disk, backfills attempts, and keeps warm bootstrap read-only", () => {
    const dbPath = join(temp(), "legacy.db");
    const legacy = openDatabase(dbPath);
    legacy.exec(`CREATE TABLE work_orders (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT NOT NULL, operation_json TEXT NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, lease_owner TEXT, lease_expires_at INTEGER, result_json TEXT, updated_at INTEGER NOT NULL); INSERT INTO work_orders VALUES ('wo_claimed','s','compile','{}','claimed','h:a',1,'h:a',100,NULL,1), ('wo_open','s','compile','{}','open','h:a',2,NULL,NULL,NULL,2)`);
    legacy.close();
    const db = openDatabase(dbPath);
    new WriteGateway({ db, now: () => 500 }).initSchema();
    expect(db.prepare("PRAGMA table_info(work_orders)").all<{ name: string }>().map((r) => r.name)).toEqual(expect.arrayContaining(["generation", "attempt", "next_eligible_at", "failure_code", "input_revision", "effect_key"]));
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_work_orders_scope_effect_key'").all<{ sql: string | null }>().map((r) => (r.sql ?? "").toLowerCase()).some((s) => s.includes("unique") && s.includes("effect_key"))).toBe(true);
    expect(db.prepare("SELECT id, generation, attempt, next_eligible_at, failure_code FROM work_orders ORDER BY id").all()).toEqual([{ id: "wo_claimed", generation: 0, attempt: 1, next_eligible_at: 0, failure_code: null }, { id: "wo_open", generation: 0, attempt: 0, next_eligible_at: 0, failure_code: null }]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='work_orders'").all<{ sql: string | null }>().map((r) => (r.sql ?? "").toLowerCase()).some((s) => s.includes("next_eligible_at") && s.includes("scope_id"))).toBe(true);
    db.close();
    const a = openDatabase(dbPath); const b = openDatabase(dbPath);
    for (const h of [a, b]) { new WriteGateway({ db: h }).initSchema(); expect(h.prepare("SELECT total_changes() AS n").get()).toEqual({ n: 0 }); }
    expect(a.prepare("SELECT generation, attempt FROM work_orders WHERE id='wo_claimed'").get()).toEqual({ generation: 0, attempt: 1 });
    a.close(); b.close();
  });
  test("fences generations across disk reopen and enforces expiry, ownership and retry limits", () => {
    const dbPath = join(temp(), "engine.db"); let t = 10_000;
    const human = generateKeypair("human:p90-17", "human"), other = generateKeypair("human:p90-17-other", "human");
    const first = new CortexEngine({ dbPath, now: () => t });
    first.registerPrincipal(human); first.registerPrincipal(other);
    const scope = first.createScope({ name: "p90-17", kind: "private" }, human);
    const order = first.enqueueWorkIntent(scope.id, "compile", "target:a", 1, human);
    expect(first.listEligibleWorkOrders(scope.id, 10).map((o) => o.id)).toEqual([order.id]);
    expect(first.claimWorkOrder(order.id, human, 1_000)).toMatchObject({ status: "claimed", generation: 1, attempt: 1 });
    first.close();
    t = 10_500; const second = new CortexEngine({ dbPath, now: () => t });
    expect(second.getWorkOrder(order.id)).toMatchObject({ generation: 1, attempt: 1, leaseOwner: human.principalId });
    expectCode(() => second.claimWorkOrder(order.id, human, 1_000), "work_order.already_claimed");
    t = 11_000;
    expectCode(() => second.submitWorkOrder(order.id, human, {}, 1), "work_order.stale_lease");
    expect(second.claimWorkOrder(order.id, human, 1_000)).toMatchObject({ generation: 2, attempt: 2 });
    expectCode(() => second.submitWorkOrder(order.id, human, {}, 1), "work_order.stale_lease"); expectCode(() => second.submitWorkOrder(order.id, human, {}), "work_order.stale_lease");
    expectCode(() => second.submitWorkOrder(order.id, other, {}, 2), "work_order.not_lease_owner");
    expect(second.submitWorkOrder(order.id, human, { ok: true }, 2)).toMatchObject({ status: "done", result: { ok: true } });
    const retry = second.enqueueWorkIntent(scope.id, "compile", "target:b", 2, human); let c = second.claimWorkOrder(retry.id, human, 10_000);
    for (const delay of [1_000, 4_000]) {
      expect(second.failWorkOrder(retry.id, human, "transient", true, c.generation)).toMatchObject({ failureCode: "transient", nextEligibleAt: t + delay });
      expect(second.listEligibleWorkOrders(scope.id, 10)).toHaveLength(0);
      t += delay; expect(second.listEligibleWorkOrders(scope.id, 10).map((o) => o.id)).toEqual([retry.id]);
      c = second.claimWorkOrder(retry.id, human, 10_000);
    }
    expect(c).toMatchObject({ generation: 3, attempt: 3 });
    expect(second.failWorkOrder(retry.id, human, "permanent", true, c.generation)).toMatchObject({ status: "failed", failureCode: "permanent" });
    expect(second.listEligibleWorkOrders(scope.id, 10)).toHaveLength(0);
    const yielded = second.enqueueWorkIntent(scope.id, "compile", "target:c", 3, human); const yc = second.claimWorkOrder(yielded.id, human, 5_000); expect(second.releaseWorkOrder(yielded.id, human, yc.generation).id).toBe(yielded.id);
    const cancelledOrder = second.enqueueWorkIntent(scope.id, "compile", "target:d", 4, human); const cc = second.claimWorkOrder(cancelledOrder.id, human, 5_000);
    expectCode(() => second.cancelWorkOrder(cancelledOrder.id, human, (cc.generation ?? 0) + 1), "work_order.stale_lease"); expect(second.cancelWorkOrder(cancelledOrder.id, human, cc.generation).status).toBe("cancelled");
    expectCode(() => second.submitWorkOrder(cancelledOrder.id, human, {}, cc.generation), "work_order.stale_lease");
    second.close();
  });
});
