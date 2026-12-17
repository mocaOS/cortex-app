/**
 * GitHub Issue #6 — `/health` reports the reranker light honestly.
 *
 * An active ONNX reranker advertises `mode: "onnx"`; once it falls back to the
 * CPU heuristic at runtime, `/health` reports `mode: "cpu"`, `degraded: true`
 * and `degradedReason` instead of pretending neural scoring is active. No new
 * `CORTEX_*` env var is introduced.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  OnnxLocalReranker,
  generateKeypair,
  type PrincipalKeypair,
  type Reranker,
} from "@mocaos/cortex-core";

import {
  createModelsFromEnv,
  healthBody,
  type CortexHttpContext,
  type StackCapabilities,
} from "../src/index.ts";

type Json = Record<string, any>;

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

function contextFor(
  reranker: Reranker,
  options?: CortexHttpContext["options"],
): { context: CortexHttpContext; engine: CortexEngine; signer: PrincipalKeypair } {
  const engine = new CortexEngine({ reranker });
  engines.push(engine);
  const signer = generateKeypair("human:health-test", "human");
  return {
    engine,
    signer,
    context: { engine, signer, ...(options ? { options } : {}) },
  };
}

describe("Issue #6 /health ONNX reranker light", () => {
  test("createModelsFromEnv reports mode onnx (never cpu) for onnx:hs-rerank-1", () => {
    const stack = createModelsFromEnv({ CORTEX_RERANK_MODEL: "onnx:hs-rerank-1" });
    expect(stack.reranker?.effectiveMode).toBe("onnx");
    expect(stack.summary.capabilities.reranker).toEqual({
      active: true,
      mode: "onnx",
      model: "onnx:hs-rerank-1",
    });
  });

  test("an active ONNX reranker is reported as mode onnx on /health", async () => {
    const stack = createModelsFromEnv({ CORTEX_RERANK_MODEL: "onnx:ms-marco-minilm" });
    const reranker = stack.reranker;
    expect(reranker).toBeDefined();
    const { context } = contextFor(reranker as Reranker);
    const health = healthBody(context);
    const capabilities = health.capabilities as StackCapabilities;
    expect(capabilities.reranker.active).toBe(true);
    expect(capabilities.reranker.mode).toBe("onnx");
    expect(capabilities.reranker.degraded).toBeUndefined();
    expect(capabilities.reranker.degradedReason).toBeUndefined();

    // With the startup capability summary supplied, the same honest view holds.
    const summarised = healthBody({
      ...context,
      options: { capabilities: stack.summary.capabilities },
    });
    expect((summarised.capabilities as StackCapabilities).reranker).toEqual({
      active: true,
      mode: "onnx",
      model: "onnx:ms-marco-minilm",
    });
  });

  test("runtime fallback flips /health to mode cpu + degraded + degradedReason", async () => {
    const stack = createModelsFromEnv({ CORTEX_RERANK_MODEL: "onnx:hs-rerank-1" });
    const stackReranker = stack.reranker;
    expect(stackReranker).toBeDefined();

    const warnings: string[] = [];
    const reranker = new OnnxLocalReranker({
      preset: "hs-rerank-1",
      logger: { warn: (message) => warnings.push(message) },
      pipelineFactory: async () => ({
        tokenizer: () => ({ ok: true }),
        model: async () => {
          throw new TypeError("text.replaceAll is not a function");
        },
      }),
    });
    const { context } = contextFor(reranker);
    await reranker.rerank("What is the capital of France?", [
      "Paris is the capital of France.",
      "Bananas are yellow.",
    ]);
    expect(reranker.degraded).toBe(true);
    expect(warnings).toHaveLength(1);

    // Live derivation (no summary): mode cpu, degraded true, reason present.
    const live = healthBody(context);
    const liveCaps = live.capabilities as StackCapabilities;
    expect(liveCaps.reranker.active).toBe(true);
    expect(liveCaps.reranker.mode).toBe("cpu");
    expect(liveCaps.reranker.degraded).toBe(true);
    expect(liveCaps.reranker.degradedReason).toContain("text.replaceAll is not a function");

    // Provided startup summary must also be overlaid with live degraded state.
    const summarised = healthBody({
      ...context,
      options: { capabilities: stack.summary.capabilities },
    });
    const summarisedCaps = summarised.capabilities as StackCapabilities;
    expect(summarisedCaps.reranker.active).toBe(true);
    expect(summarisedCaps.reranker.mode).toBe("cpu");
    expect(summarisedCaps.reranker.model).toBe("onnx:hs-rerank-1");
    expect(summarisedCaps.reranker.degraded).toBe(true);
    expect(summarisedCaps.reranker.degradedReason).toContain("text.replaceAll is not a function");
    // Still no secrets or endpoints leaked into the health payload.
    const payload = JSON.stringify(summarised);
    expect(payload).not.toContain("http://");
    expect(payload).not.toContain("https://");
    // Stack summary itself was never mutated by the health overlay.
    expect(stack.summary.capabilities.reranker).toEqual({
      active: true,
      mode: "onnx",
      model: "onnx:hs-rerank-1",
    });
    expect(stackReranker?.id).toBe("onnx-rerank:hindsight-ai/hs-rerank-1");
  });

  test("a healthy fake ONNX pipeline stays mode onnx with no degraded flag", async () => {
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      pipelineFactory: async () => ({
        tokenizer: () => ({ ok: true }),
        model: async () => ({
          logits: { data: new Float32Array([2, -2]), dims: [2, 1] },
        }),
      }),
      fallbackToCpu: false,
    });
    const { context } = contextFor(reranker);
    await reranker.rerank("q", ["d0", "d1"]);
    expect(reranker.degraded).toBe(false);
    const health = healthBody(context);
    const rerankerLight = (health.capabilities as Json).reranker as Json;
    expect(rerankerLight.mode).toBe("onnx");
    expect(rerankerLight.degraded).toBeUndefined();
  });
});
