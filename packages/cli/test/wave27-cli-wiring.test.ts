/**
 * Wave 27 CLI & daemon wiring.
 *
 * Three seams are pinned here, each through its product-visible shape:
 *
 * 1. `BuiltInCpuReranker` keeps its stable identity (`rerank:cpu-local`,
 *    `mode: "cpu"`) but now delegates to the core cross-feature reranker, so the
 *    daemon's Tier A reranker inherits L8 multi-window scoring: a tight answer
 *    late in a long transcript beats a document that merely scatters the same
 *    query words.
 * 2. `createModelsFromEnv` derives the HippoRAG-2 recognition filter from the
 *    ingest role alone — one env var pair, one egress host, no secrets added.
 * 3. `/health` advertises the recognition-filter model-space id (never a URL or
 *    key) and `deriveCapabilities` reads `reranker.mode` instead of guessing
 *    from the id.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  HttpRecognitionFilter,
  type PrincipalKeypair,
  type Reranker,
} from "@mocaos/cortex-core";

import {
  BuiltInCpuReranker,
  createModelsFromEnv,
  deriveCapabilities,
  healthBody,
  type CortexHttpContext,
} from "../src/index.ts";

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

function setup(options: ConstructorParameters<typeof CortexEngine>[0] = {}) {
  const engine = new CortexEngine(options);
  engines.push(engine);
  const signer = generateKeypair("human:test", "human");
  return { engine, signer, context: { engine, signer } satisfies CortexHttpContext };
}

// ---------------------------------------------------------------------------
// L8: the daemon's built-in CPU reranker is the core cross-feature reranker
// ---------------------------------------------------------------------------

/** Deterministic filler that never repeats a query term. */
const FILLER_WORDS = [
  "the",
  "weather",
  "in",
  "lisbon",
  "was",
  "mild",
  "and",
  "errands",
  "took",
  "most",
  "of",
  "the",
  "afternoon",
  "while",
  "notes",
  "piled",
  "up",
  "on",
  "the",
  "desk",
];

function filler(length: number, seed: number): string {
  let text = "";
  let cursor = seed;
  while (text.length < length) {
    cursor = (cursor * 31 + 7) % FILLER_WORDS.length;
    text += `${FILLER_WORDS[cursor] ?? "notes"} `;
  }
  return text.slice(0, length);
}

describe("wave27 BuiltInCpuReranker", () => {
  test("keeps id/mode and ranks a tight late-session answer above a scattered distractor", async () => {
    const reranker = new BuiltInCpuReranker();
    expect(reranker).toBeInstanceOf(BuiltInCpuReranker);
    expect(reranker.id).toBe("rerank:cpu-local");
    expect(reranker.mode).toBe("cpu");

    const query = "How much did I spend on each coffee mug for my coworkers?";
    const answer = "I bought four stoneware coffee mugs for my coworkers at $18 each.";

    // Both documents are 15k chars; only the first holds the answer in one tight
    // ~150-char window. The distractor scatters one query term per paragraph.
    const tight = `${filler(14_600, 1)}${answer} ${filler(200, 2)}`;
    const scattered = [
      filler(2_000, 3),
      "coffee ",
      filler(2_000, 4),
      "mug ",
      filler(2_000, 5),
      "coworkers ",
      filler(2_000, 6),
      "spend ",
      filler(2_000, 7),
      "each ",
      filler(4_600, 8),
    ].join("");
    expect(tight.length).toBeGreaterThan(14_000);
    expect(scattered.length).toBeGreaterThan(14_000);

    const ranked = await reranker.rerank(query, [scattered, tight]);
    expect(ranked[0]?.index).toBe(1);
    expect(ranked[1]?.index).toBe(0);
    expect(ranked[0]?.score ?? 0).toBeGreaterThan(ranked[1]?.score ?? 0);

    // topN still trims after scoring, and an empty candidate set stays empty.
    expect(await reranker.rerank(query, [scattered, tight], 1)).toHaveLength(1);
    expect(await reranker.rerank(query, [])).toEqual([]);

    // Identical results to the core class the daemon now runs.
    const { CpuCrossFeatureReranker } = await import("@mocaos/cortex-core");
    expect(await reranker.rerank(query, [scattered, tight])).toEqual(
      await new CpuCrossFeatureReranker().rerank(query, [scattered, tight]),
    );
  });
});

// ---------------------------------------------------------------------------
// recognition filter derived from the ingest role
// ---------------------------------------------------------------------------

