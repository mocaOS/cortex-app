/**
 * Wave D4b — daemon route / job / archive wiring, red-proofed at the product
 * surface.
 *
 * Every test runs against a real `createCortexHttpServer` over a real SQLite
 * store (in-process, no external network). The invariants pinned here are the
 * ones an operator and an agent actually observe:
 *
 *  1. **Async bulk forget** — `POST /v1/forget/by-source { async: true }` answers
 *     `202` with a `jobId`, `/health` keeps answering in < 100 ms with
 *     `jobs.busy === true` while the run commits 25-id chunks, `GET
 *     /v1/forget/status` tracks completion, `POST /v1/forget/abort` stops before
 *     the next chunk (already-retracted tombstones stay committed), and the
 *     default synchronous answer is still the byte-identical `200`
 *     `ForgetBySourceResult`.
 *  2. **Durable jobs** — the ledger survives a restart: an orphaned `running`
 *     row becomes `interrupted`, and completed `forget` / `enrich` jobs stay
 *     queryable by id.
 *  3. **Archive / unarchive** — hidden from recall, readable by id, restorable,
 *     tombstone-blocked (`409`) when the value was forgotten; reachable over
 *     HTTP, MCP (`cortex_archive`) and the CLI (`cortex archive|unarchive`,
 *     including the daemon auto-proxy).
 *  4. **Dry-run enrichment** — `POST /v1/enrich { dryRun: true }` answers `200`
 *     with the shared planner's plan and no LLM configured, touching no job map.
 *  5. **Recall source filters** — `includeSourcePrefixes` /
 *     `excludeSourcePrefixes` narrow the answer, exclude wins, a conflicting
 *     pair is a `400`, and filtering everything out reports
 *     `abstentionReason: "filtered_by_source"`.
 *  6. **`GET /v1/stats`** — single scope, multi-scope and scoped-key clipping.
 *  7. **D6 finding #2** — the legacy `GET /v1/graph?scope=a&beliefId=<b belief>`
 *     path fails closed with `403 scope_violation`.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  openCliContext,
  readDaemonLock,
  runCli,
  writeDaemonLock,
  type CliRunResult,
  type CortexHttpOptions,
  type CortexHttpServer,
  type DaemonLock,
} from "../src/index.ts";
import { DaemonJobStore } from "../src/daemon-jobs.ts";

type Json = Record<string, any>;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const contexts: ReturnType<typeof openCliContext>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const ctx of contexts.splice(0)) {
    try {
      ctx.close();
    } catch {
      /* already closed */
    }
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "cortex-d4b-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Ambient-free environment: no CORTEX_* leaks into these tests. */
function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "", ...extra };
}

interface Fixture {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  server: CortexHttpServer;
  dbPath: string;
}

function createEngine(dbPath: string): CortexEngine {
  const engine = new CortexEngine({ dbPath });
  engines.push(engine);
  return engine;
}

async function startServer(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  options: CortexHttpOptions = {},
): Promise<CortexHttpServer> {
  const server = createCortexHttpServer(engine, signer, {
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    mcpSurface: "legacy-extended",
    dataDir: tempDir(),
    ...options,
  });
  servers.push(server);
  return server;
}

async function setup(options: CortexHttpOptions = {}): Promise<Fixture> {
  const dbPath = join(tempDir(), "cortex.db");
  const engine = createEngine(dbPath);
  const signer = generateKeypair("human:d4b", "human");
  engine.registerPrincipal(signer);
  const server = await startServer(engine, signer, options);
  return { engine, signer, server, dbPath };
}

/** One in-process HTTP call through the daemon's own handler. */
async function call(
  server: CortexHttpServer,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await server.handle(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  const text = await response.text();
  return { status: response.status, json: (text.length > 0 ? JSON.parse(text) : {}) as Json };
}

/** One MCP `tools/call`, decoded into the tool's JSON payload. */
async function mcp(
  server: CortexHttpServer,
  name: string,
  args: Json,
  headers: Record<string, string> = {},
): Promise<{ isError: boolean; body: Json }> {
  const response = await call(
    server,
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    headers,
  );
  const result = response.json["result"] as Json;
  const text = (result["content"] as Json[])[0]?.["text"] as string;
  return { isError: result["isError"] === true, body: JSON.parse(text) as Json };
}

function keyFor(
  engine: CortexEngine,
  name: string,
  scopes: string[],
  role: "read" | "write" | "ingest" | "admin" = "read",
): Record<string, string> {
  const created = new ApiKeyStore(engine.db).create({ name, role, scopes });
  return { "x-api-key": created.key };
}

async function record(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  content: string,
  sourceUri: string,
): Promise<string> {
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri,
      sourceClass: "test",
      assertedBy: signer.principalId,
    },
    signer,
  );
  return evidence.id;
}

/** Bulk-record `count` rows under one prefix, in one transaction. */
async function recordBulk(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourcePrefix: string,
  count: number,
): Promise<string[]> {
  const result = await engine.recordEvidenceBatch(
    Array.from({ length: count }, (_, index) => ({
      scopeId,
      content: `Bulk forget fixture row ${index} under ${sourcePrefix}.`,
      sourceUri: `${sourcePrefix}doc-${String(index).padStart(4, "0")}.md`,
      sourceClass: "test",
      assertedBy: signer.principalId,
    })),
    signer,
  );
  return result.records.map((entry) => entry.id);
}

