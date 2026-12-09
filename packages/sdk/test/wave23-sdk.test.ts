/**
 * Wave 23E — SDK parity for the 3-light capability contract and the
 * background `/v1/enrich` + `/v1/reembed` job routes, plus the embedded
 * `reembedScope()` backfill.
 *
 * The remote half asserts exact methods, URLs, query params and JSON bodies
 * against a mocked `fetch`. The embedded half runs a real in-memory engine so
 * resume and force semantics are exercised, not stubbed.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexHttpClient,
  CortexHttpError,
  createLocalCortex,
  type EnrichJobResponse,
  type EnrichStatusResponse,
  type HealthCapabilities,
  type LocalCortexClient,
  type ReembedJobResponse,
  type ReembedStatusResponse,
} from "../src/index.ts";

const clients: LocalCortexClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
});

function newLocal(): LocalCortexClient {
  const client = createLocalCortex({
    identityPath: false,
    dbPath: ":memory:",
    principalId: "agent:wave23-sdk",
  });
  clients.push(client);
  return client;
}

const API_KEY = "cortex_ad_wave23test";
const SCOPE = "scope:wave23";

const CAPABILITIES: HealthCapabilities = {
  tier: "full",
  tierLabel: "Full Stack",
  reranker: { active: true, mode: "cpu", model: "cortex-rerank-cpu@1" },
  embeddings: { active: true, mode: "onnx", model: "bge-small@384", concurrency: 8 },
  llmIngestion: { active: true, model: "qwen3:8b", concurrency: 32, autoEnrich: true },
};

const ENRICH_JOB: EnrichJobResponse = {
  success: true,
  jobId: "enrich_1",
  scopeId: SCOPE,
  status: "running",
  concurrency: 8,
  mode: "full",
};

const ENRICH_STATUS: EnrichStatusResponse = {
  success: true,
  scopeId: SCOPE,
  job: {
    jobId: "enrich_1",
    scopeId: SCOPE,
    status: "completed",
    progress: {
      phase: "completed",
      concurrency: 8,
      totalChunks: 12,
      processedChunks: 12,
      skippedChunks: 0,
      failedChunks: 0,
      entitiesUpserted: 9,
      relationsUpserted: 14,
      beliefsAsserted: 3,
      aliasesMerged: 1,
      communitiesSummarized: 2,
      inputTokens: 1000,
      outputTokens: 250,
      elapsedMs: 4200,
    },
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_004_200,
  },
  counts: { entities: 9, relations: 14, communitySummaries: 2 },
};

const REEMBED_JOB: ReembedJobResponse = {
  success: true,
  jobId: "reembed_1",
  scopeId: SCOPE,
  status: "running",
  concurrency: 4,
  batchSize: 32,
  force: false,
};

const REEMBED_STATUS: ReembedStatusResponse = {
  success: true,
  scopeId: SCOPE,
  job: {
    jobId: "reembed_1",
    scopeId: SCOPE,
    status: "completed",
    progress: {
      scopeId: SCOPE,
      total: 5,
      processed: 5,
      embedded: 5,
      skipped: 0,
      failed: 0,
      embedderId: "bge-small@384",
      dim: 384,
      elapsedMs: 900,
    },
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_000_900,
  },
};

interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function remote(): { client: CortexHttpClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const rawBody = init?.body;
    calls.push({
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof rawBody === "string" ? { body: JSON.parse(rawBody) as unknown } : {}),
    });

    const key = `${method} ${url.pathname}`;
    switch (key) {
      case "GET /health":
        return json({ status: "ok", version: "2.0.0", capabilities: CAPABILITIES });
      case "POST /v1/enrich":
        return json(ENRICH_JOB, 202);
      case "GET /v1/enrich/status":
        return json(ENRICH_STATUS);
      case "POST /v1/reembed":
        return json(REEMBED_JOB, 202);
      case "GET /v1/reembed/status":
        return json(REEMBED_STATUS);
      default:
        return json({ error: `unhandled ${key}` }, 404);
    }
  };

  const client = new CortexHttpClient({
    baseUrl: "http://daemon.test/",
    apiKey: API_KEY,
    scopeId: SCOPE,
    fetch: fetchImpl,
    maxRetries: 0,
    timeoutMs: 5_000,
  });
  return { client, calls };
}

describe("CortexHttpClient — wave 23 tier and job routes", () => {
  test("health() exposes typed 3-light capabilities without breaking ok/mode/version", async () => {
    const { client, calls } = remote();
    const health = await client.health();

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("GET");
    expect(call.url.pathname).toBe("/health");
    expect(call.headers["X-API-Key"]).toBe(API_KEY);

    expect(health.ok).toBe(true);
    expect(health.mode).toBe("http");
    expect(health.version).toBe("2.0.0");
    expect(health.capabilities).toEqual(CAPABILITIES);
    expect(health.capabilities?.tier).toBe("full");
    expect(health.capabilities?.reranker.mode).toBe("cpu");
    expect(health.capabilities?.llmIngestion.concurrency).toBe(32);
  });

  test("enrichScope() defaults the body to the client scope and returns the job", async () => {
    const { client, calls } = remote();
    const job = await client.enrichScope();

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/enrich");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toEqual({ scopeId: SCOPE });
    expect(job.jobId).toBe("enrich_1");
    expect(job.status).toBe("running");
  });

  test("enrichScope() forwards concurrency, chunksPerCall, mode, maxChunks and extractBeliefs", async () => {
    const { client, calls } = remote();
    await client.enrichScope({
      scopeId: "scope:other",
      concurrency: 16,
      chunksPerCall: 3,
      mode: "communities",
      maxChunks: 40,
      extractBeliefs: false,
    });

    const call = calls[0] as RecordedCall;
    expect(call.body).toEqual({
      scopeId: "scope:other",
      concurrency: 16,
      chunksPerCall: 3,
      mode: "communities",
      maxChunks: 40,
      extractBeliefs: false,
    });
  });

  test("enrichStatus() queries by jobId, or defaults to the client scope", async () => {
    const { client, calls } = remote();

    const byJob = await client.enrichStatus({ jobId: "enrich_1" });
    expect(byJob.job?.status).toBe("completed");
    expect(byJob.counts?.entities).toBe(9);

    const byDefault = await client.enrichStatus();
    expect(byDefault.scopeId).toBe(SCOPE);

    await client.enrichStatus({ scope: "scope:other" });

    const [jobCall, defaultCall, scopeCall] = calls as [RecordedCall, RecordedCall, RecordedCall];
    expect(jobCall.method).toBe("GET");
    expect(jobCall.url.pathname).toBe("/v1/enrich/status");
    expect(jobCall.url.searchParams.get("jobId")).toBe("enrich_1");
    expect(jobCall.url.searchParams.get("scope")).toBeNull();
    expect(defaultCall.url.searchParams.get("scope")).toBe(SCOPE);
    expect(defaultCall.url.searchParams.get("jobId")).toBeNull();
    expect(scopeCall.url.searchParams.get("scope")).toBe("scope:other");
  });

  test("reembedScope() defaults the body and forwards backfill tuning", async () => {
    const { client, calls } = remote();

    const job = await client.reembedScope();
    expect(job.jobId).toBe("reembed_1");

    await client.reembedScope({
      scopeId: "scope:other",
      concurrency: 12,
      batchSize: 64,
      force: true,
    });

    const [defaultCall, tunedCall] = calls as [RecordedCall, RecordedCall];
    expect(defaultCall.method).toBe("POST");
    expect(defaultCall.url.pathname).toBe("/v1/reembed");
    expect(defaultCall.body).toEqual({ scopeId: SCOPE });
    expect(tunedCall.body).toEqual({
      scopeId: "scope:other",
      concurrency: 12,
      batchSize: 64,
      force: true,
    });
  });

  test("reembedStatus() returns the live progress and honours jobId/scope selectors", async () => {
    const { client, calls } = remote();

    const status = await client.reembedStatus({ jobId: "reembed_1" });
    expect(status.job?.progress?.embedded).toBe(5);
    expect(status.job?.progress?.total).toBe(5);

    await client.reembedStatus();

    const [jobCall, defaultCall] = calls as [RecordedCall, RecordedCall];
    expect(jobCall.url.pathname).toBe("/v1/reembed/status");
    expect(jobCall.url.searchParams.get("jobId")).toBe("reembed_1");
    expect(jobCall.url.searchParams.get("scope")).toBeNull();
    expect(defaultCall.url.searchParams.get("scope")).toBe(SCOPE);
  });

  test("an unconfigured enrich endpoint surfaces as a typed CortexHttpError", async () => {
    const calls: RecordedCall[] = [];
    const client = new CortexHttpClient({
      baseUrl: "http://daemon.test",
      scopeId: SCOPE,
      maxRetries: 0,
      fetch: async (input: string, init?: RequestInit): Promise<Response> => {
        calls.push({
          url: new URL(input),
          method: init?.method ?? "GET",
          headers: (init?.headers ?? {}) as Record<string, string>,
        });
        return json(
          {
            success: false,
            code: "llm_ingestion_not_configured",
            error: "Configure CORTEX_LLM_BASE_URL and CORTEX_INGEST_MODEL",
          },
          503,
        );
      },
    });

    let error: unknown;
    try {
      await client.enrichScope();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexHttpError);
    const httpError = error as CortexHttpError;
    expect(httpError.status).toBe(503);
    expect(httpError.code).toBe("server_error");
    expect(httpError.detail).toContain("llm_ingestion_not_configured");
  });
});

describe("LocalCortexClient — reembedScope", () => {
  test("backfills vectors, then skips on re-run and re-embeds only with force", async () => {
    const client = newLocal();
    const scope = client.defaultScopeId;

    for (let index = 0; index < 6; index += 1) {
      await client.record({
        content: `Wave 23 archive record ${index} covers project atlas batch ${index}.`,
        sourceUri: `upload://wave23/doc-${index}.md`,
        sourceClass: "test",
      });
    }

    // Simulate a scope that never received vectors (legacy import / new embedder).
    client.engine.writeGateway.clearIndexes(scope);

    const first = await client.reembedScope({ concurrency: 2, batchSize: 4 });
    expect(first.scopeId).toBe(scope);
    expect(first.total).toBe(6);
    expect(first.embedded).toBe(6);
    expect(first.skipped).toBe(0);
    expect(first.failed).toBe(0);
    expect(client.engine.vectorIndex.size(scope, client.engine.embedder.id)).toBe(6);

    const second = await client.reembedScope();
    expect(second.total).toBe(6);
    expect(second.processed).toBe(0);
    expect(second.embedded).toBe(0);
    expect(second.skipped).toBe(6);

    const forced = await client.reembedScope({ force: true });
    expect(forced.embedded).toBe(6);
    expect(forced.skipped).toBe(0);
  });

  test("honours an explicit scopeId and leaves other scopes untouched", async () => {
    const client = newLocal();
    await client.record({ content: "Only the private scope is written here." });
    await client.createScope({ id: "scope:wave23-other", name: "wave23 other", kind: "team" });

    const other = await client.reembedScope({ scopeId: "scope:wave23-other" });
    expect(other.scopeId).toBe("scope:wave23-other");
    expect(other.total).toBe(0);

    const own = await client.reembedScope();
    expect(own.scopeId).toBe(client.defaultScopeId);
    expect(own.total).toBe(1);
    // The write path already stamped a vector, so a default run only skips.
    expect(own.embedded).toBe(0);
    expect(own.skipped).toBe(1);

    const forced = await client.reembedScope({ force: true });
    expect(forced.embedded).toBe(1);
    expect(forced.failed).toBe(0);
  });
});
