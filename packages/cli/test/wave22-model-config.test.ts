/**
 * Wave 22F: simplified inherited env configuration + 3-light capabilities.
 *
 * The product contract is "one shared endpoint plus three one-line model vars",
 * so these tests pin the operator-facing summary rather than internal classes.
 */

import { describe, expect, test } from "bun:test";

import {
  createModelsFromEnv,
  loadModelStackFromEnv,
} from "../src/model-config.ts";

const SHARED = {
  CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
  CORTEX_LLM_API_KEY: "shared-secret",
};

describe("wave22 inherited env model stack", () => {
  test("shared base URL lights all three capabilities with one line per role", () => {
    const stack = createModelsFromEnv({
      ...SHARED,
      CORTEX_RERANK_MODEL: "local-rerank",
      CORTEX_EMBEDDING_MODEL: "qwen3-vl-embedding-2b",
      CORTEX_INGEST_MODEL: "local-agent",
      CORTEX_INGEST_CONCURRENCY: "32",
    });

    const caps = stack.summary.capabilities;
    expect(caps.reranker).toEqual({
      active: true,
      mode: "gpu",
      model: "local-rerank",
    });
    expect(caps.embeddings).toMatchObject({
      active: true,
      mode: "remote",
      model: "qwen3-vl-embedding-2b",
    });
    expect(caps.llmIngestion).toEqual({
      active: true,
      model: "local-agent",
      concurrency: 32,
      autoEnrich: false,
    });
    expect(caps.tier).toBe("full");
    expect(caps.tierLabel).toBe("Full Stack");

    expect(stack.embedder?.id).toBe("openai-compatible:qwen3-vl-embedding-2b");
    expect(stack.reranker?.id).toBe("rerank:local-rerank");
    expect(stack.builderLlm?.endpointLabel).toBe("http://localhost:4000");
    expect(stack.summary.egressHosts).toEqual(["http://localhost:4000"]);
    expect(JSON.stringify(stack.summary)).not.toContain("secret");
  });

  test("daemon default CPU reranker boots Basic green without any env", () => {
    const stack = createModelsFromEnv({}, { defaultCpuReranker: true });
    const caps = stack.summary.capabilities;

    expect(stack.reranker?.id).toBe("rerank:cpu-local");
    expect(caps.tier).toBe("basic");
    expect(caps.tierLabel).toBe("Basic (CPU)");
    expect(caps.reranker).toEqual({ active: true, mode: "cpu", model: "cpu" });
    expect(caps.embeddings.active).toBe(false);
    expect(caps.embeddings.mode).toBe("hash");
    expect(caps.embeddings.model).toBeNull();
    expect(caps.embeddings.concurrency).toBe(4);
    expect(caps.llmIngestion.active).toBe(false);
    expect(caps.llmIngestion.concurrency).toBe(2);
    expect(stack.summary.mode).toBe("configured");
    expect(stack.summary.egressHosts).toEqual([]);

    // The strict CLI variant still yields Tier 0 with no roles configured.
    const cliStack = loadModelStackFromEnv({});
    expect(cliStack.reranker).toBeUndefined();
    expect(cliStack.summary.capabilities.tier).toBe("basic");
    expect(cliStack.summary.capabilities.reranker).toEqual({
      active: false,
      mode: "off",
      model: null,
    });
  });

  test("CORTEX_RERANK=off turns the reranker light grey", () => {
    const stack = createModelsFromEnv(
      {
        ...SHARED,
        CORTEX_RERANK: "off",
        CORTEX_EMBEDDING_MODEL: "qwen3-vl-embedding-2b",
      },
      { defaultCpuReranker: true },
    );

    expect(stack.reranker).toBeUndefined();
    expect(stack.summary.capabilities.reranker).toEqual({
      active: false,
      mode: "off",
      model: null,
    });
    expect(stack.summary.capabilities.tier).toBe("embeddings");
  });

  test("GPU reranker alone reports Improved and keeps other lights grey", () => {
    const stack = createModelsFromEnv({
      ...SHARED,
      CORTEX_RERANK_MODEL: "local-rerank",
    });

    const caps = stack.summary.capabilities;
    expect(caps.tier).toBe("improved");
    expect(caps.tierLabel).toBe("Improved (GPU Rerank)");
    expect(caps.reranker).toEqual({
      active: true,
      mode: "gpu",
      model: "local-rerank",
    });
    expect(caps.embeddings.active).toBe(false);
    expect(caps.llmIngestion.active).toBe(false);
  });

  test("ingest concurrency defaults to 2, clamps high values, rejects non-positive", () => {
    const defaulted = createModelsFromEnv({ ...SHARED, CORTEX_INGEST_MODEL: "local-agent" });
    expect(defaulted.summary.capabilities.llmIngestion.concurrency).toBe(2);
    expect(defaulted.summary.capabilities.llmIngestion.autoEnrich).toBe(false);

    const clamped = createModelsFromEnv({
      ...SHARED,
      CORTEX_INGEST_MODEL: "local-agent",
      CORTEX_INGEST_CONCURRENCY: "1000",
    });
    expect(clamped.summary.capabilities.llmIngestion.concurrency).toBe(64);

    const alias = createModelsFromEnv({
      ...SHARED,
      CORTEX_BUILDER_MODEL: "local-agent",
      CORTEX_ENRICH_CONCURRENCY: "16",
    });
    expect(alias.summary.capabilities.llmIngestion.concurrency).toBe(16);

    const enriched = createModelsFromEnv({
      ...SHARED,
      CORTEX_INGEST_MODEL: "local-agent",
      CORTEX_AUTO_ENRICH: "on",
    });
    expect(enriched.summary.capabilities.llmIngestion.autoEnrich).toBe(true);

    expect(() =>
      createModelsFromEnv({ ...SHARED, CORTEX_INGEST_CONCURRENCY: "0" }),
    ).toThrow(/CORTEX_INGEST_CONCURRENCY/);
    expect(() =>
      createModelsFromEnv({ ...SHARED, CORTEX_INGEST_CONCURRENCY: "-4" }),
    ).toThrow(/positive integer/);
    expect(() =>
      createModelsFromEnv({ ...SHARED, CORTEX_INGEST_CONCURRENCY: "2.5" }),
    ).toThrow(/positive integer/);
  });

  test("CPU reranker alias and embed concurrency are exposed honestly", async () => {
    const stack = createModelsFromEnv({
      CORTEX_RERANK: "cpu",
      CORTEX_EMBEDDING_MODEL: "granite-97m",
      CORTEX_EMBED_CONCURRENCY: "128",
    });

    const caps = stack.summary.capabilities;
    expect(caps.reranker.mode).toBe("cpu");
    expect(stack.reranker?.id).toBe("rerank:cpu-local");
    expect(caps.embeddings).toMatchObject({
      active: true,
      mode: "onnx",
      model: "granite-97m",
      concurrency: 64,
    });
    expect(caps.tier).toBe("embeddings");

    const reranked = await stack.reranker?.rerank("alpha beta", [
      "unrelated filler text",
      "alpha beta appears together",
    ]);
    expect(reranked?.[0]?.index).toBe(1);
  });

  test("inheritance errors stay actionable when a role is half-configured", () => {
    expect(() => createModelsFromEnv({ CORTEX_EMBEDDING_BASE_URL: "http://x/v1" })).toThrow(
      /CORTEX_EMBEDDING_MODEL/,
    );
    expect(() =>
      createModelsFromEnv({ CORTEX_RERANK_MODEL: "local-rerank" }),
    ).toThrow(/CORTEX_LLM_BASE_URL/);
    expect(() =>
      createModelsFromEnv({ CORTEX_RERANK_BASE_URL: "http://x/v1" }),
    ).toThrow(/CORTEX_RERANK_MODEL/);
    expect(() => createModelsFromEnv({ CORTEX_INGEST_MODEL: "local-agent" })).toThrow(
      /CORTEX_INGEST_BASE_URL/,
    );
  });
});