async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await probe();
    if (last !== undefined) return last;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`condition not reached within ${timeoutMs} ms`);
}

function parseJsonLine(result: CliRunResult): Json {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

// ---------------------------------------------------------------------------
// 1. Async bulk forget
// ---------------------------------------------------------------------------

describe("async bulk forget", () => {
  const PREFIX = "repo://d4b/bulk/";

  test("202 + jobId, /health stays fast and busy, status tracks completion", async () => {
    const { engine, signer, server } = await setup();
    await recordBulk(engine, signer, DEFAULT_PRIVATE_SCOPE_ID, PREFIX, 300);

    const started = await call(server, "POST", "/v1/forget/by-source", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourcePrefix: PREFIX,
      reason: "d4b async proof",
      async: true,
    });
    expect(started.status).toBe(202);
    expect(started.json["success"]).toBe(true);
    expect(String(started.json["jobId"])).toMatch(/^forgetjob_/);
    expect(started.json["matched"]).toBe(300);
    expect(started.json["processed"]).toBe(0);
    expect(started.json["retracted"]).toBe(0);
    expect(started.json["failed"]).toBe(0);
    expect(started.json["evidenceIds"]).toEqual([]);
    expect(started.json["status"]).toBe("running");

    // `/health` must answer in < 100 ms while the job commits chunks, and the
    // ledger view must say this daemon is busy.
    const healthStarted = Date.now();
    const health = await call(server, "GET", "/health");
    const healthElapsed = Date.now() - healthStarted;
    expect(health.status).toBe(200);
    expect(healthElapsed).toBeLessThan(100);
    expect(health.json["jobs"]).toMatchObject({ busy: true });
    expect(health.json["jobs"]["running"].length).toBeGreaterThanOrEqual(1);
    expect(health.json["jobs"]["running"][0]).toMatchObject({
      kind: "forget",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    // The additive `storePath` names the store this daemon opened.
    expect(health.json["storePath"]).toContain("cortex.db");

    // `/v1/recall` keeps answering while the chunks commit.
    const recallStarted = Date.now();
    const recall = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "bulk forget fixture",
      k: 3,
      embedderId: "test:fts-only",
    });
    expect(recall.status).toBe(200);
    expect(Date.now() - recallStarted).toBeLessThan(250);

    const finished = await waitFor(async () => {
      const status = await call(
        server,
        "GET",
        `/v1/forget/status?jobId=${encodeURIComponent(String(started.json["jobId"]))}`,
      );
      expect(status.status).toBe(200);
      return status.json["status"] === "completed" ? status.json : undefined;
    });
    expect(finished["matched"]).toBe(300);
    expect(finished["retracted"]).toBe(300);
    expect(finished["failed"]).toBe(0);
    expect((finished["evidenceIds"] as string[]).length).toBe(300);
    expect(finished["lastStatus"]).toBe("completed");

    // Every row really is retracted, and the ledger row survived the run.
    const active = engine.db
      .prepare(
        "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND status = 'active' AND source_uri >= ?",
      )
      .get<{ n: number }>(DEFAULT_PRIVATE_SCOPE_ID, PREFIX)?.n;
    expect(active).toBe(0);
    const durable = new DaemonJobStore(engine.db).get(String(started.json["jobId"]));
    expect(durable?.status).toBe("completed");
    expect(durable?.kind).toBe("forget");

    // `jobs.busy` is false again once the run settled.
    const after = await call(server, "GET", "/health");
    expect(after.json["jobs"]["busy"]).toBe(false);
  });

  test("abort stops before the next chunk and keeps committed tombstones", async () => {
    const { engine, signer, server } = await setup();
    await recordBulk(engine, signer, DEFAULT_PRIVATE_SCOPE_ID, PREFIX, 400);

    const started = await call(server, "POST", "/v1/forget/by-source", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourcePrefix: PREFIX,
      reason: "d4b abort proof",
      background: true,
    });
    expect(started.status).toBe(202);
    const jobId = String(started.json["jobId"]);

    const aborted = await call(server, "POST", "/v1/forget/abort", { jobId });
    expect(aborted.status).toBe(200);
    expect(aborted.json["success"]).toBe(true);
    expect(aborted.json["jobId"]).toBe(jobId);
    // The run is either still stopping ("aborted" immediately) or already done.
    expect(["aborted", "completed"]).toContain(aborted.json["status"]);

    const settled = await waitFor(async () => {
      const status = await call(server, "GET", `/v1/forget/status?jobId=${jobId}`);
      return status.json["status"] === "running" ? undefined : status.json;
    });
    expect(["aborted", "completed"]).toContain(settled["status"]);
    expect(settled["retracted"]).toBeLessThanOrEqual(settled["matched"]);
    const retractedIds = settled["evidenceIds"] as string[];
    // Whatever the job reported retracted really is retracted.
    for (const id of retractedIds.slice(0, 5)) {
      expect(String(engine.getEvidence(id)?.status)).toBe("retracted");
    }

    if (settled["status"] === "aborted") {
      // Rows that never reached a chunk stay active: an abort is a stop, not a
      // rollback, and it must not silently retract the rest.
      const remaining = engine.db
        .prepare(
          "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND status = 'active' AND source_uri >= ?",
        )
        .get<{ n: number }>(DEFAULT_PRIVATE_SCOPE_ID, PREFIX)?.n;
      expect(remaining).toBeGreaterThan(0);
      expect(settled["lastStatus"]).toBe("aborted");
    }

    // Aborting again is idempotent, never an error.
    const again = await call(server, "POST", "/v1/forget/abort", { jobId });
    expect(again.status).toBe(200);
    expect(again.json["success"]).toBe(true);
    expect(again.json["aborted"]).toBe(false);

    // An unknown id is idle rather than a 404.
    const unknown = await call(server, "POST", "/v1/forget/abort", { jobId: "forgetjob_nope" });
    expect(unknown.status).toBe(200);
    expect(unknown.json["status"]).toBe("idle");
  });

  test("the synchronous default still answers the byte-identical 200 result", async () => {
    const { engine, signer, server } = await setup();
    await recordBulk(engine, signer, DEFAULT_PRIVATE_SCOPE_ID, PREFIX, 40);

    const response = await call(server, "POST", "/v1/forget/by-source", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourcePrefix: PREFIX,
      reason: "d4b sync proof",
    });
    expect(response.status).toBe(200);
    expect(response.json["success"]).toBe(true);
    expect(response.json["scopeId"]).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(response.json["sourcePrefix"]).toBe(PREFIX);
    expect(response.json["matched"]).toBe(40);
    expect(response.json["retracted"]).toBe(40);
    expect(response.json["failed"]).toBe(0);
    expect((response.json["evidenceIds"] as string[]).length).toBe(40);
    // No job bookkeeping leaked into the synchronous contract.
    expect(response.json["jobId"]).toBeUndefined();
    expect(response.json["status"]).toBeUndefined();
  });

  test("wait:false is the third async spelling and cryptoShred threads through", async () => {
    const { engine, signer, server } = await setup();
    await recordBulk(engine, signer, DEFAULT_PRIVATE_SCOPE_ID, PREFIX, 30);
    const started = await call(server, "POST", "/v1/forget/by-source", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourcePrefix: PREFIX,
      reason: "d4b shred proof",
      wait: false,
      cryptoShred: true,
    });
    expect(started.status).toBe(202);
    const jobId = String(started.json["jobId"]);
    const settled = await waitFor(async () => {
      const status = await call(server, "GET", `/v1/forget/status?jobId=${jobId}`);
      return status.json["status"] === "completed" ? status.json : undefined;
    });
    expect(settled["retracted"]).toBe(30);
    const row = engine.db
      .prepare("SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND source_uri >= ? AND content IS NULL")
      .get<{ n: number }>(DEFAULT_PRIVATE_SCOPE_ID, PREFIX)?.n;
    expect(row).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// 2. Durable jobs across a restart
// ---------------------------------------------------------------------------

describe("durable job ledger", () => {
  test("a restart interrupts orphans and keeps completed jobs queryable", async () => {
    const dbPath = join(tempDir(), "restart.db");
    const first = createEngine(dbPath);
    const signer = generateKeypair("human:d4b-restart", "human");
    first.registerPrincipal(signer);
    const firstServer = await startServer(first, signer);

    // A completed forget job, started through the real async route.
    await recordBulk(first, signer, DEFAULT_PRIVATE_SCOPE_ID, "repo://d4b/restart/", 30);
    const started = await call(firstServer, "POST", "/v1/forget/by-source", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourcePrefix: "repo://d4b/restart/",
      reason: "d4b restart proof",
      async: true,
    });
    expect(started.status).toBe(202);
    const completedJobId = String(started.json["jobId"]);
    await waitFor(async () => {
      const status = await call(
        firstServer,
        "GET",
        `/v1/forget/status?jobId=${encodeURIComponent(completedJobId)}`,
      );
      return status.json["status"] === "completed" ? status.json : undefined;
    });
    // A task this boot never finished (the shape a crash leaves behind).
    const store = new DaemonJobStore(first.db);
    store.create({
      id: "forgetjob_orphaned",
      kind: "forget",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      status: "running",
      phase: "forget",
      request: { sourcePrefix: "repo://d4b/orphan/", reason: "crashed" },
      progress: { matched: 10, processed: 5, retracted: 5, failed: 0 },
      startedAt: Date.now(),
    });
    store.create({
      id: "enrich_durable",
      kind: "enrich",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      status: "running",
      phase: "extract",
      progress: { processedChunks: 4 },
      startedAt: Date.now(),
    });
    // A forget job this boot already finished: the durable row must survive the
    // restart even though the in-memory map is a fresh one.
    store.create({
      id: "forgetjob_durable_done",
      kind: "forget",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      status: "completed",
      lastStatus: "completed",
      phase: "forget",
      request: { sourcePrefix: "repo://d4b/restart-done/", reason: "already done" },
      progress: { matched: 3, processed: 3, retracted: 3, failed: 0 },
      result: { evidenceIds: ["ev_a", "ev_b", "ev_c"] },
      startedAt: Date.now(),
      finishedAt: Date.now(),
    });
    store.update("enrich_durable", {
      status: "completed",
      lastStatus: "completed",
      progress: {
        processedChunks: 9,
        communitySummariesReused: 2,
        communitySummariesGenerated: 1,
        verifyOk: true,
        verifyFailures: 0,
      },
      finishedAt: Date.now(),
    });

    // Restart: a fresh engine over the same file and a fresh server.
    firstServer.server.closeAllConnections?.();
    await firstServer.close();
    servers.splice(servers.indexOf(firstServer), 1);
    first.close();
    engines.splice(engines.indexOf(first), 1);

    const second = createEngine(dbPath);
    second.registerPrincipal(signer);
    const secondServer = await startServer(second, signer);

    const orphan = await call(
      secondServer,
      "GET",
      "/v1/forget/status?jobId=forgetjob_orphaned",
    );
    expect(orphan.status).toBe(200);
    expect(orphan.json["status"]).toBe("interrupted");
    expect(orphan.json["lastStatus"]).toBe("interrupted");
    expect(orphan.json["durable"]).toBe(true);
    expect(String(orphan.json["error"])).toContain("daemon restarted");

    const completed = await call(
      secondServer,
      "GET",
      `/v1/forget/status?jobId=${encodeURIComponent(completedJobId)}`,
    );
    expect(completed.status).toBe(200);
    expect(completed.json["status"]).toBe("completed");
    expect(completed.json["retracted"]).toBe(30);

    const durableForget = await call(
      secondServer,
      "GET",
      "/v1/forget/status?jobId=forgetjob_durable_done",
    );
    expect(durableForget.status).toBe(200);
    expect(durableForget.json["status"]).toBe("completed");
    expect(durableForget.json["retracted"]).toBe(3);
    expect(durableForget.json["evidenceIds"]).toEqual(["ev_a", "ev_b", "ev_c"]);
    expect(durableForget.json["durable"]).toBe(true);

    const enrich = await call(secondServer, "GET", "/v1/enrich/status?jobId=enrich_durable");
    expect(enrich.status).toBe(200);
    expect(enrich.json["status"]).toBe("completed");
    expect(enrich.json["durable"]).toBe(true);
    expect(enrich.json["progress"]).toMatchObject({ communitySummariesGenerated: 1 });

    // The startup recovery is also visible on `/health`.
    const health = await call(secondServer, "GET", "/health");
    expect(health.json["jobs"]["interrupted"]).toBeGreaterThanOrEqual(1);

    // An unknown id is still a 404.
    const missing = await call(secondServer, "GET", "/v1/forget/status?jobId=forgetjob_missing");
    expect(missing.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// 3. Archive / unarchive — HTTP, MCP and CLI
// ---------------------------------------------------------------------------

describe("archive / unarchive", () => {
  const DOC_PREFIX = "repo://d4b/archive/";
  const QUERY = "narwhal archive sentinel";

  test("HTTP archive hides evidence from recall but keeps it readable by id", async () => {
    const { engine, signer, server } = await setup();
    const evidenceId = await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      `${QUERY} the archived runbook paragraph.`,
      `${DOC_PREFIX}doc-a.md`,
    );
    const sibling = await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      `${QUERY} a second archived paragraph.`,
      `${DOC_PREFIX}doc-b.md`,
    );

    const before = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: QUERY,
      k: 5,
      embedderId: "test:fts-only",
    });
    expect((before.json["items"] as Json[]).length).toBeGreaterThanOrEqual(1);

    const archived = await call(server, "POST", "/v1/archive", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      evidenceId,
      reason: "superseded runbook v7",
    });
    expect(archived.status).toBe(200);
    expect(archived.json["success"]).toBe(true);
    expect(archived.json["archived"]).toBe(1);
    expect(archived.json["evidenceIds"]).toEqual([evidenceId]);
    expect(archived.json["archivedEvidenceIds"]).toEqual([evidenceId]);
    expect(String(archived.json["auditHash"]).length).toBeGreaterThan(0);

    // The operator reason reaches the signed `evidence.archive` audit row.
    const archivedAudit = engine.writeGateway.get<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM audit_log
       WHERE scope_id = ? AND entry_type = 'evidence.archive' AND target_id = ?`,
      [DEFAULT_PRIVATE_SCOPE_ID, evidenceId],
    );
    expect(
      (JSON.parse(archivedAudit?.metadata_json ?? "{}") as Json)["reason"],
    ).toBe("superseded runbook v7");

    // Hidden from recall…
    const after = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: QUERY,
      k: 5,
      embedderId: "test:fts-only",
    });
    const ids = (after.json["items"] as Json[]).map((item) => String(item["id"]));
    expect(ids).not.toContain(evidenceId);

    // …still readable by id, with the archived status.
    const byId = await call(server, "GET", `/v1/evidence/${encodeURIComponent(evidenceId)}`);
    expect(byId.status).toBe(200);
    expect(byId.json["evidence"]["status"]).toBe("archived");

    // The prefix form archives the sibling in one call and forwards the reason too.
    const byPrefix = await call(server, "POST", "/v1/archive/by-source", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourcePrefix: DOC_PREFIX,
      reason: "prefix superseded",
    });
    expect(byPrefix.status).toBe(200);
    expect(byPrefix.json["archived"]).toBe(1);
    expect(byPrefix.json["archivedEvidenceIds"]).toEqual([sibling]);
    const prefixAudit = engine.writeGateway.get<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM audit_log
       WHERE scope_id = ? AND entry_type = 'evidence.archive' AND target_id = ?`,
      [DEFAULT_PRIVATE_SCOPE_ID, sibling],
    );
    expect((JSON.parse(prefixAudit?.metadata_json ?? "{}") as Json)["reason"]).toBe(
      "prefix superseded",
    );

    // Unarchive restores the exact row and recall finds it again.
    const restored = await call(server, "POST", "/v1/unarchive", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      evidenceId,
    });
    expect(restored.status).toBe(200);
    expect(restored.json["restored"]).toBe(1);
    expect(restored.json["unarchivedEvidenceIds"]).toEqual([evidenceId]);
    expect(String(engine.getEvidence(evidenceId)?.status)).toBe("active");
    const recalledAgain = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: QUERY,
      k: 5,
      embedderId: "test:fts-only",
    });
    expect((recalledAgain.json["items"] as Json[]).map((item) => String(item["id"]))).toContain(
      evidenceId,
    );
  });

  test("a value-tombstoned row is never resurrected (409 tombstone_blocked)", async () => {
    const { engine, signer, server } = await setup();
    const content = `${QUERY} tombstoned archive value.`;
    const evidenceId = await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      content,
      `${DOC_PREFIX}tombstoned.md`,
    );
    const forgotten = await call(server, "POST", "/v1/forget", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      value: content,
      reason: "d4b tombstone proof",
    });
    expect(forgotten.status).toBe(200);
    const archived = await call(server, "POST", "/v1/archive", { evidenceId });
    expect(archived.status).toBe(200);
    expect(archived.json["archived"]).toBe(1);

    const blocked = await call(server, "POST", "/v1/unarchive", { evidenceId });
    expect(blocked.status).toBe(409);
    expect(blocked.json["code"]).toBe("tombstone_blocked");
    expect(String(engine.getEvidence(evidenceId)?.status)).toBe("archived");
  });

  test("MCP cortex_archive archives/unarchives and requires a write role", async () => {
    const { engine, signer, server } = await setup();
    const evidenceId = await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      `${QUERY} mcp archived paragraph.`,
      `${DOC_PREFIX}mcp.md`,
    );

    const archived = await mcp(server, "cortex_archive", {
      action: "archive",
      evidenceId,
      scope: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(archived.isError).toBe(false);
    expect(archived.body["archived"]).toBe(1);
    expect(String(engine.getEvidence(evidenceId)?.status)).toBe("archived");

    const restored = await mcp(server, "cortex_archive", {
      action: "unarchive",
      evidenceId,
      scope: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(restored.isError).toBe(false);
    expect(restored.body["restored"]).toBe(1);
    expect(String(engine.getEvidence(evidenceId)?.status)).toBe("active");

    // A `read` key can observe stats but may not archive.
    const readKey = keyFor(engine, "d4b-read", [DEFAULT_PRIVATE_SCOPE_ID], "read");
    const denied = await mcp(
      server,
      "cortex_archive",
      { action: "archive", evidenceId, scope: DEFAULT_PRIVATE_SCOPE_ID },
      readKey,
    );
    expect(denied.isError).toBe(true);
    expect(denied.body["code"]).toBe("insufficient_role");
    const stats = await mcp(server, "cortex_stats", { scope: DEFAULT_PRIVATE_SCOPE_ID }, readKey);
    expect(stats.isError).toBe(false);
    expect(stats.body["success"]).toBe(true);
    expect((stats.body["scopesQueried"] as string[])).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);
  });

  test("the CLI archive/unarchive commands work locally", async () => {
    const dataDir = tempDir("cortex-d4b-cli-");
    const env = baseEnv();
    const init = await runCli(["init", "--dir", dataDir, "--json"], { env });
    expect(init.exitCode).toBe(0);
    const recorded = await runCli(
      [
        "record",
        `${QUERY} cli archived paragraph.`,
        "--source-uri",
        `${DOC_PREFIX}cli.md`,
        "--dir",
        dataDir,
        "--json",
      ],
      { env },
    );
    expect(recorded.exitCode).toBe(0);
    const evidenceId = String(parseJsonLine(recorded)["evidenceId"]);
    expect(evidenceId).toMatch(/^ev_/);

    const archived = await runCli(
      ["archive", evidenceId, "--reason", "d4b cli proof", "--dir", dataDir, "--json"],
      { env },
    );
    expect(archived.exitCode).toBe(0);
    expect(parseJsonLine(archived)["archived"]).toBe(1);

    const restored = await runCli(["unarchive", evidenceId, "--dir", dataDir, "--json"], { env });
    expect(restored.exitCode).toBe(0);
    expect(parseJsonLine(restored)["restored"]).toBe(1);

    // The bulk form targets the invocation's concrete scope.
    const bulk = await runCli(
      ["archive", "--source-prefix", DOC_PREFIX, "--dir", dataDir, "--json"],
      { env },
    );
    expect(bulk.exitCode).toBe(0);
    expect(parseJsonLine(bulk)["archived"]).toBe(1);

    // Missing target is a usage error, not a silent no-op.
    const missing = await runCli(["archive", "--dir", dataDir, "--json"], { env });
    expect(missing.exitCode).toBe(2);
  });

  test("the CLI proxies archive to a live daemon and never opens SQLite", async () => {
    const dataDir = tempDir("cortex-d4b-proxy-");
    const env = baseEnv();
    const ctx = openCliContext({ dataDir, env });
    contexts.push(ctx);
    const requests: string[] = [];
    const server = await startServer(ctx.engine, ctx.identity, {
      dataDir,
      defaultScopeId: ctx.scopeId,
      onRequest: (info) => requests.push(info.path),
    });
    const info = await server.listen(0, "127.0.0.1");
    // A sentinel *database* path: any local SQLite open would fail loudly.
    const sentinel = join(dataDir, "not-a-database");
    mkdirSync(sentinel, { recursive: true });
    const lock: DaemonLock = {
      pid: process.pid,
      host: "127.0.0.1",
      port: info.port,
      dbPath: sentinel,
      principalId: ctx.identity.principalId,
      version: "test",
      startedAt: Date.now(),
    };
    writeDaemonLock(dataDir, lock);
    expect(readDaemonLock(dataDir)?.port).toBe(info.port);

    const recorded = await runCli(
      [
        "record",
        `${QUERY} proxied archived paragraph.`,
        "--source-uri",
        `${DOC_PREFIX}proxied.md`,
        "--dir",
        dataDir,
        "--db",
        sentinel,
        "--json",
      ],
      { env },
    );
    expect(recorded.exitCode).toBe(0);
    const evidenceId = String(parseJsonLine(recorded)["evidenceId"]);

    const archived = await runCli(
      ["archive", evidenceId, "--dir", dataDir, "--db", sentinel, "--json"],
      { env },
    );
    expect(archived.exitCode).toBe(0);
    expect(parseJsonLine(archived)["archived"]).toBe(1);
    expect(requests).toContain("/v1/archive");

    const restored = await runCli(
      ["unarchive", evidenceId, "--dir", dataDir, "--db", sentinel, "--json"],
      { env },
    );
    expect(restored.exitCode).toBe(0);
    expect(parseJsonLine(restored)["restored"]).toBe(1);
    expect(requests).toContain("/v1/unarchive");
  });
});

