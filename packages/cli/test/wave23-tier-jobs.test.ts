/**
 * Wave 23B: daemon 3-light capabilities, auto-rerank wiring and the background
 * `/v1/enrich` + `/v1/reembed` job surfaces.
 *
 * Everything here runs in-process over the real router: no sockets, no model
 * download. LLM calls are injected through `compilerLlm`, so the enrichment
 * worker is exercised for real while the network stays mocked.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  HttpOpenAIEmbedder,
  HttpReranker,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  type CompilerLlmClient,
} from "@mocaos/cortex-worker";

import type { StackCapabilities } from "../src/index.ts";

type Json = Record<string, any>;

const engines: CortexEngine[] = [];
const servers: Array<{ close(): Promise<void>; server: { closeAllConnections?: () => void } }> =
  [];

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
});

const CLAIM_QUOTE =
  "Colborn Bell founded the Museum of Crypto Art in 2020 as a virtual institution.";

function setup(options: ConstructorParameters<typeof CortexEngine>[0] = {}) {
  const engine = new CortexEngine(options);
  engines.push(engine);
  const signer = generateKeypair("human:test", "human");
  engine.registerPrincipal(signer);
  return { engine, signer, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function docContent(index: number): string {
  return [
    `Museum of Crypto Art research note ${index}.`,
    CLAIM_QUOTE,
    `The browser-based gallery curates digital artwork and themed exhibitions ${index}.`,
    "MOCA publishes interviews, essays and collector guides every season.",
  ].join(" ");
}

async function seedEvidence(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await engine.recordEvidence(
      {
        scopeId,
        content: docContent(index),
        sourceUri: `https://docs.example.com/moca-${index}.md`,
      },
      signer,
    );
  }
}

async function startServer(
  runtime: { engine: CortexEngine; signer: PrincipalKeypair },
  options: Record<string, unknown> = {},
) {
  const { createCortexHttpServer } = await import("../src/index.ts");
  const server = createCortexHttpServer(runtime.engine, runtime.signer, {
    port: 0,
    ...options,
  });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      json: (text.length > 0 ? JSON.parse(text) : undefined) as Json | undefined,
    };
  };
  return { engine: runtime.engine, signer: runtime.signer, server, info, call };
}

async function pollJob(
  call: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<{ status: number; json?: Json }>,
  path: string,
  jobId: string,
): Promise<Json> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const status = await call("GET", `${path}?jobId=${encodeURIComponent(jobId)}`);
    expect(status.status).toBe(200);
    const job = status.json as Json;
    if (job.status === "completed" || job.status === "failed") return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not finish: ${JSON.stringify(job)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface MockLlm {
  client: CompilerLlmClient;
  extractionCalls: () => number;
  communityCalls: () => number;
}

function mockEnrichmentLlm(): MockLlm {
  let extractions = 0;
  let communities = 0;
  const client: CompilerLlmClient = {
    model: "mock-enricher-v1",
    endpointLabel: "mock://enricher",
    async completeJson(systemPrompt, userPrompt) {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        communities += 1;
        return {
          json: {
            title: "Crypto art museum governance",
            summary: "The cluster centres on the Museum of Crypto Art and its founder.",
          },
          usage: { inputTokens: 100, outputTokens: 24 },
        };
      }
      expect(systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
      extractions += 1;
      // Small latency keeps the job observably "running" for the join check.
      await new Promise((resolve) => setTimeout(resolve, 15));
      const markers = [...userPrompt.matchAll(/<<<CORTEX_CHUNK_(\d+)>>>/g)].map((match) =>
        Number(match[1]),
      );
      const chunks = markers.length > 0 ? markers : [0];
      return {
        json: {
          entities: [
            {
              name: "Colborn Bell",
              type: "Person",
              aliases: ["Bell"],
              description: "Founder of the Museum of Crypto Art.",
              chunks,
            },
            {
              name: "Museum of Crypto Art",
              type: "Organization",
              aliases: ["MOCA"],
              description: "Virtual museum for crypto art, founded in 2020.",
              chunks,
            },
          ],
          relations: [
            {
              source: "Colborn Bell",
              target: "Museum of Crypto Art",
              predicate: "founded",
              description: "Founded MOCA in 2020.",
              chunks,
            },
          ],
          claims: chunks.map((chunk) => ({
            claimKey: `moca.founded.${extractions}.${chunk}`,
            kind: "fact",
            content: CLAIM_QUOTE,
            quote: CLAIM_QUOTE,
            chunk,
          })),
        },
        usage: { inputTokens: 180, outputTokens: 64 },
      };
    },
  };
  return {
    client,
    extractionCalls: () => extractions,
    communityCalls: () => communities,
  };
}

describe("wave23 /health capabilities", () => {
  test("Basic: the built-in CPU reranker is green on /health", async () => {
    const { BuiltInCpuReranker, createModelsFromEnv } = await import("../src/index.ts");
    const models = createModelsFromEnv({}, { defaultCpuReranker: true });
    const runtime = setup({
      ...(models.reranker ? { reranker: models.reranker } : {}),
      ...(models.embedder ? { embedder: models.embedder } : {}),
    });
    expect(models.reranker).toBeInstanceOf(BuiltInCpuReranker);
    const { call } = await startServer(runtime);

    const health = await call("GET", "/health");
    expect(health.status).toBe(200);
    const capabilities = health.json?.capabilities as StackCapabilities;
    expect(capabilities.tier).toBe("basic");
    expect(capabilities.tierLabel).toBe("Basic (CPU)");
    expect(capabilities.reranker).toMatchObject({ active: true, mode: "cpu" });
    expect(capabilities.embeddings).toMatchObject({ active: false, mode: "hash" });
    expect(capabilities.llmIngestion.active).toBe(false);
  });

  test("Improved and Embeddings lights derive from the live engine", async () => {
    const improved = setup({
      reranker: new HttpReranker({
        baseUrl: "http://127.0.0.1:9/v1",
        model: "bge-reranker-v2",
      }),
    });
    const improvedServer = await startServer(improved);
    const improvedHealth = await improvedServer.call("GET", "/health");
    const improvedCaps = improvedHealth.json?.capabilities as StackCapabilities;
    expect(improvedCaps.tier).toBe("improved");
    expect(improvedCaps.reranker).toMatchObject({ active: true, mode: "gpu" });
    expect(improvedCaps.embeddings.active).toBe(false);

    const embedded = setup({
      embedder: new HttpOpenAIEmbedder({
        baseUrl: "http://127.0.0.1:9/v1",
        model: "bge-m3",
        dim: 1024,
      }),
    });
    const embeddedServer = await startServer(embedded);
    const embeddedHealth = await embeddedServer.call("GET", "/health");
    const embeddedCaps = embeddedHealth.json?.capabilities as StackCapabilities;
    expect(embeddedCaps.tier).toBe("embeddings");
    expect(embeddedCaps.embeddings).toMatchObject({ active: true, mode: "remote" });
    expect(embeddedCaps.reranker.active).toBe(false);
  });

  test("Full Stack: an explicit 32x capability summary is reported verbatim", async () => {
    const runtime = setup();
    const full: StackCapabilities = {
      tier: "full",
      tierLabel: "Full Stack",
      reranker: { active: true, mode: "gpu", model: "bge-reranker-v2" },
      embeddings: { active: true, mode: "remote", model: "bge-m3", concurrency: 32 },
      llmIngestion: {
        active: true,
        model: "qwen3-32b",
        concurrency: 32,
        autoEnrich: true,
      },
    };
    const { call } = await startServer(runtime, { capabilities: full });
    const health = await call("GET", "/health");
    expect(health.json?.capabilities).toEqual({
      ...full,
      resolution: { schema: "cortex/resolution@1", supported: true },
      continuity: runtime.engine.continuity.advertisedCapabilities(),
    });
    expect((health.json?.capabilities as StackCapabilities).llmIngestion.concurrency).toBe(32);
  });

  test("CORTEX_RERANK=off keeps the daemon reranker light dark", async () => {
    const { createModelsFromEnv } = await import("../src/index.ts");
    const models = createModelsFromEnv(
      { CORTEX_RERANK: "off" },
      { defaultCpuReranker: true },
    );
    expect(models.reranker).toBeUndefined();
    expect(models.summary.capabilities.reranker.active).toBe(false);
    expect(models.summary.capabilities.reranker.mode).toBe("off");
  });
});

describe("wave23 /v1/enrich background jobs", () => {
  test("returns 503 when no LLM ingestion is configured", async () => {
    const runtime = setup();
    const { call } = await startServer(runtime);
    const response = await call("POST", "/v1/enrich", {});
    expect(response.status).toBe(503);
    expect(response.json?.success).toBe(false);
    expect(response.json?.code).toBe("llm_ingestion_not_configured");
  });

  test("runs GraphEnrichmentWorker in the background and reports completion", async () => {
    const runtime = setup();
    await seedEvidence(runtime.engine, runtime.signer, runtime.scopeId, 6);
    const llm = mockEnrichmentLlm();
    const { call } = await startServer(runtime, { compilerLlm: llm.client });

    const started = await call("POST", "/v1/enrich", { concurrency: 8 });
    expect(started.status).toBe(202);
    expect(started.json?.success).toBe(true);
    expect(started.json?.status).toBe("running");
    expect(started.json?.concurrency).toBe(8);
    const jobId = started.json?.jobId as string;
    expect(jobId).toStartWith("enrich_");

    // A second POST for the same scope joins the active job instead of
    // double-spawning a worker.
    const joined = await call("POST", "/v1/enrich", { concurrency: 8 });
    expect(joined.status).toBe(202);
    expect(joined.json?.alreadyRunning).toBe(true);
    expect(joined.json?.jobId).toBe(jobId);

    const finished = await pollJob(call, "/v1/enrich/status", jobId);
    expect(finished.status).toBe("completed");
    const progress = finished.progress as Json;
    expect(progress.entitiesUpserted).toBeGreaterThan(0);
    expect(progress.relationsUpserted).toBeGreaterThan(0);
    expect(progress.communitiesSummarized).toBeGreaterThanOrEqual(0);
    expect(progress.concurrency).toBe(8);
    expect(llm.extractionCalls()).toBeGreaterThan(0);

    // The status body also exposes live SQLite counts for the scope.
    const counts = finished.counts as Json;
    expect(counts.entities).toBeGreaterThan(0);
    expect(counts.relations).toBeGreaterThan(0);
    expect(counts.communitySummaries).toBeGreaterThanOrEqual(0);

    // Scope-only lookup resolves to the latest job for that scope.
    const byScope = await call(
      "GET",
      `/v1/enrich/status?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(byScope.status).toBe(200);
    expect(byScope.json?.scopeId).toBe(runtime.scopeId);
    expect(byScope.json?.status).toBe("completed");
  });
});

describe("wave23 /v1/reembed background jobs", () => {
  test("backfills vectors over existing evidence and reports embedded === total", async () => {
    const runtime = setup();
    await seedEvidence(runtime.engine, runtime.signer, runtime.scopeId, 3);
    const { call } = await startServer(runtime);

    const started = await call("POST", "/v1/reembed", { force: true, concurrency: 2 });
    expect(started.status).toBe(202);
    expect(started.json?.success).toBe(true);
    expect(started.json?.status).toBe("running");
    const jobId = started.json?.jobId as string;
    expect(jobId).toStartWith("reembed_");

    const finished = await pollJob(call, "/v1/reembed/status", jobId);
    expect(finished.status).toBe("completed");
    const progress = finished.progress as Json;
    expect(progress.embedded).toBe(progress.total);
    expect(progress.total).toBe(3);
    expect(progress.failed).toBe(0);

    const byScope = await call(
      "GET",
      `/v1/reembed/status?scope=${encodeURIComponent(runtime.scopeId)}`,
    );
    expect(byScope.status).toBe(200);
    expect(byScope.json?.status).toBe("completed");
  });
});
