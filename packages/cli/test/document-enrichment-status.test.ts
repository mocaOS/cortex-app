/**
 * Operator-facing Tier A–D ingestion status over the real HTTP router.
 *
 * Covers `/v1/documents` per-document enrichment fields and scope coverage,
 * the `enrichment`/`tier` filters, the additive `/v1/graph/core` stats, and the
 * targeted `/v1/enrich` request (`sourceUri` / `sourceUris`) with an injected
 * mock LLM client.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import type { CompilerLlmClient } from "@mocaos/cortex-worker";

import {
  createCortexHttpServer,
  type CortexHttpOptions,
  type CortexHttpServer,
} from "../src/index.ts";

type Json = Record<string, any>;

const engines: CortexEngine[] = [];
const servers: CortexHttpServer[] = [];
const dirs: string[] = [];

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

interface Runtime {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  url: string;
}

async function startServer(options: CortexHttpOptions = {}): Promise<Runtime> {
  const engine = new CortexEngine();
  engines.push(engine);
  const signer = generateKeypair("human:enrichment-status", "human");
  engine.registerPrincipal(signer);
  const dataDir = mkdtempSync(join(tmpdir(), "cortex-enrichment-status-"));
  dirs.push(dataDir);
  const server = createCortexHttpServer(engine, signer, {
    port: 0,
    host: "127.0.0.1",
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
    dataDir,
    reposDir: join(dataDir, "repos"),
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  return { engine, signer, url: info.url };
}

async function call(
  url: string,
  method: string,
  path: string,
  body?: Json,
): Promise<{ status: number; json: Json }> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    (init.headers as Record<string, string>)["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${url}${path}`, init);
  const text = await response.text();
  return { status: response.status, json: text.length > 0 ? (JSON.parse(text) as Json) : {} };
}

function docContent(label: string, index: number): string {
  return [
    `${label} research note ${index}.`,
    `The ${label} programme curates digital artwork and publishes collector guides,`,
    `organises themed exhibitions and documents every acquisition decision in detail.`,
  ].join(" ");
}

async function seed(
  runtime: Runtime,
  sourceUri: string,
  chunkCount: number,
  label: string,
): Promise<Array<{ id: string; contentHash: string }>> {
  const batch = await runtime.engine.recordEvidenceBatch(
    Array.from({ length: chunkCount }, (_, index) => ({
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      content: docContent(label, index),
      sourceUri,
      sourceClass: "test",
      assertedBy: runtime.signer.principalId,
    })),
    runtime.signer,
  );
  return batch.records.map((record) => ({ id: record.id, contentHash: record.contentHash }));
}

function markEnriched(
  runtime: Runtime,
  records: ReadonlyArray<{ id: string; contentHash: string }>,
): void {
  for (const record of records) {
    runtime.engine.enrichmentStore.markEvidenceEnriched({
      evidenceId: record.id,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      contentHash: record.contentHash,
      modelId: "mock/status-model",
      entitiesExtracted: 0,
      relationsExtracted: 0,
      beliefsExtracted: 0,
      now: 1_700_000_000_000,
    });
  }
}

const scopeQuery = `scope=${encodeURIComponent(DEFAULT_PRIVATE_SCOPE_ID)}`;

describe("GET /v1/documents enrichment coverage", () => {
  test("returns per-document status and scope-wide coverage", async () => {
    const runtime = await startServer();
    const basic = await seed(runtime, "upload://status/basic.md", 1, "Basic");
    const enriched = await seed(runtime, "upload://status/done.md", 2, "Done");
    markEnriched(runtime, enriched);
    expect(basic.length).toBe(1);

    const listed = await call(runtime.url, "GET", `/v1/documents?${scopeQuery}`);
    expect(listed.status).toBe(200);
    expect(listed.json.success).toBe(true);
    expect(listed.json.total).toBe(2);

    const done = (listed.json.documents as Json[]).find(
      (doc) => doc.sourceUri === "upload://status/done.md",
    );
    expect(done?.enrichmentStatus).toBe("tier_d");
    expect(done?.enrichedChunks).toBe(2);
    expect(done?.embeddedChunks).toBe(0);
    expect(done?.enrichmentModel).toBe("mock/status-model");
    expect(done?.lastEnrichedAt).toBe(1_700_000_000_000);

    const untouched = (listed.json.documents as Json[]).find(
      (doc) => doc.sourceUri === "upload://status/basic.md",
    );
    expect(untouched?.enrichmentStatus).toBe("basic");
    expect(untouched?.enrichedChunks).toBe(0);

    const coverage = listed.json.coverage as Json;
    expect(coverage.totalDocuments).toBe(2);
    expect(coverage.tierDDocuments).toBe(1);
    expect(coverage.basicDocuments).toBe(1);
    expect(coverage.unenrichedDocuments).toBe(1);
    expect(coverage.totalChunks).toBe(3);
    expect(coverage.enrichedChunks).toBe(2);
    expect(coverage.unenrichedChunks).toBe(1);
    expect(coverage.graphComplete).toBe(false);
  });

  test("the enrichment and tier filters select exact subsets", async () => {
    const runtime = await startServer();
    await seed(runtime, "upload://filter/basic.md", 1, "Basic");
    const done = await seed(runtime, "upload://filter/done.md", 1, "Done");
    markEnriched(runtime, done);

    const unenriched = await call(
      runtime.url,
      "GET",
      `/v1/documents?${scopeQuery}&enrichment=unenriched`,
    );
    expect(unenriched.status).toBe(200);
    expect(unenriched.json.total).toBe(1);
    expect((unenriched.json.documents as Json[]).map((doc) => doc.sourceUri)).toEqual([
      "upload://filter/basic.md",
    ]);
    // Coverage stays scope-wide even when the page is filtered.
    expect((unenriched.json.coverage as Json).totalDocuments).toBe(2);
    expect((unenriched.json.coverage as Json).tierDDocuments).toBe(1);

    const tierD = await call(runtime.url, "GET", `/v1/documents?${scopeQuery}&enrichment=tier_d`);
    expect(tierD.json.total).toBe(1);
    expect((tierD.json.documents as Json[]).map((doc) => doc.sourceUri)).toEqual([
      "upload://filter/done.md",
    ]);

    const tierAlias = await call(runtime.url, "GET", `/v1/documents?${scopeQuery}&tier=tier_d`);
    expect(tierAlias.json.total).toBe(1);
    expect((tierAlias.json.documents as Json[])[0]?.enrichmentStatus).toBe("tier_d");

    const all = await call(runtime.url, "GET", `/v1/documents?${scopeQuery}&enrichment=all`);
    expect(all.json.total).toBe(2);
  });
});

describe("GET /v1/graph/core enrichment stats", () => {
  test("exposes enriched/unenriched document and evidence counts", async () => {
    const runtime = await startServer();
    await seed(runtime, "upload://core/basic.md", 2, "Basic");
    const done = await seed(runtime, "upload://core/done.md", 1, "Done");
    markEnriched(runtime, done);

    const core = await call(runtime.url, "GET", `/v1/graph/core?${scopeQuery}`);
    expect(core.status).toBe(200);
    const stats = core.json.stats as Json;
    expect(stats.enrichedEvidence).toBe(1);
    expect(stats.unenrichedEvidence).toBe(2);
    expect(stats.embeddedEvidence).toBe(0);
    expect(stats.enrichedDocuments).toBe(1);
    expect(stats.unenrichedDocuments).toBe(1);
    expect(stats.graphComplete).toBe(false);
  });
});

describe("POST /v1/enrich targeted requests", () => {
  test("returns 503 llm_ingestion_not_configured when no LLM is wired", async () => {
    const runtime = await startServer();
    await seed(runtime, "upload://target/basic.md", 1, "Basic");

    const response = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourceUris: ["upload://target/basic.md"],
    });
    expect(response.status).toBe(503);
    expect(response.json.code).toBe("llm_ingestion_not_configured");
  });

  test("enriches only the requested sourceUris with a mock LLM client", async () => {
    const calls: string[] = [];
    const mockLlm: CompilerLlmClient = {
      model: "mock-targeted-v1",
      endpointLabel: "mock://targeted",
      async completeJson(_systemPrompt, userPrompt) {
        calls.push(userPrompt);
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 10, outputTokens: 2 },
        };
      },
    };
    const runtime = await startServer({ compilerLlm: mockLlm });
    const target = await seed(runtime, "upload://target/picked.md", 2, "Picked");
    await seed(runtime, "upload://target/ignored.md", 2, "Ignored");

    const started = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourceUri: "upload://target/picked.md",
      concurrency: 1,
    });
    expect(started.status).toBe(202);
    expect(started.json.sourceUris).toEqual(["upload://target/picked.md"]);

    const jobId = String(started.json.jobId);
    const status = await pollJob(runtime.url, jobId);
    expect(status.json.status).toBe("completed");
    expect(status.json.job.sourceUris).toEqual(["upload://target/picked.md"]);

    const states = runtime.engine.db
      .prepare("SELECT evidence_id FROM enrichment_state WHERE scope_id = ?")
      .all<{ evidence_id: string }>(DEFAULT_PRIVATE_SCOPE_ID);
    const enrichedIds = states.map((row) => row.evidence_id).sort();
    expect(enrichedIds).toEqual(target.map((record) => record.id).sort());
    expect(calls.length).toBeGreaterThan(0);
    // Only the picked document's chunks were sent to the model.
    for (const prompt of calls) {
      expect(prompt).toContain("upload://target/picked.md");
      expect(prompt).not.toContain("upload://target/ignored.md");
    }

    const listed = await call(runtime.url, "GET", `/v1/documents?${scopeQuery}`);
    const picked = (listed.json.documents as Json[]).find(
      (doc) => doc.sourceUri === "upload://target/picked.md",
    );
    const ignored = (listed.json.documents as Json[]).find(
      (doc) => doc.sourceUri === "upload://target/ignored.md",
    );
    expect(picked?.enrichmentStatus).toBe("tier_d");
    expect(ignored?.enrichmentStatus).toBe("basic");
  });

  test("accepts a sourceUris array and reports additive status counts", async () => {
    const mockLlm: CompilerLlmClient = {
      model: "mock-targeted-v1",
      endpointLabel: "mock://targeted",
      async completeJson() {
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 5, outputTokens: 1 },
        };
      },
    };
    const runtime = await startServer({ compilerLlm: mockLlm });
    await seed(runtime, "upload://multi/one.md", 1, "One");
    await seed(runtime, "upload://multi/two.md", 1, "Two");
    await seed(runtime, "upload://multi/three.md", 1, "Three");

    const started = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      source_uris: ["upload://multi/one.md", "upload://multi/two.md", "upload://multi/one.md"],
      concurrency: 1,
    });
    expect(started.status).toBe(202);
    expect(started.json.sourceUris).toEqual([
      "upload://multi/one.md",
      "upload://multi/two.md",
    ]);

    const status = await pollJob(runtime.url, String(started.json.jobId));
    expect(status.json.status).toBe("completed");
    const counts = status.json.counts as Json;
    expect(counts.activeEvidence).toBe(3);
    expect(counts.enrichedEvidence).toBe(2);
    expect(counts.unenrichedEvidence).toBe(1);
    expect(counts.graphComplete).toBe(false);
  });

  test("a sourceUri filename containing a comma is never split", async () => {
    const mockLlm: CompilerLlmClient = {
      model: "mock-comma-v1",
      endpointLabel: "mock://comma",
      async completeJson() {
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 5, outputTokens: 1 },
        };
      },
    };
    const runtime = await startServer({ compilerLlm: mockLlm });
    const commaUri = "upload://notes, part 2.md";
    const target = await seed(runtime, commaUri, 1, "Comma");
    await seed(runtime, "upload://notes/part-1.md", 1, "Plain");

    const started = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourceUri: commaUri,
      concurrency: 1,
    });
    expect(started.status).toBe(202);
    expect(started.json.sourceUris).toEqual([commaUri]);

    const status = await pollJob(runtime.url, String(started.json.jobId));
    expect(status.json.status).toBe("completed");
    expect(status.json.job.sourceUris).toEqual([commaUri]);

    const states = runtime.engine.db
      .prepare("SELECT evidence_id FROM enrichment_state WHERE scope_id = ?")
      .all<{ evidence_id: string }>(DEFAULT_PRIVATE_SCOPE_ID);
    expect(states.map((row) => row.evidence_id).sort()).toEqual(
      target.map((record) => record.id).sort(),
    );
  });

  test("more than 200 deduplicated sourceUris is a 400, not a silent truncation", async () => {
    const mockLlm: CompilerLlmClient = {
      model: "mock-many-v1",
      endpointLabel: "mock://many",
      async completeJson() {
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 5, outputTokens: 1 },
        };
      },
    };
    const runtime = await startServer({ compilerLlm: mockLlm });
    const tooMany = Array.from({ length: 201 }, (_, index) => `upload://many/doc-${index}.md`);

    const response = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourceUris: tooMany,
    });
    expect(response.status).toBe(400);
    expect(response.json.code).toBe("invalid_request");
    expect(String(response.json.error)).toContain("at most 200");

    // Exactly 200 (after dedupe) is still accepted.
    const boundary = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourceUris: [...tooMany.slice(0, 200), tooMany[0]],
      concurrency: 1,
    });
    expect(boundary.status).toBe(202);
    expect((boundary.json.sourceUris as string[]).length).toBe(200);
    await pollJob(runtime.url, String(boundary.json.jobId));
  });

  test("re-attaching to a running job reports its sourceUris", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mockLlm: CompilerLlmClient = {
      model: "mock-reattach-v1",
      endpointLabel: "mock://reattach",
      async completeJson() {
        await gate;
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 5, outputTokens: 1 },
        };
      },
    };
    const runtime = await startServer({ compilerLlm: mockLlm });
    await seed(runtime, "upload://reattach/picked.md", 1, "Picked");

    const first = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      sourceUri: "upload://reattach/picked.md",
      concurrency: 1,
    });
    expect(first.status).toBe(202);

    const second = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      concurrency: 1,
    });
    expect(second.status).toBe(202);
    expect(second.json.alreadyRunning).toBe(true);
    expect(second.json.jobId).toBe(first.json.jobId);
    // The caller sees that the *running* job is targeted, not scope-wide.
    expect(second.json.sourceUris).toEqual(["upload://reattach/picked.md"]);

    release();
    const status = await pollJob(runtime.url, String(first.json.jobId));
    expect(status.json.status).toBe("completed");
  });
});

describe("GET /v1/enrich/status counts", () => {
  test("a legacy database without enrichment_state still counts active evidence", async () => {
    const mockLlm: CompilerLlmClient = {
      model: "mock-legacy-v1",
      endpointLabel: "mock://legacy",
      async completeJson() {
        return {
          json: { entities: [], relations: [], claims: [], contexts: [] },
          usage: { inputTokens: 5, outputTokens: 1 },
        };
      },
    };
    const runtime = await startServer({ compilerLlm: mockLlm });
    await seed(runtime, "upload://legacy/status.md", 2, "Legacy");

    const started = await call(runtime.url, "POST", "/v1/enrich", {
      scope: DEFAULT_PRIVATE_SCOPE_ID,
      concurrency: 1,
    });
    expect(started.status).toBe(202);
    const completed = await pollJob(runtime.url, String(started.json.jobId));
    expect(completed.json.status).toBe("completed");
    expect((completed.json.counts as Json).enrichedEvidence).toBe(2);

    // A legacy database predates the additive enrichment table entirely.
    runtime.engine.db.exec("DROP TABLE enrichment_state");

    const status = await call(
      runtime.url,
      "GET",
      `/v1/enrich/status?jobId=${encodeURIComponent(String(started.json.jobId))}`,
    );
    expect(status.status).toBe(200);
    const counts = status.json.counts as Json;
    expect(counts.activeEvidence).toBe(2);
    expect(counts.enrichedEvidence).toBe(0);
    expect(counts.unenrichedEvidence).toBe(2);
    expect(counts.graphComplete).toBe(false);
  });
});

async function pollJob(url: string, jobId: string): Promise<{ status: number; json: Json }> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const status = await call(url, "GET", `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`);
    expect(status.status).toBe(200);
    if (status.json.status === "completed" || status.json.status === "failed") return status;
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} did not finish: ${JSON.stringify(status.json)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