// ---------------------------------------------------------------------------
// 4. Dry-run enrichment
// ---------------------------------------------------------------------------

describe("POST /v1/enrich dry run", () => {
  test("answers 200 with the shared plan and no LLM configured", async () => {
    const { engine, signer, server } = await setup();
    await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      "The dry-run planner measures this first paragraph of prose so the batch estimate is honest.",
      "repo://d4b/plan/a.md",
    );
    await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      "The dry-run planner measures this second paragraph of prose against the same budgets.",
      "repo://d4b/plan/b.md",
    );

    const dry = await call(server, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      dryRun: true,
    });
    expect(dry.status).toBe(200);
    expect(dry.json["success"]).toBe(true);
    expect(dry.json["scopeId"]).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(dry.json["dryRun"]).toBe(true);
    const plan = dry.json["plan"] as Json;
    expect(plan["scopeId"]).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(plan["activeEvidence"]).toBe(2);
    expect(plan["plannedChunks"]).toBeGreaterThanOrEqual(1);
    expect(typeof plan["estimatedBatches"]).toBe("number");
    expect(plan["byDocument"].length).toBeGreaterThanOrEqual(1);

    // No LLM configured and no dry run: the historical 503 still applies.
    const blocked = await call(server, "POST", "/v1/enrich", { scope: DEFAULT_PRIVATE_SCOPE_ID });
    expect(blocked.status).toBe(503);
    expect(blocked.json["code"]).toBe("llm_ingestion_not_configured");
  });

  test("the plan honours the source filter and the maxChunks cap", async () => {
    const { engine, signer, server } = await setup();
    await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      "Alpha document prose long enough that the planner counts it as a real chunk of text.",
      "repo://d4b/plan/a.md",
    );
    await record(
      engine,
      signer,
      DEFAULT_PRIVATE_SCOPE_ID,
      "Beta document prose long enough that the planner counts it as a real chunk of text.",
      "repo://d4b/plan/b.md",
    );
    const dry = await call(server, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      dryRun: true,
      includeSourcePrefixes: ["repo://d4b/plan/a.md"],
      maxChunks: 1,
    });
    expect(dry.status).toBe(200);
    const plan = dry.json["plan"] as Json;
    expect(plan["plannedChunks"]).toBeLessThanOrEqual(1);
    expect(plan["skippedFiltered"]).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// 5. Recall source exclusions
