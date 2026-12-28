import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, CortexError, generateKeypair, openDatabase, WriteGateway } from "../src/index.ts";

const cleanups: string[] = [];
afterEach(() => { while (cleanups.length > 0) rmSync(cleanups.pop() as string, { recursive: true, force: true }); });
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-"));
  cleanups.push(dir);
  return join(dir, "cortex.db");
}
const LEGACY_WORK_ORDERS = `CREATE TABLE work_orders (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
  operation_json TEXT NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  lease_owner TEXT, lease_expires_at INTEGER, result_json TEXT, updated_at INTEGER NOT NULL)`;
type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: string | null };
function codeOf(fn: () => unknown): string {
  try { fn(); return "ok"; } catch (err) { return err instanceof CortexError ? err.code : String(err); }
}
describe("p90 work order schema migration", () => {
  test("WriteGateway upgrades a legacy work_orders table on disk and reopens idempotently", () => {
    const dbPath = tempDb();
    const legacy = openDatabase(dbPath);
    legacy.exec(`${LEGACY_WORK_ORDERS};
      INSERT INTO work_orders VALUES ('wo_claimed','scope:legacy','rebuild','{}','claimed','human:legacy',10,'human:legacy',999,NULL,10);
      INSERT INTO work_orders VALUES ('wo_open','scope:legacy','rebuild','{}','open','human:legacy',11,NULL,NULL,NULL,11);`);
    legacy.close(); const db1 = openDatabase(dbPath), db2 = openDatabase(dbPath);
    new WriteGateway({ db: db1 }).initSchema();
    const gw2 = new WriteGateway({ db: db2 }); gw2.initSchema();
    const cols = Object.fromEntries(db2.prepare("PRAGMA table_info(work_orders)").all<ColumnInfo>().map((c) => [c.name, c]));
    expect(cols).toMatchObject({ generation: { type: "INTEGER", notnull: 1, dflt_value: "0" }, attempt: { type: "INTEGER", notnull: 1, dflt_value: "0" }, next_eligible_at: { type: "INTEGER", notnull: 1, dflt_value: "0" }, failure_code: { type: "TEXT", notnull: 0 } });
    expect(db2.prepare("SELECT generation, attempt, next_eligible_at, failure_code FROM work_orders WHERE id = 'wo_claimed'").get()).toEqual({ generation: 0, attempt: 1, next_eligible_at: 0, failure_code: null });
    expect(db2.prepare("SELECT generation, attempt FROM work_orders WHERE id = 'wo_open'").get()).toEqual({ generation: 0, attempt: 0 });
    const indexes = db2.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'work_orders'").all<{ sql: string | null }>();
    expect(indexes.some((row) => /scope_id/i.test(row.sql ?? "") && /next_eligible_at/i.test(row.sql ?? ""))).toBe(true);
    const changes = () => db2.prepare("SELECT total_changes() AS n").get<{ n: number }>()?.n ?? -1;
    const before = changes(); gw2.initSchema();
    expect(changes()).toBe(before);
    db1.close(); db2.close();
    const reopened = openDatabase(dbPath);
    expect(reopened.prepare("SELECT attempt FROM work_orders WHERE id = 'wo_claimed'").get<{ attempt: number }>()?.attempt).toBe(1);
    reopened.close();
  });
  test("CortexEngine persists generation, attempts and retry state across on-disk reopen and migration", () => {
    const dbPath = tempDb();
    const legacy = openDatabase(dbPath);
    legacy.exec(`${LEGACY_WORK_ORDERS};
      INSERT INTO work_orders VALUES ('wo_legacy','scope:p90','rebuild','{}','claimed','human:p90',100,'human:p90',5000,NULL,100);`);
    legacy.close();
    const clock = { t: 1_000 };
    const human = generateKeypair("human:p90", "human");
    const agent = generateKeypair("agent:p90", "agent", "m1", "human:p90");
    let engine = new CortexEngine({ dbPath, now: () => clock.t, ensureDefaultScope: false });
    engine.registerPrincipal(human); engine.registerPrincipal(agent);
    engine.createScope({ id: "scope:p90", name: "P90", kind: "team" }, human);
    expect(engine.getWorkOrder("wo_legacy")).toMatchObject({ generation: 0, attempt: 1 });
    expect(engine.submitWorkOrder("wo_legacy", human, { upgraded: true }).status).toBe("done");
    const order = engine.enqueueWorkIntent("scope:p90", "rebuild", "belief:1", 1, human);
    expect(engine.listEligibleWorkOrders("scope:p90", 10).map((o) => o.id)).toEqual([order.id]);
    expect(engine.claimWorkOrder(order.id, agent, 1_000)).toMatchObject({ generation: 1, attempt: 1 });
    expect(codeOf(() => engine.claimWorkOrder(order.id, human, 1_000))).toBe("work_order.already_claimed");
    expect(codeOf(() => engine.submitWorkOrder(order.id, human, {}, 1))).toBe("work_order.not_lease_owner");
    expect(engine.failWorkOrder(order.id, agent, "transient", true, 1)).toMatchObject({ generation: 1, attempt: 1, failureCode: "transient", nextEligibleAt: 2_000 });
    clock.t = 2_000;
    expect(engine.claimWorkOrder(order.id, agent, 1_000)).toMatchObject({ generation: 2, attempt: 2 });
    expect(codeOf(() => engine.submitWorkOrder(order.id, agent, {}, 1))).toBe("work_order.stale_lease");
    expect(codeOf(() => engine.submitWorkOrder(order.id, agent))).toBe("work_order.stale_lease");
    expect(engine.failWorkOrder(order.id, agent, "transient", true, 2)).toMatchObject({ generation: 2, attempt: 2, nextEligibleAt: 6_000 });
    engine.close(); engine = new CortexEngine({ dbPath, now: () => clock.t, ensureDefaultScope: false });
    expect(engine.getWorkOrder(order.id)).toMatchObject({ generation: 2, attempt: 2, failureCode: "transient", nextEligibleAt: 6_000 });
    expect(engine.listEligibleWorkOrders("scope:p90", 10)).toHaveLength(0);
    clock.t = 6_000;
    expect(engine.claimWorkOrder(order.id, agent, 1_000)).toMatchObject({ generation: 3, attempt: 3 });
    expect(engine.failWorkOrder(order.id, agent, "permanent", true, 3)).toMatchObject({ status: "failed", attempt: 3 });
    const expiring = engine.enqueueWorkIntent("scope:p90", "rebuild", "belief:2", 1, human);
    expect(engine.claimWorkOrder(expiring.id, agent, 1_000)).toMatchObject({ generation: 1, attempt: 1 });
    clock.t = 7_000;
    expect(codeOf(() => engine.submitWorkOrder(expiring.id, agent, {}, 1))).toBe("work_order.stale_lease");
    expect(engine.claimWorkOrder(expiring.id, human, 1_000)).toMatchObject({ generation: 2, attempt: 2 });
    expect(codeOf(() => engine.cancelWorkOrder(expiring.id, human, 1))).toBe("work_order.stale_lease");
    expect(engine.releaseWorkOrder(expiring.id, human, 2).id).toBe(expiring.id);
    expect(engine.claimWorkOrder(expiring.id, agent, 1_000)).toMatchObject({ generation: 3, attempt: 3 });
    expect(engine.cancelWorkOrder(expiring.id, agent, 3)).toMatchObject({ status: "cancelled" });
    expect(engine.listEligibleWorkOrders("scope:p90", 10)).toHaveLength(0);
    engine.close();
  });
});