describe("wave27 recognition filter wiring", () => {
  test("CORTEX_LLM_BASE_URL + CORTEX_INGEST_MODEL derive recognition:<model>", () => {
    const stack = createModelsFromEnv({
      CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
      CORTEX_INGEST_MODEL: "local-agent",
    });

    expect(stack.recognitionFilter?.id).toBe("recognition:local-agent");
    // No extra env var was consulted, and no extra egress host was added: the
    // filter's endpoint is the ingest endpoint.
    expect(stack.summary.egressHosts).toEqual(["http://localhost:4000"]);
    expect(stack.builderLlm?.endpointLabel).toBe("http://localhost:4000");
    expect(JSON.stringify(stack.summary)).not.toContain("secret");
  });

  test("a role-specific ingest base URL owns the filter and its origin", () => {
    const stack = createModelsFromEnv({
      CORTEX_INGEST_BASE_URL: "http://ingest.internal:8000/v1",
      CORTEX_INGEST_MODEL: "builder-model",
      CORTEX_INGEST_API_KEY: "ingest-secret",
    });

    expect(stack.recognitionFilter?.id).toBe("recognition:builder-model");
    expect(stack.summary.egressHosts).toEqual(["http://ingest.internal:8000"]);
    // The key rides inside the client, never in the summary.
    expect(JSON.stringify(stack.summary)).not.toContain("ingest-secret");
  });

  test("stays undefined without an ingest model", () => {
    expect(createModelsFromEnv({}).recognitionFilter).toBeUndefined();
    expect(
      createModelsFromEnv({ CORTEX_LLM_BASE_URL: "http://localhost:4000/v1" })
        .recognitionFilter,
    ).toBeUndefined();
    expect(
      createModelsFromEnv(
        { CORTEX_LLM_BASE_URL: "http://localhost:4000/v1", CORTEX_INGEST_MODEL: "local-agent" },
        { defaultCpuReranker: true },
      ).recognitionFilter?.id,
    ).toBe("recognition:local-agent");
  });
});

// ---------------------------------------------------------------------------
// /health + capability derivation
// ---------------------------------------------------------------------------

describe("wave27 /health model space", () => {
  test("exposes the recognition-filter id only, never its endpoint or key", () => {
    const recognitionFilter = new HttpRecognitionFilter({
      baseUrl: "http://127.0.0.1:4000/v1",
      model: "local-agent",
      apiKey: "sk-test-secret",
    });
    const { context } = setup({ recognitionFilter, reranker: new BuiltInCpuReranker() });

    const health = healthBody(context);
    const models = health.models as Json;
    expect(models.recognitionFilter).toBe("recognition:local-agent");
    expect(models.reranker).toBe("rerank:cpu-local");

    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain("127.0.0.1:4000");
    expect(serialized).not.toContain("sk-test-secret");
    expect(serialized).not.toContain("/v1");

    const capabilities = health.capabilities as Json;
    const reranker = capabilities.reranker as Json;
    expect(reranker).toMatchObject({ active: true, mode: "cpu", model: "cpu" });
  });

  test("reports null when no recognition filter is configured", () => {
    const { context } = setup();
    const health = healthBody(context);
    expect((health.models as Json).recognitionFilter).toBeNull();
    expect(JSON.stringify(health.models)).not.toContain("recognition:");
  });

  test("deriveCapabilities reads reranker.mode, not just the id", () => {
    const noop = async (): Promise<[]> => [];
    const cpuByMode: Reranker = { id: "rerank:my-cpu-variant", mode: "cpu", rerank: noop };
    const gpuByDefault: Reranker = { id: "rerank:my-neural-variant", rerank: noop };

    const cpu = setup({ reranker: cpuByMode });
    expect((deriveCapabilities(cpu.context).reranker as Json).mode).toBe("cpu");

    const gpu = setup({ reranker: gpuByDefault });
    expect((deriveCapabilities(gpu.context).reranker as Json).mode).toBe("gpu");

    const builtIn = setup({ reranker: new BuiltInCpuReranker() });
    expect((deriveCapabilities(builtIn.context).reranker as Json).mode).toBe("cpu");

    const off = setup();
    expect((deriveCapabilities(off.context).reranker as Json).mode).toBe("off");
  });
});

// ---------------------------------------------------------------------------
// enrichment status counts include the Wave 27 derived indices
// ---------------------------------------------------------------------------

describe("wave27 enrichment counts", () => {
  async function startServer(runtime: { engine: CortexEngine; signer: PrincipalKeypair }) {
    const { createCortexHttpServer } = await import("../src/index.ts");
    const server = createCortexHttpServer(runtime.engine, runtime.signer, {
      port: 0,
      compilerLlm: {
        model: "mock-enricher-v1",
        endpointLabel: "mock://enricher",
        async completeJson() {
          return {
            json: { entities: [], relations: [], claims: [] },
            usage: { inputTokens: 10, outputTokens: 4 },
          };
        },
      },
    });
    servers.push(server);
    const info = await server.listen(0, "127.0.0.1");
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${info.url}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      return {
        status: response.status,
        json: (text.length > 0 ? JSON.parse(text) : undefined) as Json | undefined,
      };
    };
    return { call };
  }

  test("status counts carry evidenceContexts, tripleVectors and synonymEdges", async () => {
    const runtime = setup({ reranker: new BuiltInCpuReranker() });
    const { call } = await startServer(runtime);

    const started = await call("POST", "/v1/enrich", { scopeId: runtime.engine.listScopes()[0]?.id });
    expect(started.status).toBe(202);
    const jobId = started.json?.jobId as string;
    expect(jobId).toBeDefined();

    const status = await call("GET", `/v1/enrich/status?jobId=${encodeURIComponent(jobId)}`);
    expect(status.status).toBe(200);
    const counts = status.json?.counts as Json;
    expect(counts).toMatchObject({
      entities: 0,
      relations: 0,
      communitySummaries: 0,
      evidenceContexts: 0,
      tripleVectors: 0,
      synonymEdges: 0,
    });
  });
});
