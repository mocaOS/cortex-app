/**
 * Hermetic config contracts for the local ONNX embedder/reranker stack:
 * calibrated minCosine parity with HTTP embedders, character bounding,
 * HF_HOME / TRANSFORMERS_CACHE cache placement, and caller prefixes.
 */

import { describe, expect, test } from "bun:test";

import {
  ONNX_EMBEDDER_PRESETS,
  OnnxLocalEmbedder,
  configureTransformersEnvironment,
  type OnnxPipelineFactory,
} from "../src/index.ts";

describe("OnnxLocalEmbedder configuration", () => {
  test("publishes a calibrated minCosine floor and onnx effective mode", () => {
    const granite = new OnnxLocalEmbedder({ preset: "granite-97m" });
    expect(granite.minCosine).toBe(0.5);
    expect(granite.effectiveMode).toBe("onnx");
    expect(new OnnxLocalEmbedder({ preset: "granite-97m", minCosine: 0.35 }).minCosine).toBe(0.35);
  });

  test("bounds long texts to maxChars before the pipeline call", async () => {
    const seen: string[] = [];
    const factory: OnnxPipelineFactory = async () => async (texts) => {
      const rows = Array.isArray(texts) ? texts : [texts];
      seen.push(...rows);
      return { data: new Float32Array(rows.length * 4).fill(0.25) };
    };
    const embedder = new OnnxLocalEmbedder({
      model: "custom/tiny",
      dim: 4,
      maxChars: 10,
      pipelineFactory: factory,
    });
    const [vector] = await embedder.embedBatch(["0123456789abcdef"]);
    expect(vector).toHaveLength(4);
    expect(seen).toEqual(["0123456789"]);
  });

  test("custom model ids honour queryPrefix and documentPrefix", async () => {
    const seen: string[] = [];
    const embedder = new OnnxLocalEmbedder({
      model: "custom/e5",
      dim: 4,
      queryPrefix: "query: ",
      documentPrefix: "passage: ",
      pipelineFactory: async () => async (texts) => {
        const rows = Array.isArray(texts) ? texts : [texts];
        seen.push(...rows);
        return { data: new Float32Array(rows.length * 4).fill(0.25) };
      },
    });
    await embedder.embed("plain");
    await embedder.embedQuery("question");
    expect(seen).toEqual(["passage: plain", "query: question"]);
  });

  test("multilingual-e5-small preset ships 384-d asymmetric prefixes", () => {
    const preset = ONNX_EMBEDDER_PRESETS["multilingual-e5-small"];
    expect(preset?.model).toBe("Xenova/multilingual-e5-small");
    expect(preset?.dim).toBe(384);
    expect(preset?.queryPrefix).toBe("query: ");
    expect(preset?.documentPrefix).toBe("passage: ");
    expect(preset?.license).toBe("MIT");
    const embedder = new OnnxLocalEmbedder({ preset: "multilingual-e5-small", pipelineFactory: async () => async () => ({ data: new Float32Array(384) }) });
    expect(embedder.queryPrefix).toBe("query: ");
    expect(embedder.documentPrefix).toBe("passage: ");
  });

  test("configureTransformersEnvironment honours TRANSFORMERS_CACHE then HF_HOME", () => {
    const module = { env: { cacheDir: "" } };
    configureTransformersEnvironment(module, { HF_HOME: "/tmp/hf-cache" });
    expect(module.env.cacheDir).toBe("/tmp/hf-cache");

    configureTransformersEnvironment(module, {
      HF_HOME: "/tmp/hf-cache",
      TRANSFORMERS_CACHE: "/tmp/tf-cache",
    });
    expect(module.env.cacheDir).toBe("/tmp/tf-cache");

    const untouched = { env: { cacheDir: "keep" } };
    configureTransformersEnvironment(untouched, {});
    expect(untouched.env.cacheDir).toBe("keep");
  });

  test("dynamic module loader receives the configured HF_HOME cache dir", async () => {
    const previous = process.env.HF_HOME;
    process.env.HF_HOME = "/tmp/onnx-hf-home-test";
    try {
      let observed = "";
      const envHolder: { cacheDir?: string } = {};
      const withObserved = new OnnxLocalEmbedder({
        preset: "granite-97m",
        loadModule: async () => {
          const env = new Proxy(envHolder, {
            set(target, prop, value) {
              if (prop === "cacheDir") {
                observed = String(value);
                target.cacheDir = String(value);
              }
              return true;
            },
          });
          return {
            env: env as { cacheDir?: string },
            pipeline: async () => async (texts) => {
              const rows = Array.isArray(texts) ? texts : [texts];
              return { data: new Float32Array(rows.length * 384).fill(0.125) };
            },
          };
        },
      });
      await withObserved.embed("hello");
      expect(observed).toBe("/tmp/onnx-hf-home-test");
    } finally {
      if (previous === undefined) delete process.env.HF_HOME;
      else process.env.HF_HOME = previous;
    }
  });
});