// ---------------------------------------------------------------------------

describe("recall source filters", () => {
  const REPO_A = "repo://d4b/filter/repo-a/";
  const REPO_B = "repo://d4b/filter/repo-b/";
  const QUERY = "pelican source filter sentinel";

  async function seed(): Promise<Fixture> {
    const fixture = await setup();
    await record(fixture.engine, fixture.signer, DEFAULT_PRIVATE_SCOPE_ID, `${QUERY} from repo a.`, `${REPO_A}doc.md`);
    await record(fixture.engine, fixture.signer, DEFAULT_PRIVATE_SCOPE_ID, `${QUERY} from repo b.`, `${REPO_B}doc.md`);
    return fixture;
  }

  function itemSources(body: Json): string[] {
    return (body["items"] as Json[]).map((item) => String(item["sourceUri"]));
  }

  test("include narrows to one prefix and echoes sourceFilters", async () => {
    const { server } = await seed();
    const response = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: QUERY,
      k: 10,
      embedderId: "test:fts-only",
      includeSourcePrefixes: [REPO_A],
    });
    expect(response.status).toBe(200);
    const sources = itemSources(response.json);
    expect(sources.length).toBeGreaterThanOrEqual(1);
    expect(sources.every((uri) => uri.startsWith(REPO_A))).toBe(true);
    expect(response.json["sourceFilters"]).toEqual({ include: [REPO_A], exclude: [] });
  });

  test("exclude wins, even over a broader include", async () => {
    const { server } = await seed();
    const response = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: QUERY,
      k: 10,
      embedderId: "test:fts-only",
      includeSourcePrefixes: ["repo://d4b/filter/"],
      excludeSourcePrefixes: [REPO_B],
    });
    expect(response.status).toBe(200);
    const sources = itemSources(response.json);
    expect(sources.length).toBeGreaterThanOrEqual(1);
    expect(sources.some((uri) => uri.startsWith(REPO_B))).toBe(false);
    expect(response.json["sourceFilters"]).toEqual({
      include: ["repo://d4b/filter/"],
      exclude: [REPO_B],
    });
  });

  test("a prefix on both sides is a 400 source_filter.conflict", async () => {
    const { server } = await seed();
    const response = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: QUERY,
      includeSourcePrefixes: [REPO_A],
      excludeSourcePrefixes: [REPO_A],
    });
    expect(response.status).toBe(400);
    expect(response.json["code"]).toBe("source_filter.conflict");
  });

  test("filtering every hit reports abstentionReason filtered_by_source", async () => {
    const { server } = await seed();
    const response = await call(server, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: QUERY,
      k: 10,
      embedderId: "test:fts-only",
      excludeSourcePrefixes: ["repo://d4b/filter/"],
    });
    expect(response.status).toBe(200);
    expect(response.json["items"]).toEqual([]);
    expect(response.json["abstentionReason"]).toBe("filtered_by_source");
    expect(response.json["stats"]["abstainReason"]).toBe("filtered_by_source");
  });

  test("the MCP recall tool accepts the same filters", async () => {
    const { server } = await seed();
    const response = await mcp(server, "cortex_recall", {
      query: QUERY,
      k: 10,
      embedderId: "test:fts-only",
      exclude_source_prefixes: [REPO_B],
    });
    expect(response.isError).toBe(false);
    const sources = itemSources(response.body);
    expect(sources.length).toBeGreaterThanOrEqual(1);
    expect(sources.some((uri) => uri.startsWith(REPO_B))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 6. GET /v1/stats
// ---------------------------------------------------------------------------

describe("GET /v1/stats", () => {
  const SCOPE_A = "scope:d4b-a";
  const SCOPE_B = "scope:d4b-b";

  async function seed(): Promise<Fixture & { a: string; b: string }> {
    const fixture = await setup();
    const a = fixture.engine.createScope(
      { id: SCOPE_A, name: "d4b a", kind: "team" },
      fixture.signer,
    ).id;
    const b = fixture.engine.createScope(
      { id: SCOPE_B, name: "d4b b", kind: "team" },
      fixture.signer,
    ).id;
    await record(fixture.engine, fixture.signer, a, "stats scope a one.", "repo://d4b/stats/a1.md");
    await record(fixture.engine, fixture.signer, a, "stats scope a two.", "repo://d4b/stats/a2.md");
    await record(fixture.engine, fixture.signer, b, "stats scope b one.", "repo://d4b/stats/b1.md");
    return { ...fixture, a, b };
  }

  test("single scope reports that scope only", async () => {
    const { server, a } = await seed();
    const response = await call(server, "GET", `/v1/stats?scope=${encodeURIComponent(a)}`);
    expect(response.status).toBe(200);
    expect(response.json["success"]).toBe(true);
    expect(response.json["scopesQueried"]).toEqual([a]);
    expect(response.json["store"]).toMatchObject({
      scopes: 1,
      evidence: 2,
      evidenceActive: 2,
      beliefs: 0,
      tombstones: 0,
    });
    expect(response.json["store"]["factsCount"]).toBe(2);
    expect(response.json["jobs"]).toMatchObject({ busy: false, running: [], recent: [] });
    const byScope = response.json["byScope"] as Json[];
    expect(byScope.length).toBe(1);
    const firstScope = byScope[0] as Json;
    expect(firstScope["scopeId"]).toBe(a);
    expect(firstScope["evidence"]).toBe(2);
    expect((response.json["bySourcePrefix"] as Json[]).length).toBe(2);
  });

  test("multi-scope sums both scopes and validates every id", async () => {
    const { server, a, b } = await seed();
    const response = await call(
      server,
      "GET",
      `/v1/stats?scopes=${encodeURIComponent(`${a},${b}`)}`,
    );
    expect(response.status).toBe(200);
    expect(response.json["scopesQueried"]).toEqual([a, b]);
    expect(response.json["store"]["evidence"]).toBe(3);
    expect((response.json["byScope"] as Json[]).length).toBe(2);

    const unknown = await call(server, "GET", "/v1/stats?scope=scope:d4b-missing");
    expect(unknown.status).toBe(404);
  });

  test("a scoped key is clipped to its allowlist", async () => {
    const { server, engine, a, b } = await seed();
    const key = keyFor(engine, "d4b-stats", [a], "read");
    const clipped = await call(server, "GET", "/v1/stats", undefined, key);
    expect(clipped.status).toBe(200);
    expect(clipped.json["scopesQueried"]).toEqual([a]);
    expect(clipped.json["store"]["evidence"]).toBe(2);

    const forbidden = await call(server, "GET", `/v1/stats?scope=${encodeURIComponent(b)}`, undefined, key);
    expect(forbidden.status).toBe(403);
    expect(forbidden.json["code"]).toBe("scope_forbidden");

    const mixed = await call(
      server,
      "GET",
      `/v1/stats?scopes=${encodeURIComponent(`${a},${b}`)}`,
      undefined,
      key,
    );
    expect(mixed.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// 7. D6 finding #2 — legacy graph beliefId cross-scope leak
// ---------------------------------------------------------------------------

describe("legacy GET /v1/graph beliefId scope guard", () => {
  test("a belief from another scope fails closed with 403 scope_violation", async () => {
    const { engine, signer, server } = await setup();
    const scopeA = engine.createScope({ id: "scope:d4b-graph-a", name: "a", kind: "team" }, signer).id;
    const scopeB = engine.createScope({ id: "scope:d4b-graph-b", name: "b", kind: "team" }, signer).id;
    const evidence = await record(
      engine,
      signer,
      scopeB,
      "graph guard belief evidence.",
      "repo://d4b/graph/b.md",
    );
    const belief = await engine.assertBelief(
      {
        scopeId: scopeB,
        kind: "fact",
        claimKey: "d4b.graph.guard",
        content: "Graph guard belief lives in scope b.",
        derivedFrom: [evidence],
      },
      signer,
    );

    const leaked = await call(
      server,
      "GET",
      `/v1/graph?scope=${encodeURIComponent(scopeA)}&beliefId=${encodeURIComponent(belief.id)}`,
    );
    expect(leaked.status).toBe(403);
    expect(leaked.json["code"]).toBe("scope_violation");

    // Same scope still answers the historical `why` payload.
    const own = await call(
      server,
      "GET",
      `/v1/graph?scope=${encodeURIComponent(scopeB)}&beliefId=${encodeURIComponent(belief.id)}`,
    );
    expect(own.status).toBe(200);
    expect(own.json["success"]).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 8. `/health.jobs` clipping for a scoped key
// ---------------------------------------------------------------------------

describe("/health jobs clipping", () => {
  const CLIP_A = "scope:clip-a";
  const CLIP_B = "scope:clip-b";
  const CLIP_PREFIX = "repo://d4b/clip/";

  test("a read key sees only its own scopes' jobs and cannot read a foreign job", async () => {
    const { engine, signer, server } = await setup();
    const clipA = engine.createScope({ id: CLIP_A, name: "clip a", kind: "team" }, signer).id;
    const clipB = engine.createScope({ id: CLIP_B, name: "clip b", kind: "team" }, signer).id;
    await recordBulk(engine, signer, clipB, CLIP_PREFIX, 300);

    const started = await call(server, "POST", "/v1/forget/by-source", {
      scope: clipB,
      sourcePrefix: CLIP_PREFIX,
      reason: "d4b clipping proof",
      async: true,
    });
    expect(started.status).toBe(202);
    const jobId = String(started.json["jobId"]);

    // An open/admin caller sees the running job and a busy daemon.
    const open = await call(server, "GET", "/health");
    expect(open.json["jobs"]["busy"]).toBe(true);
    const openRunning = open.json["jobs"]["running"] as Json[];
    expect(
      openRunning.some((entry) => entry.scopeId === clipB && entry.kind === "forget"),
    ).toBe(true);

    // A read key scoped only to clip-a sees an idle daemon and no jobs.
    const readKey = keyFor(engine, "d4b-clip-read", [clipA], "read");
    const clipped = await call(server, "GET", "/health", undefined, readKey);
    expect(clipped.status).toBe(200);
    expect(clipped.json["jobs"]["busy"]).toBe(false);
    expect(clipped.json["jobs"]["running"]).toEqual([]);
    expect(clipped.json["jobs"]["queued"]).toBe(0);

    // …and cannot read clip-b's job status at all.
    const denied = await call(
      server,
      "GET",
      `/v1/forget/status?jobId=${encodeURIComponent(jobId)}`,
      undefined,
      readKey,
    );
    expect(denied.status).toBe(403);
    expect(denied.json["code"]).toBe("scope_forbidden");

    // An all-scope admin key still sees the very same job.
    const adminKey = keyFor(engine, "d4b-clip-admin", ["*"], "admin");
    const admin = await call(server, "GET", "/health", undefined, adminKey);
    expect(admin.status).toBe(200);
    expect(admin.json["jobs"]["busy"]).toBe(true);
    expect(
      (admin.json["jobs"]["running"] as Json[]).some((entry) => entry.scopeId === clipB),
    ).toBe(true);

    // Stop the run so teardown never races a chunk commit.
    const aborted = await call(server, "POST", "/v1/forget/abort", { jobId }, adminKey);
    expect(aborted.status).toBe(200);
  });
});
