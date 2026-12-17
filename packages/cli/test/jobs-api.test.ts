/**
 * Wave 46 — unified `GET /v1/jobs` and `GET /v1/jobs/:id` surface.
 *
 * Real `createCortexHttpServer` over SQLite (no external network) pins:
 *
 *  - the root descriptor advertises both routes and `requiredRoleForHttp`
 *    explicitly maps them to `read`;
 *  - `GET /v1/jobs` lists durable rows newest-first, validates `kind`/`status`
 *    with `400`, clamps pagination, reports exact `total`/`hasMore`, and never
 *    leaks raw `request_json` (secrets/headers);
 *  - live in-memory progress is merged onto durable rows (deduplicated by
 *    `jobId`), so a running job shows fresh progress and a post-restart orphan
 *    shows `interrupted`;
 *  - `GET /v1/jobs/:id` returns live or durable detail, and a scoped API key
 *    gets `403 scope_forbidden` for an unauthorized explicit scope and
 *    `404 not_found` for another scope's job id (no existence leak);
 *  - `cortex jobs [list|get]` drives the same HTTP API with `--url`, filters
 *    and `--json`.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  ApiKeyStore,
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { requiredRoleForHttp } from "../src/auth.ts";
import { DAEMON_JOB_INTERRUPTED_ERROR, DaemonJobStore } from "../src/daemon-jobs.ts";
import {
  createCortexHttpServer,
  runCli,
  type CliRunResult,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const SCOPE_A = "scope:jobs-a";
const SCOPE_B = "scope:jobs-b";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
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

function tempDir(prefix = "cortex-jobs-api-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
  signer: PrincipalKeypair;
}

async function startServer(
  engine: CortexEngine = new CortexEngine(),
  options: CortexHttpOptions = {},
): Promise<Runtime> {
  engines.push(engine);
  const signer = generateKeypair("human:jobs-api-test", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir: tempDir(),
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url, signer };
}

async function call(
  url: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json; text: string }> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { ...headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${url}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    json: text.trim().length > 0 ? (JSON.parse(text) as Json) : {},
    text,
  };
}

function seedScopes(engine: CortexEngine, signer: PrincipalKeypair): void {
  engine.createScope({ id: SCOPE_A, name: "Jobs A", kind: "team" }, signer);
  engine.createScope({ id: SCOPE_B, name: "Jobs B", kind: "team" }, signer);
}

function seedJob(
  store: DaemonJobStore,
  input: {
    id: string;
    kind: "ingest" | "enrich" | "reembed" | "forget";
    scopeId: string;
    status?: "queued" | "running" | "completed" | "failed" | "aborted" | "interrupted";
    createdAt: number;
    progress?: unknown;
    result?: unknown;
    error?: string | null;
    request?: unknown;
  },
): void {
  store.create({
    id: input.id,
    kind: input.kind,
    scopeId: input.scopeId,
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
    ...(input.progress !== undefined ? { progress: input.progress } : {}),
    ...(input.result !== undefined ? { result: input.result } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
    ...(input.request !== undefined ? { request: input.request } : {}),
  });
}

function seedStandardJobs(engine: CortexEngine): void {
  const store = new DaemonJobStore(engine.db, { owner: "seed-boot", pid: 4242 });
  seedJob(store, {
    id: "job-a-1",
    kind: "ingest",
    scopeId: SCOPE_A,
    status: "completed",
    createdAt: 1_000,
    progress: { processedFiles: 1, totalFiles: 1 },
    result: { evidenceCount: 1 },
    request: { authorization: "Bearer SECRET-TOKEN-VALUE", headers: { "x-api-key": "secret" } },
  });
  seedJob(store, {
    id: "job-a-2",
    kind: "enrich",
    scopeId: SCOPE_A,
    status: "failed",
    createdAt: 2_000,
    error: "provider exploded",
    request: { mode: "full", apiKey: "SECRET-TOKEN-VALUE" },
  });
  seedJob(store, {
    id: "job-a-3",
    kind: "reembed",
    scopeId: SCOPE_A,
    status: "aborted",
    createdAt: 3_000,
  });
  seedJob(store, {
    id: "job-a-4",
    kind: "forget",
    scopeId: SCOPE_A,
    status: "completed",
    createdAt: 4_000,
    result: { evidenceIds: ["ev_1"] },
  });
  seedJob(store, {
    id: "job-a-5",
    kind: "ingest",
    scopeId: SCOPE_A,
    status: "completed",
    createdAt: 5_000,
  });
  seedJob(store, {
    id: "job-b-1",
    kind: "ingest",
    scopeId: SCOPE_B,
    status: "completed",
    createdAt: 6_000,
  });
}

function parseJson(result: CliRunResult): Json {
  const line = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .pop();
  if (!line) throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr}`);
  return JSON.parse(line) as Json;
}

async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 4_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("unified jobs surface — descriptor and roles", () => {
  test("root route descriptor and auth role mapping include /v1/jobs", async () => {
    const runtime = await startServer();
    const root = await call(runtime.url, "GET", "/");
    expect(root.status).toBe(200);
    expect(root.json.routes).toContain("GET /v1/jobs");
    expect(root.json.routes).toContain("GET /v1/jobs/:id");
    expect(requiredRoleForHttp("GET", "/v1/jobs")).toBe("read");
    expect(requiredRoleForHttp("HEAD", "/v1/jobs")).toBe("read");
    expect(requiredRoleForHttp("GET", "/v1/jobs/job_123")).toBe("read");
  });
});

describe("GET /v1/jobs — list, filters, pagination, validation", () => {
  test("lists durable jobs newest-first without leaking request secrets", async () => {
    const runtime = await startServer();
    seedScopes(runtime.engine, runtime.signer);
    seedStandardJobs(runtime.engine);

    const response = await call(runtime.url, "GET", "/v1/jobs");
    expect(response.status).toBe(200);
    expect(response.json.success).toBe(true);
    expect(response.json.limit).toBe(20);
    expect(response.json.offset).toBe(0);
    expect(response.json.total).toBe(6);
    expect(response.json.hasMore).toBe(false);
    const jobs = response.json.jobs as Json[];
    expect(jobs.map((job) => job.jobId)).toEqual([
      "job-b-1",
      "job-a-5",
      "job-a-4",
      "job-a-3",
      "job-a-2",
      "job-a-1",
    ]);
    for (const job of jobs) {
      expect(job.durable).toBe(true);
      expect(job.live).toBe(false);
      expect("request" in job).toBe(false);
      expect(typeof job.createdAt).toBe("number");
      expect(typeof job.kind).toBe("string");
      expect(typeof job.status).toBe("string");
    }
    expect(response.text).not.toContain("SECRET-TOKEN-VALUE");
    expect(response.text).not.toContain("x-api-key");
  });

  test("filters by kind, status and scopeId/scope_id", async () => {
    const runtime = await startServer();
    seedScopes(runtime.engine, runtime.signer);
    seedStandardJobs(runtime.engine);

    const enrich = await call(runtime.url, "GET", "/v1/jobs?kind=enrich");
    expect(enrich.status).toBe(200);
    expect((enrich.json.jobs as Json[]).map((job) => job.jobId)).toEqual(["job-a-2"]);
    expect(enrich.json.total).toBe(1);

    const failed = await call(runtime.url, "GET", "/v1/jobs?status=failed");
    expect(failed.status).toBe(200);
    expect((failed.json.jobs as Json[]).map((job) => job.jobId)).toEqual(["job-a-2"]);

    const scoped = await call(runtime.url, "GET", `/v1/jobs?scopeId=${SCOPE_A}`);
    expect(scoped.status).toBe(200);
    expect(scoped.json.total).toBe(5);
    expect((scoped.json.jobs as Json[]).every((job) => job.scopeId === SCOPE_A)).toBe(true);

    const alias = await call(runtime.url, "GET", `/v1/jobs?scope_id=${SCOPE_B}`);
    expect(alias.status).toBe(200);
    expect((alias.json.jobs as Json[]).map((job) => job.jobId)).toEqual(["job-b-1"]);

    const combined = await call(
      runtime.url,
      "GET",
      `/v1/jobs?kind=ingest&scopeId=${SCOPE_A}`,
    );
    expect(combined.status).toBe(200);
    expect((combined.json.jobs as Json[]).map((job) => job.jobId)).toEqual([
      "job-a-5",
      "job-a-1",
    ]);
  });

  test("paginates with limit/offset and reports hasMore", async () => {
    const runtime = await startServer();
    seedScopes(runtime.engine, runtime.signer);
    seedStandardJobs(runtime.engine);

    const first = await call(runtime.url, "GET", "/v1/jobs?limit=2&offset=0");
    expect(first.status).toBe(200);
    expect(first.json.limit).toBe(2);
    expect(first.json.offset).toBe(0);
    expect(first.json.total).toBe(6);
    expect(first.json.hasMore).toBe(true);
    expect((first.json.jobs as Json[]).map((job) => job.jobId)).toEqual(["job-b-1", "job-a-5"]);

    const last = await call(runtime.url, "GET", "/v1/jobs?limit=2&offset=4");
    expect(last.status).toBe(200);
    expect(last.json.hasMore).toBe(false);
    expect((last.json.jobs as Json[]).map((job) => job.jobId)).toEqual(["job-a-2", "job-a-1"]);

    const past = await call(runtime.url, "GET", "/v1/jobs?limit=2&offset=6");
    expect(past.status).toBe(200);
    expect(past.json.jobs).toEqual([]);
    expect(past.json.hasMore).toBe(false);

    // Clamping: limit 1..200, offset >= 0.
    const clampedLow = await call(runtime.url, "GET", "/v1/jobs?limit=0&offset=-5");
    expect(clampedLow.json.limit).toBe(1);
    expect(clampedLow.json.offset).toBe(0);
    expect((clampedLow.json.jobs as Json[]).length).toBe(1);
    const clampedHigh = await call(runtime.url, "GET", "/v1/jobs?limit=9999");
    expect(clampedHigh.json.limit).toBe(200);
  });

  test("rejects invalid kind and status with 400 invalid_request", async () => {
    const runtime = await startServer();
    const badKind = await call(runtime.url, "GET", "/v1/jobs?kind=teleport");
    expect(badKind.status).toBe(400);
    expect(badKind.json.code).toBe("invalid_request");
    const badStatus = await call(runtime.url, "GET", "/v1/jobs?status=exploded");
    expect(badStatus.status).toBe(400);
    expect(badStatus.json.code).toBe("invalid_request");
  });
});

describe("GET /v1/jobs/:id — detail and restart orphans", () => {
  test("returns durable detail without request_json secrets, 404 for unknown", async () => {
    const runtime = await startServer();
    seedScopes(runtime.engine, runtime.signer);
    seedStandardJobs(runtime.engine);

    const detail = await call(runtime.url, "GET", "/v1/jobs/job-a-2");
    expect(detail.status).toBe(200);
    expect(detail.json.success).toBe(true);
    const job = detail.json.job as Json;
    expect(job.jobId).toBe("job-a-2");
    expect(job.kind).toBe("enrich");
    expect(job.status).toBe("failed");
    expect(job.scopeId).toBe(SCOPE_A);
    expect(job.error).toBe("provider exploded");
    expect(job.durable).toBe(true);
    expect(job.live).toBe(false);
    expect("request" in job).toBe(false);
    expect(detail.text).not.toContain("SECRET-TOKEN-VALUE");

    const missing = await call(runtime.url, "GET", "/v1/jobs/job_missing");
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe("not_found");
  });

  test("marks another boot's unfinished job interrupted across a restart", async () => {
    const engine = new CortexEngine();
    // Seed the previous boot's row BEFORE the server constructs its ledger:
    // construction runs recoverOrphans() once, exactly like a daemon restart.
    const store = new DaemonJobStore(engine.db, { owner: "previous-boot", pid: 777 });
    seedJob(store, {
      id: "job-orphan",
      kind: "enrich",
      scopeId: SCOPE_A,
      status: "running",
      createdAt: 7_000,
      progress: { batchIndexReached: 3, batchesCompleted: 2 },
    });
    const runtime = await startServer(engine);
    seedScopes(runtime.engine, runtime.signer);

    const list = await call(runtime.url, "GET", "/v1/jobs?status=interrupted");
    expect(list.status).toBe(200);
    expect(list.json.total).toBe(1);
    const job = (list.json.jobs as Json[])[0] as Json;
    expect(job.jobId).toBe("job-orphan");
    expect(job.status).toBe("interrupted");
    expect(job.lastStatus).toBe("interrupted");
    expect(job.error).toBe(DAEMON_JOB_INTERRUPTED_ERROR);
    expect(typeof job.finishedAt).toBe("number");
    expect(job.durable).toBe(true);

    const detail = await call(runtime.url, "GET", "/v1/jobs/job-orphan");
    expect(detail.status).toBe(200);
    expect((detail.json.job as Json).status).toBe("interrupted");
  });
});

describe("GET /v1/jobs — scoped API-key isolation", () => {
  test("clips unscoped lists in SQL and rejects unauthorized explicit scopes with 403", async () => {
    const runtime = await startServer();
    seedScopes(runtime.engine, runtime.signer);
    seedStandardJobs(runtime.engine);
    const created = new ApiKeyStore(runtime.engine.db).create({
      name: "jobs-reader-a",
      role: "read",
      scopes: [SCOPE_A],
    });
    const headers = { "x-api-key": created.key };

    const list = await call(runtime.url, "GET", "/v1/jobs", undefined, headers);
    expect(list.status).toBe(200);
    expect(list.json.total).toBe(5);
    expect((list.json.jobs as Json[]).every((job) => job.scopeId === SCOPE_A)).toBe(true);
    expect((list.json.jobs as Json[]).some((job) => job.jobId === "job-b-1")).toBe(false);

    const ownScope = await call(
      runtime.url,
      "GET",
      `/v1/jobs?scopeId=${SCOPE_A}`,
      undefined,
      headers,
    );
    expect(ownScope.status).toBe(200);
    expect(ownScope.json.total).toBe(5);
    expect((ownScope.json.jobs as Json[]).every((job) => job.scopeId === SCOPE_A)).toBe(true);

    // An explicit foreign scope is 403 scope_forbidden (even if it had no jobs).
    const foreignByCamel = await call(
      runtime.url,
      "GET",
      `/v1/jobs?scopeId=${SCOPE_B}`,
      undefined,
      headers,
    );
    expect(foreignByCamel.status).toBe(403);
    expect(foreignByCamel.json.code).toBe("scope_forbidden");

    const foreignBySnake = await call(
      runtime.url,
      "GET",
      `/v1/jobs?scope_id=${SCOPE_B}`,
      undefined,
      headers,
    );
    expect(foreignBySnake.status).toBe(403);
    expect(foreignBySnake.json.code).toBe("scope_forbidden");

    const foreignFilter = await call(
      runtime.url,
      "GET",
      `/v1/jobs?kind=ingest&scopeId=${SCOPE_B}`,
      undefined,
      headers,
    );
    expect(foreignFilter.status).toBe(403);
    expect(foreignFilter.json.code).toBe("scope_forbidden");
  });

  test("returns 404 not_found for another scope's job id, never scope_forbidden", async () => {
    const runtime = await startServer();
    seedScopes(runtime.engine, runtime.signer);
    seedStandardJobs(runtime.engine);
    const created = new ApiKeyStore(runtime.engine.db).create({
      name: "jobs-reader-a",
      role: "read",
      scopes: [SCOPE_A],
    });
    const headers = { "x-api-key": created.key };

    const own = await call(runtime.url, "GET", "/v1/jobs/job-a-1", undefined, headers);
    expect(own.status).toBe(200);
    expect((own.json.job as Json).jobId).toBe("job-a-1");

    const foreign = await call(runtime.url, "GET", "/v1/jobs/job-b-1", undefined, headers);
    expect(foreign.status).toBe(404);
    expect(foreign.json.code).toBe("not_found");
    expect(foreign.json.error).toBe("unknown job job-b-1");

    const missing = await call(runtime.url, "GET", "/v1/jobs/job_nope", undefined, headers);
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe("not_found");
    expect(missing.json.error).toBe("unknown job job_nope");
  });
});

describe("GET /v1/jobs — live progress merge", () => {
  test("merges fresh live progress onto the durable row without duplicates", async () => {
    const base = new DeterministicMultilingualEmbedder();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const embedder: Embedder = {
      id: base.id,
      dim: base.dim,
      embed: async (text: string) => {
        if (blocked) await gate;
        return base.embed(text);
      },
      embedBatch: async (texts: string[]) => {
        if (blocked) await gate;
        return base.embedBatch(texts);
      },
    };
    const runtime = await startServer(new CortexEngine({ embedder }));
    blocked = true;

    const started = await call(runtime.url, "POST", "/v1/ingest/batch", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      files: [{ name: "live.md", text: "Live job merge document." }],
    });
    expect(started.status).toBe(202);
    const jobId = started.json.jobId as string;
    expect(typeof jobId).toBe("string");

    const live = await waitFor(async () => {
      const response = await call(runtime.url, "GET", "/v1/jobs?kind=ingest");
      if (response.status !== 200) return undefined;
      const jobs = response.json.jobs as Json[];
      const match = jobs.find((job) => job.jobId === jobId);
      if (!match) return undefined;
      if (match.live !== true) return undefined;
      return { response, match, jobs };
    }, "live ingest job in GET /v1/jobs");
    expect(live.match.live).toBe(true);
    expect(live.match.status === "running" || live.match.status === "queued").toBe(true);
    expect(live.match.kind).toBe("ingest");
    expect(live.match.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(live.match.progress).toBeTruthy();
    expect((live.match.progress as Json).totalFiles).toBe(1);
    // Deduplicated: one entry per jobId.
    expect(live.jobs.filter((job) => job.jobId === jobId)).toHaveLength(1);
    expect(live.match.durable).toBe(true);

    const detail = await call(runtime.url, "GET", `/v1/jobs/${encodeURIComponent(jobId)}`);
    expect(detail.status).toBe(200);
    const detailJob = detail.json.job as Json;
    expect(detailJob.jobId).toBe(jobId);
    expect(detailJob.live).toBe(true);
    expect(detailJob.progress).toBeTruthy();

    release();
    const completed = await waitFor(async () => {
      const response = await call(runtime.url, "GET", `/v1/jobs/${encodeURIComponent(jobId)}`);
      if (response.status !== 200) return undefined;
      const job = response.json.job as Json;
      if (job.status !== "completed" && job.status !== "failed") return undefined;
      return job;
    }, "ingest job to complete");
    expect(completed.status).toBe("completed");
    blocked = false;
  });
});

describe("cortex jobs CLI", () => {
  test("lists, filters and gets jobs over HTTP with --url and --json", async () => {
    const runtime = await startServer();
    seedScopes(runtime.engine, runtime.signer);
    seedStandardJobs(runtime.engine);

    const listed = await runCli(["jobs", "--url", runtime.url, "--json"], { env: {} });
    expect(listed.exitCode).toBe(0);
    const listData = parseJson(listed);
    expect(listData.command).toBe("jobs");
    expect(listData.action).toBe("list");
    expect(listData.success).toBe(true);
    expect(listData.total).toBe(6);
    expect((listData.jobs as Json[]).map((job) => job.jobId)).toEqual([
      "job-b-1",
      "job-a-5",
      "job-a-4",
      "job-a-3",
      "job-a-2",
      "job-a-1",
    ]);

    const filtered = await runCli(
      [
        "jobs",
        "list",
        "--url",
        runtime.url,
        "--kind",
        "enrich",
        "--status",
        "failed",
        "--scope",
        SCOPE_A,
        "--limit",
        "1",
        "--offset",
        "0",
        "--json",
      ],
      { env: {} },
    );
    expect(filtered.exitCode).toBe(0);
    const filteredData = parseJson(filtered);
    expect(filteredData.total).toBe(1);
    expect((filteredData.jobs as Json[]).map((job) => job.jobId)).toEqual(["job-a-2"]);
    expect(filteredData.limit).toBe(1);

    const detail = await runCli(["jobs", "get", "job-a-2", "--url", runtime.url, "--json"], {
      env: {},
    });
    expect(detail.exitCode).toBe(0);
    const detailData = parseJson(detail);
    expect(detailData.action).toBe("get");
    expect((detailData.job as Json).jobId).toBe("job-a-2");
    expect((detailData.job as Json).status).toBe("failed");

    const human = await runCli(["jobs", "list", "--url", runtime.url], { env: {} });
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("job-a-2");

    const missing = await runCli(["jobs", "get", "job_nope", "--url", runtime.url, "--json"], {
      env: {},
    });
    expect(missing.exitCode).toBe(1);
    const missingData = parseJson(missing);
    expect(missingData.success).toBe(false);

    const invalidKind = await runCli(
      ["jobs", "--url", runtime.url, "--kind", "bogus", "--json"],
      { env: {} },
    );
    expect(invalidKind.exitCode).toBe(1);
    const invalidData = parseJson(invalidKind);
    expect(invalidData.success).toBe(false);
  });
});
