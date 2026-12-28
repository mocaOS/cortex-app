import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { ApiKeyStore, CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair } from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "../src/index.ts";
type Json = Record<string, any>;
const A = "scope:p90-a", B = "scope:p90-b", NOW = 1_800_000_000_000;
const engines: CortexEngine[] = [], servers: CortexHttpServer[] = [], dirs: string[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.server.closeAllConnections?.(); await s.close().catch(() => undefined); }
  for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function boot() {
  const engine = new CortexEngine({ now: () => NOW }); const signer = generateKeypair("human:p90-jobs", "human");
  engine.registerPrincipal(signer); for (const id of [A, B]) engine.createScope({ id, name: id, kind: "team" }, signer);
  const dir = mkdtempSync(join(tmpdir(), "cortex-p90-jobs-")); dirs.push(dir);
  const server = createCortexHttpServer(engine, signer, { port: 0, host: "127.0.0.1", defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID, dataDir: dir });
  engines.push(engine); servers.push(server);
  const { url } = await server.listen(0, "127.0.0.1");
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const init: RequestInit = { method, headers: { ...headers } };
    if (body !== undefined) { init.headers = { ...headers, "content-type": "application/json" }; init.body = JSON.stringify(body); }
    const res = await fetch(`${url}${path}`, init), text = await res.text();
    return { status: res.status, json: (text.trim() ? JSON.parse(text) : {}) as Json, text };
  };
  return { engine, call };
}
test("jobs observe claim and completed receipt without operation or result content", async () => {
  const { call } = await boot();
  const created = await call("POST", "/v1/work", { action: "create", scope: A, kind: "reindex", operation: { secret: "OP-SECRET" } });
  const id = created.json.workOrder.id as string; expect(created.status).toBe(200);
  const claimed = await call("POST", "/v1/work", { action: "claim", scope: A, workOrderId: id, ttl_ms: 5000 }); expect(claimed.json.workOrder.generation).toBe(1);
  const list = await call("GET", `/v1/jobs?kind=work&scope_id=${encodeURIComponent(A)}`); expect(list.status).toBe(200);
  const row = (list.json.jobs as Json[]).find((job) => (job.jobId ?? job.id) === id);
  expect(row).toMatchObject({ scopeId: A, status: "claimed", generation: 1 });
  expect(typeof row?.attempt).toBe("number"); expect(row?.operation).toBeUndefined(); expect(row?.result ?? null).toBeNull();
  expect(list.text).not.toContain("OP-SECRET");
  const submitted = await call("POST", "/v1/work", { action: "submit", scope: A, work_order_id: id, generation: 1, result: { secret: "RESULT-SECRET" } });
  expect(submitted.status).toBe(200); expect(submitted.json.workOrder.status).toBe("done");
  const detail = await call("GET", `/v1/jobs/${encodeURIComponent(id)}`);
  expect(detail.status).toBe(200); expect(detail.json.job).toMatchObject({ scopeId: A, status: "done", generation: 1 });
  expect(detail.json.job.operation).toBeUndefined(); expect(detail.json.job.result ?? null).toBeNull();
  for (const secret of ["OP-SECRET", "RESULT-SECRET"]) expect(detail.text).not.toContain(secret);
});
test("work mutations honor generation/scope and jobs isolate readers", async () => {
  const { engine, call } = await boot();
  const id = (await call("POST", "/v1/work", { action: "create", scope: A, kind: "reindex", operation: { secret: "OP-A" } })).json.workOrder.id as string;
  const claimed = await call("POST", "/v1/work", { action: "claim", scope: A, work_order_id: id, ttl_ms: 5000 }); expect(claimed.json.workOrder.generation).toBe(1);
  const released = await call("POST", "/v1/work", { action: "release", scope_id: A, work_order_id: id, generation: 1 }); expect(released.json.workOrder.status).toBe("open");
  const reclaimed = await call("POST", "/v1/work", { action: "claim", scope: A, workOrderId: id }); expect(reclaimed.json.workOrder.generation).toBe(2);
  const cancelled = await call("POST", "/v1/work", { action: "cancel", scope: A, workOrderId: id, generation: 2 }); expect(cancelled.status).toBe(200); expect(cancelled.json.workOrder.status).toBe("cancelled");
  const bId = (await call("POST", "/v1/work", { action: "create", scope: B, kind: "reindex", operation: { secret: "OP-B" } })).json.workOrder.id as string;
  const headers = { "x-api-key": new ApiKeyStore(engine.db).create({ name: "p90-writer-a", role: "write", scopes: [A] }).key };
  const denied = await call("POST", "/v1/work", { action: "claim", scope: A, workOrderId: bId }, headers);
  expect([403, 404]).toContain(denied.status); expect(engine.getWorkOrder(bId)?.status).toBe("open");
  const own = await call("GET", `/v1/jobs?kind=work&scope_id=${encodeURIComponent(A)}`, undefined, headers);
  expect(own.status).toBe(200); expect((own.json.jobs as Json[]).map((job) => job.jobId ?? job.id)).toEqual([id]);
  const all = await call("GET", "/v1/jobs?kind=work", undefined, headers);
  expect(all.status).toBe(200); expect((all.json.jobs as Json[]).some((job) => (job.jobId ?? job.id) === bId)).toBe(false);
  expect(all.text).not.toContain("OP-B");
  const forbidden = await call("GET", `/v1/jobs?kind=work&scope_id=${encodeURIComponent(B)}`, undefined, headers);
  expect(forbidden.status).toBe(403); expect(forbidden.json.code).toBe("scope_forbidden");
  const hidden = await call("GET", `/v1/jobs/${encodeURIComponent(bId)}`, undefined, headers);
  expect(hidden.status).toBe(404); expect(hidden.json.code).toBe("not_found");
});

test("work jobs paginate directly in SQL by updated_at/id without listWorkOrders scans", async () => {
  const { engine, call } = await boot();
  for (const id of ["wo_page_a", "wo_page_b", "wo_page_c"]) {
    const created = await call("POST", "/v1/work", {
      action: "create",
      scope: A,
      workOrderId: id,
      kind: "reindex",
      operation: { secret: `SECRET_${id}` },
    });
    expect(created.status).toBe(200);
  }
  engine.writeGateway.run("UPDATE work_orders SET updated_at = ? WHERE id = ?", [NOW + 5, "wo_page_c"]);
  engine.writeGateway.run("UPDATE work_orders SET updated_at = ? WHERE id = ?", [NOW + 20, "wo_page_a"]);
  engine.writeGateway.run("UPDATE work_orders SET updated_at = ? WHERE id = ?", [NOW + 10, "wo_page_b"]);
  const originalList = engine.listWorkOrders;
  engine.listWorkOrders = () => { throw new Error("work jobs must not scan listWorkOrders"); };
  try {
    const page = await call("GET", `/v1/jobs?kind=work&scope_id=${encodeURIComponent(A)}&limit=1&offset=1`);
    expect(page.status).toBe(200);
    expect(page.json.total).toBe(3);
    expect(page.json.jobs.map((job: Json) => job.jobId)).toEqual(["wo_page_b"]);
    expect(page.json.hasMore).toBe(true);
    const tail = await call("GET", `/v1/jobs?kind=work&scope_id=${encodeURIComponent(A)}&limit=5&offset=2`);
    expect(tail.json.jobs.map((job: Json) => job.jobId)).toEqual(["wo_page_c"]);
    expect(tail.json.hasMore).toBe(false);
    expect(page.text).not.toContain("SECRET_");
  } finally {
    engine.listWorkOrders = originalList;
  }
});
