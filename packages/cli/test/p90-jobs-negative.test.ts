import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os"; import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { ApiKeyStore, CortexEngine, generateKeypair, type PrincipalKeypair } from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "../src/index.ts";
type Json = Record<string, any>;
const NOW = 1_000_000, SCOPE_A = "scope:p90-a", SCOPE_B = "scope:p90-b";
const dirs: string[] = [], engines: CortexEngine[] = [], servers: CortexHttpServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.server.closeAllConnections?.(); await s.close().catch(() => undefined); }
  for (const e of engines.splice(0)) { try { e.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function start() {
  const engine = new CortexEngine({ now: () => NOW }); engines.push(engine);
  const signer = generateKeypair("human:p90-jobs-test", "human"); engine.registerPrincipal(signer);
  engine.createScope({ id: SCOPE_A, name: "P90 A", kind: "team" }, signer); engine.createScope({ id: SCOPE_B, name: "P90 B", kind: "team" }, signer);
  const dataDir = mkdtempSync(join(tmpdir(), "p90-jobs-")); dirs.push(dataDir);
  const server = createCortexHttpServer(engine, signer, { port: 0, host: "127.0.0.1", dataDir }); servers.push(server);
  const { url } = await server.listen(0, "127.0.0.1");
  const readKey = new ApiKeyStore(engine.db).create({ name: "p90-reader-a", role: "read", scopes: [SCOPE_A] });
  return { engine, signer, url, headers: { "x-api-key": readKey.key } };
}
function seedOrders(engine: CortexEngine, signer: PrincipalKeypair) {
  const make = (scopeId: string, workOrderId: string, secret: string) => engine.createWorkOrder({ scopeId, kind: "compile", workOrderId, operation: { secret } }, signer);
  make(SCOPE_A, "wo_a", "SECRET_OPERATION_A"); engine.claimWorkOrder("wo_a", signer, 5_000);
  engine.failWorkOrder("wo_a", signer, "provider_timeout", true, 1);
  make(SCOPE_A, "wo_a_done", "SECRET_OPERATION_A2"); engine.claimWorkOrder("wo_a_done", signer, 5_000);
  engine.submitWorkOrder("wo_a_done", signer, { secret: "SECRET_RESULT_A2" }, 1);
  make(SCOPE_B, "wo_b", "SECRET_OPERATION_B");
}
async function call(url: string, path: string, headers: Record<string, string> = {}, init: RequestInit = {}) {
  const response = await fetch(url + path, { ...init, headers: { ...headers, ...(init.body ? { "content-type": "application/json" } : {}) } });
  const text = await response.text();
  return { status: response.status, json: text.trim() ? (JSON.parse(text) as Json) : {}, text };
}
describe("p90 jobs negative — scoped work order diagnostics", () => {
  test("scoped reader sees only own content-free rows; foreign scope is 403 and unscoped is clipped", async () => {
    const { engine, signer, url, headers } = await start(); seedOrders(engine, signer);
    const own = await call(url, `/v1/jobs?kind=work&scope_id=${SCOPE_A}`, headers); expect(own.status).toBe(200);
    const jobs = own.json.jobs as Json[]; expect(jobs.map((row) => row.jobId).sort()).toEqual(["wo_a", "wo_a_done"]);
    const failed = jobs.find((row) => row.jobId === "wo_a"); expect(failed?.scopeId).toBe(SCOPE_A); expect(failed?.generation).toBe(1);
    expect(failed?.attempt).toBe(1); expect(failed?.failureCode).toBe("provider_timeout");
    for (const row of jobs) { expect("operation" in row).toBe(false); expect("result" in row).toBe(false); } expect(own.text).not.toContain("SECRET_");
    const unscoped = await call(url, "/v1/jobs?kind=work", headers); expect(unscoped.status).toBe(200);
    expect((unscoped.json.jobs as Json[]).some((row) => row.jobId === "wo_b")).toBe(false); expect(unscoped.text).not.toContain("SECRET_");
    const foreign = await call(url, `/v1/jobs?kind=work&scope_id=${SCOPE_B}`, headers); expect(foreign.status).toBe(403); expect(foreign.json.code).toBe("scope_forbidden");
  });
  test("foreign detail is 404 like missing; authorized detail is content-free", async () => {
    const { engine, signer, url, headers } = await start(); seedOrders(engine, signer);
    const own = await call(url, "/v1/jobs/wo_a", headers); expect(own.status).toBe(200); const job = own.json.job as Json;
    expect(job.jobId).toBe("wo_a"); expect(job.generation).toBe(1); expect(job.attempt).toBe(1); expect(job.failureCode).toBe("provider_timeout");
    expect("operation" in job).toBe(false); expect("result" in job).toBe(false); expect(own.text).not.toContain("SECRET_");
    const foreign = await call(url, "/v1/jobs/wo_b", headers); const missing = await call(url, "/v1/jobs/wo_missing", headers);
    expect(foreign.status).toBe(404); expect(foreign.json.code).toBe("not_found"); expect(missing.status).toBe(404); expect(missing.json.code).toBe("not_found");
    expect(foreign.json.error.replace("wo_b", "wo_missing")).toBe(missing.json.error); expect(foreign.text).not.toContain("SECRET_");
  });
  test("scoped writer cannot claim a foreign order via a mismatched scope payload", async () => {
    const { engine, signer, url } = await start(); seedOrders(engine, signer);
    const key = new ApiKeyStore(engine.db).create({ name: "p90-writer-a", role: "write", scopes: [SCOPE_A] });
    const claim = await call(url, "/v1/work", { "x-api-key": key.key }, { method: "POST", body: JSON.stringify({ action: "claim", work_order_id: "wo_b", scope_id: SCOPE_A }) });
    expect(claim.status).not.toBe(200); expect(engine.getWorkOrder("wo_b")?.leaseOwner).toBeUndefined();
  });
});
