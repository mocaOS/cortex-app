/**
 * Wave 11: bulk ingest routes (`/v1/ingest/*`).
 *
 * Real `createCortexHttpServer` over an in-memory engine: multipart browser
 * upload, allowlisted server-side directory ingest, and a 1,614-file run that
 * must finish well under a minute.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  createCortexHttpServer,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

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

function tempDir(prefix = "cortex-ingest-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Runtime {
  engine: CortexEngine;
  server: CortexHttpServer;
  url: string;
}

async function startServer(ingestDirs: string[] = []): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:ingest-test", "human");
  engine.registerPrincipal(signer);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    ingestDirs,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, server, url: info.url };
}

async function waitForJob(
  base: string,
  jobId: string,
  timeoutMs = 60_000,
): Promise<Json> {
  const deadline = Date.now() + timeoutMs;
  let last: Json = {};
  while (Date.now() < deadline) {
    const response = await fetch(
      `${base}/v1/ingest/status?jobId=${encodeURIComponent(jobId)}`,
    );
    last = (await response.json()) as Json;
    if (last.status === "completed" || last.status === "failed") return last;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`ingest job ${jobId} did not finish: ${JSON.stringify(last)}`);
}

async function call(base: string, method: string, path: string, body?: unknown): Promise<Json> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return (text ? JSON.parse(text) : {}) as Json;
}

describe("POST /v1/ingest/batch", () => {
  test("ingests mixed-format multipart files and serves live status", async () => {
    const runtime = await startServer();
    const form = new FormData();
    form.append(
      "files",
      new File(
        ["# Zephyrquartz Runbook\n\nZephyrquartz failover takes four minutes in Frankfurt."],
        "runbook.md",
        { type: "text/markdown" },
      ),
    );
    form.append(
      "files",
      new File(
        ["<html><body><h1>Zephyrquartz overview</h1><p>Zephyrquartz owns the depot.</p></body></html>"],
        "overview.html",
        { type: "text/html" },
      ),
    );
    form.append(
      "files",
      new File(["site,owner\nZephyrquartz,Rene\n"], "owners.csv", { type: "text/csv" }),
    );
    form.append(
      "files",
      new File(["Zephyrquartz plain text notes."], "notes.txt", { type: "text/plain" }),
    );
    form.append(
      "files",
      new File(['{"system":"Zephyrquartz","rto":"4m"}'], "system.json", {
        type: "application/json",
      }),
    );
    form.append("scopeId", DEFAULT_PRIVATE_SCOPE_ID);

    const response = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      body: form,
    });
    expect(response.status).toBe(202);
    const accepted = (await response.json()) as Json;
    expect(accepted.success).toBe(true);
    expect(accepted.accepted).toBe(5);
    expect(typeof accepted.jobId).toBe("string");
    expect(accepted.bytes).toBeGreaterThan(0);

    const job = await waitForJob(runtime.url, accepted.jobId as string);
    expect(job.status).toBe("completed");
    expect(job.processedFiles).toBe(5);
    expect(job.failedFiles).toBe(0);
    expect(job.evidenceCount).toBeGreaterThanOrEqual(5);
    // Ingest promotes the Auto-KG head into the visible graph in the same job.
    expect(job.graphEntities).toBeGreaterThan(0);
    expect(job.graphRelations).toBeGreaterThanOrEqual(0);
    expect(job.graphBuildError).toBeUndefined();
    const graph = await call(
      runtime.url,
      "GET",
      `/v1/graph?scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`,
    );
    expect((graph.stats as Json).entities).toBeGreaterThan(0);

    const jobs = await call(runtime.url, "GET", "/v1/ingest/jobs");
    expect(jobs.success).toBe(true);
    expect((jobs.jobs as Json[]).map((entry) => entry.id)).toContain(accepted.jobId);

    const recalled = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Zephyrquartz failover Frankfurt",
      k: 5,
    });
    expect(recalled.status).toBe("ok");
    expect(Array.isArray(recalled.items)).toBe(true);
    expect((recalled.items as Json[]).length).toBeGreaterThanOrEqual(1);
    expect(String(recalled.fencedContext)).toContain("Zephyrquartz");
  });

  test("accepts JSON base64 uploads and rejects oversized batches", async () => {
    const runtime = await startServer();
    const encoded = Buffer.from("# Base64 doc\n\nQuartzbeacon payload.", "utf8").toString(
      "base64",
    );
    const accepted = await call(runtime.url, "POST", "/v1/ingest/batch", {
      files: [{ name: "base64.md", contentBase64: encoded }],
    });
    expect(accepted.accepted).toBe(1);
    const job = await waitForJob(runtime.url, accepted.jobId as string);
    expect(job.status).toBe("completed");
    expect(job.evidenceCount).toBe(1);

    const tooMany = await fetch(`${runtime.url}/v1/ingest/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        files: Array.from({ length: 2_001 }, (_, index) => ({
          name: `f-${index}.md`,
          text: `doc ${index}`,
        })),
      }),
    });
    expect(tooMany.status).toBe(413);
  });
});

describe("POST /v1/ingest/dir", () => {
  test("recursively ingests an allowlisted directory", async () => {
    const root = tempDir();
    const nested = join(root, "nested");
    mkdirSync(nested);
    for (let index = 0; index < 8; index += 1) {
      writeFileSync(
        join(root, `doc-${index}.md`),
        `# Doc ${index}\n\nDiroctarine corpus entry ${index}.`,
        "utf8",
      );
    }
    for (let index = 0; index < 2; index += 1) {
      writeFileSync(
        join(nested, `deep-${index}.md`),
        `# Deep ${index}\n\nDiroctarine nested entry ${index}.`,
        "utf8",
      );
    }
    const runtime = await startServer([root]);
    const accepted = await call(runtime.url, "POST", "/v1/ingest/dir", {
      path: root,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    });
    expect(accepted.accepted).toBe(10);
    const job = await waitForJob(runtime.url, accepted.jobId as string);
    expect(job.status).toBe("completed");
    expect(job.processedFiles).toBe(10);
    expect(job.evidenceCount).toBe(10);
    expect(job.failedFiles).toBe(0);
  });

  test("forgets every chunk from one upload source without touching its neighbours", async () => {
    const runtime = await startServer();
    const accepted = await call(runtime.url, "POST", "/v1/ingest/batch", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      files: [
        { name: "drop.md", text: "# Dropdoc\nDropdoc should disappear from recall." },
        { name: "keep.md", text: "# Keepdoc\nKeepdoc must survive the cleanup." },
      ],
    });
    expect(accepted.accepted).toBe(2);
    const job = await waitForJob(runtime.url, accepted.jobId as string);
    expect(job.status).toBe("completed");

    const forgotten = await call(runtime.url, "POST", "/v1/forget/by-source", {
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      sourcePrefix: "upload://drop.md",
      reason: "test cleanup",
    });
    expect(forgotten.success).toBe(true);
    expect(forgotten.retracted).toBeGreaterThanOrEqual(1);
    expect(forgotten.failed).toBe(0);

    const kept = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Keepdoc must survive",
      k: 3,
    });
    expect(
      (kept.items as Json[]).some((item) => String(item.content).includes("Keepdoc")),
    ).toBe(true);

    const dropped = await call(runtime.url, "POST", "/v1/recall", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      query: "Dropdoc should disappear",
      k: 3,
    });
    expect(
      (dropped.items as Json[]).every((item) => !String(item.content).includes("Dropdoc")),
    ).toBe(true);
  });

  test("rejects paths outside the allowlist with 422", async () => {
    const runtime = await startServer([tempDir()]);
    const outside = tempDir("cortex-ingest-outside-");
    writeFileSync(join(outside, "x.md"), "# x\n\noutside", "utf8");
    const response = await fetch(`${runtime.url}/v1/ingest/dir`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: outside }),
    });
    expect(response.status).toBe(422);
  });

  test(
    "ingests a synthetic 1,614-file corpus well under 60s",
    async () => {
      const root = tempDir("cortex-ingest-1614-");
      for (let index = 0; index < 1_614; index += 1) {
        writeFileSync(
          join(root, `doc-${index}.md`),
          `# Bulk ${index}\n\nThousandwing bulk document number ${index}.`,
          "utf8",
        );
      }
      const runtime = await startServer([root]);
      const startedAt = Date.now();
      const accepted = await call(runtime.url, "POST", "/v1/ingest/dir", {
        path: root,
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      });
      expect(accepted.accepted).toBe(1_614);
      const job = await waitForJob(runtime.url, accepted.jobId as string, 60_000);
      const elapsed = Date.now() - startedAt;
      expect(job.status).toBe("completed");
      expect(job.processedFiles).toBe(1_614);
      expect(job.evidenceCount).toBe(1_614);
      expect(elapsed).toBeLessThan(60_000);
    },
    90_000,
  );
});
