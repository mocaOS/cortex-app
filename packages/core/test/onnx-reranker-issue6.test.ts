/**
 * GitHub Issue #6 — `OnnxLocalReranker` real pair scoring, honest fallback,
 * and engine effective-mode guard.
 *
 * Hermetic tests inject a real-shape `{ tokenizer, model }` pipeline (no
 * downloads, no network) and assert:
 *  - `tokenizer(texts, { text_pair, padding: true, truncation: true, max_length })`
 *    + direct `model(inputs)` scoring with `logits.dims = [rows, numLabels]`
 *  - single-logit sigmoid, two-class stable softmax P(class 1), >2-label
 *    stable max softmax, and bounded batch splitting
 *  - missing optional package errors are distinguished from runtime/model
 *    errors in the `fallbackToCpu: false` message
 *  - fallback logs one sticky warning, sets `degraded` / `degradedReason` /
 *    `effectiveMode: "cpu"`, and clears the latch after a later success
 *  - `CortexEngine` reevaluates effective mode after the first fallback recall
 *    so CPU heuristic scores never enter neural fusion/pin-floor branches
 *
 * The real `@huggingface/transformers` smoke test is opt-in via
 * `RUN_REAL_ONNX_TESTS=1` (no new `CORTEX_*` env var).
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  OnnxLocalReranker,
  generateKeypair,
  type OnnxModelOutput,
  type OnnxRerankerPipelineFactory,
  type OnnxTokenizerPairOptions,
  type Reranker,
} from "../src/index.ts";

const ONNX_MISSING_MESSAGE_SNIPPET = "npm install @huggingface/transformers";

interface TokenizerCall {
  texts: string[];
  options: OnnxTokenizerPairOptions;
}

interface ModelCall {
  inputs: unknown;
}

/**
 * Real-shape transformers.js pipeline fake: `tokenizer` produces opaque
 * model inputs carrying the query/document pairs, `model` consumes them and
 * returns a logits tensor.
 */
function pairPipeline(options: {
  produce: (pairs: Array<[string, string]>, callIndex: number) => OnnxModelOutput;
  tokenizerCalls?: TokenizerCall[];
  modelCalls?: ModelCall[];
}): OnnxRerankerPipelineFactory {
  return async () => {
    let callIndex = 0;
    return {
      tokenizer(texts, tokenizerOptions) {
        options.tokenizerCalls?.push({ texts, options: tokenizerOptions });
        const pairs = texts.map((query, index) => [
          query,
          tokenizerOptions.text_pair[index] ?? "",
        ]) as Array<[string, string]>;
        const call = callIndex;
        callIndex += 1;
        return { pairs, call };
      },
      async model(inputs) {
        options.modelCalls?.push({ inputs });
        const { pairs, call } = inputs as { pairs: Array<[string, string]>; call: number };
        return options.produce(pairs, call);
      },
    };
  };
}

function expectedSigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

function expectedSoftmax(
  logits: readonly number[],
  targetIndex: number,
): number {
  const max = Math.max(...logits);
  const exp = logits.map((logit) => Math.exp(logit - max));
  const sum = exp.reduce((total, value) => total + value, 0);
  return (exp[targetIndex] ?? 0) / sum;
}

describe("Issue #6 OnnxLocalReranker pair scoring", () => {
  test("is callable AND exposes tokenizer/model: pair scoring wins over legacy call", async () => {
    const tokenizerCalls: TokenizerCall[] = [];
    let callableCalls = 0;
    const factory: OnnxRerankerPipelineFactory = async () => {
      const pipeline = (async () => {
        callableCalls += 1;
        return [
          { label: "LABEL_0", score: 1 },
          { label: "LABEL_0", score: 1 },
        ];
      }) as unknown as {
        tokenizer(texts: string[], options: OnnxTokenizerPairOptions): unknown;
        model(inputs: unknown): Promise<OnnxModelOutput>;
        (pairs: Array<[string, string]>, options?: Record<string, unknown>): Promise<unknown>;
      };
      pipeline.tokenizer = (texts, options) => {
        tokenizerCalls.push({ texts, options });
        return { pairs: texts.map((query, index) => [query, options.text_pair[index] ?? ""]) };
      };
      pipeline.model = async (inputs) => {
        const pairs = (inputs as { pairs: Array<[string, string]> }).pairs;
        return {
          logits: {
            data: Float32Array.from(pairs.map((_pair, index) => (index === 0 ? 4 : -4))),
            dims: [pairs.length, 1],
          },
        };
      };
      return pipeline;
    };
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      pipelineFactory: factory,
      fallbackToCpu: false,
    });
    const results = await reranker.rerank("query", ["relevant passage", "irrelevant passage"]);
    expect(callableCalls).toBe(0);
    expect(tokenizerCalls).toHaveLength(1);
    expect(tokenizerCalls[0]?.options.text_pair).toEqual(["relevant passage", "irrelevant passage"]);
    expect(results[0]?.index).toBe(0);
    expect(results[0]?.score).toBeCloseTo(expectedSigmoid(4), 6);
    expect(results[1]?.score).toBeCloseTo(expectedSigmoid(-4), 6);
  });

  test("excerpts long documents to maxDocChars and forwards session_options", async () => {
    const tokenizerCalls: TokenizerCall[] = [];
    let loadOptions: Record<string, unknown> | undefined;
    const factory: OnnxRerankerPipelineFactory = async (_task, _model, options) => {
      loadOptions = options;
      return {
        tokenizer(texts, options) {
          tokenizerCalls.push({ texts, options });
          return { pairs: texts.map((query, index) => [query, options.text_pair[index] ?? ""]) };
        },
        async model(inputs) {
          const pairs = (inputs as { pairs: Array<[string, string]> }).pairs;
          return {
            logits: { data: new Float32Array(pairs.length).fill(0), dims: [pairs.length, 1] },
          };
        },
      };
    };
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      maxDocChars: 200,
      sessionOptions: { intraOpNumThreads: 2, interOpNumThreads: 1 },
      pipelineFactory: factory,
      fallbackToCpu: false,
    });
    const longDocument = `${"unrelated filler sentence. ".repeat(80)}The policy requires needle approval.`;
    await reranker.rerank("needle approval policy", [longDocument]);
    expect(loadOptions?.session_options).toEqual({ intraOpNumThreads: 2, interOpNumThreads: 1 });
    const prepared = tokenizerCalls[0]?.options.text_pair[0] ?? "";
    expect(prepared.length).toBeLessThanOrEqual(200);
    expect(prepared).toContain("needle");
  });

  test("scores single-logit heads via tokenizer text_pair + model logits + sigmoid", async () => {
    for (const preset of ["hs-rerank-1", "ms-marco-minilm"] as const) {
      const tokenizerCalls: TokenizerCall[] = [];
      const modelCalls: ModelCall[] = [];
      const logits = [-2.0, 0.5, 3.5];
      const reranker = new OnnxLocalReranker({
        preset,
        pipelineFactory: pairPipeline({
          tokenizerCalls,
          modelCalls,
          produce: (pairs) => ({
            logits: {
              data: Float32Array.from(pairs.map((_pair, index) => logits[index] ?? 0)),
              dims: [pairs.length, 1],
            },
          }),
        }),
        fallbackToCpu: false,
      });
      const query = "Which planet is closest to the sun?";
      const documents = ["Mercury orbits closest to the Sun.", "Jupiter is the largest.", "Saturn has rings."];
      const results = await reranker.rerank(query, documents);
      const byIndex = new Map(results.map((row) => [row.index, row.score]));

      expect(tokenizerCalls).toHaveLength(1);
      expect(tokenizerCalls[0]?.texts).toEqual([query, query, query]);
      expect(tokenizerCalls[0]?.options).toEqual({
        text_pair: documents,
        padding: true,
        truncation: true,
        max_length: preset === "ms-marco-minilm" ? 512 : 2048,
      });
      expect(modelCalls).toHaveLength(1);
      expect(modelCalls[0]?.inputs).toBeDefined();

      for (const [index, logit] of logits.entries()) {
        expect(byIndex.get(index)).toBeCloseTo(expectedSigmoid(logit), 6);
        expect(byIndex.get(index)).toBeGreaterThanOrEqual(0);
        expect(byIndex.get(index)).toBeLessThanOrEqual(1);
      }
      // Not the old all-zero / inverted single-logit readings.
      expect(byIndex.get(0)).not.toBe(1);
      expect(byIndex.get(2)).not.toBe(0);
      expect(byIndex.get(2)).toBeGreaterThan(byIndex.get(0) ?? 0);
    }
  });

  test("numLabels = 2 uses numerically-stable softmax P(class 1)", async () => {
    const rows: Array<[number, number]> = [
      [-1.0, 1.0],
      [-1.0, 0.25],
      [1000.0, 1001.0],
      [1000.0, 1000.0],
    ];
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      pipelineFactory: pairPipeline({
        produce: (pairs) => {
          const data = new Float32Array(pairs.length * 2);
          for (let index = 0; index < pairs.length; index += 1) {
            const row = rows[index] ?? [0, 0];
            data[index * 2] = row[0];
            data[index * 2 + 1] = row[1];
          }
          return { logits: { data, dims: [pairs.length, 2] } };
        },
      }),
      fallbackToCpu: false,
    });
    const results = await reranker.rerank(
      "query",
      rows.map((_row, index) => `doc ${index}`),
    );
    const byIndex = new Map(results.map((row) => [row.index, row.score]));
    for (const [index, row] of rows.entries()) {
      const score = byIndex.get(index) ?? Number.NaN;
      expect(Number.isFinite(score)).toBe(true);
      expect(score).toBeCloseTo(expectedSoftmax(row, 1), 6);
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(1);
    }
  });

  test("numLabels > 2 uses max-class stable softmax probability", async () => {
    const rows: Array<[number, number, number]> = [
      [0, 0, 0],
      [-10, 5, -10],
    ];
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      pipelineFactory: pairPipeline({
        produce: (pairs) => {
          const data = new Float32Array(pairs.length * 3);
          for (let index = 0; index < pairs.length; index += 1) {
            const row = rows[index] ?? [0, 0, 0];
            data[index * 3] = row[0];
            data[index * 3 + 1] = row[1];
            data[index * 3 + 2] = row[2];
          }
          return { logits: { data, dims: [pairs.length, 3] } };
        },
      }),
      fallbackToCpu: false,
    });
    const results = await reranker.rerank("query", ["aaa", "bbb"]);
    const byIndex = new Map(results.map((row) => [row.index, row.score]));
    expect(byIndex.get(0)).toBeCloseTo(1 / 3, 6);
    expect(byIndex.get(1)).toBeCloseTo(expectedSoftmax(rows[1] ?? [0, 0, 0], 1), 6);
  });

  test("splits documents into bounded batches (option and 16 default)", async () => {
    const tokenizerCalls: TokenizerCall[] = [];
    const modelCalls: ModelCall[] = [];
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      batchSize: 2,
      pipelineFactory: pairPipeline({
        tokenizerCalls,
        modelCalls,
        produce: (pairs) => ({
          logits: {
            data: Float32Array.from(pairs.map((_pair, index) => index)),
            dims: [pairs.length, 1],
          },
        }),
      }),
      fallbackToCpu: false,
    });
    const documents = ["d0", "d1", "d2", "d3", "d4"];
    const results = await reranker.rerank("q", documents);
    expect(results).toHaveLength(5);
    expect(tokenizerCalls.map((call) => call.options.text_pair.length)).toEqual([2, 2, 1]);
    expect(tokenizerCalls.map((call) => call.texts.length)).toEqual([2, 2, 1]);
    expect(tokenizerCalls.every((call) => call.texts.every((text) => text === "q"))).toBe(true);
    expect(modelCalls).toHaveLength(3);

    const defaultCalls: TokenizerCall[] = [];
    const defaultReranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      pipelineFactory: pairPipeline({
        tokenizerCalls: defaultCalls,
        produce: (pairs) => ({
          logits: {
            data: Float32Array.from(pairs.map(() => 0)),
            dims: [pairs.length, 1],
          },
        }),
      }),
      fallbackToCpu: false,
    });
    const seventeen = Array.from({ length: 17 }, (_value, index) => `doc ${index}`);
    await defaultReranker.rerank("q", seventeen);
    expect(defaultCalls.map((call) => call.options.text_pair.length)).toEqual([16, 1]);
  });

  test("maxLength option overrides the preset bound", async () => {
    const tokenizerCalls: TokenizerCall[] = [];
    const reranker = new OnnxLocalReranker({
      preset: "hs-rerank-1",
      maxLength: 256,
      pipelineFactory: pairPipeline({
        tokenizerCalls,
        produce: (pairs) => ({
          logits: { data: new Float32Array(pairs.length).fill(0), dims: [pairs.length, 1] },
        }),
      }),
      fallbackToCpu: false,
    });
    await reranker.rerank("q", ["d"]);
    expect(tokenizerCalls[0]?.options.max_length).toBe(256);

    const customCalls: TokenizerCall[] = [];
    const custom = new OnnxLocalReranker({
      model: "custom/cross-encoder",
      pipelineFactory: pairPipeline({
        tokenizerCalls: customCalls,
        produce: (pairs) => ({
          logits: { data: new Float32Array(pairs.length).fill(0), dims: [pairs.length, 1] },
        }),
      }),
      fallbackToCpu: false,
    });
    await custom.rerank("q", ["d"]);
    expect(customCalls[0]?.options.max_length).toBe(512);
  });
});

describe("Issue #6 OnnxLocalReranker honest fallback", () => {
  test("runtime error message does not falsely say to install the installed package", async () => {
    const reranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      fallbackToCpu: false,
      pipelineFactory: pairPipeline({
        produce: () => {
          throw new TypeError("text.replaceAll is not a function");
        },
      }),
    });
    let message = "";
    try {
      await reranker.rerank("query", ["doc"]);
      throw new Error("expected rerank to reject");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("text.replaceAll is not a function");
    expect(message).toContain("fallbackToCpu");
    expect(message).not.toContain("npm install @huggingface/transformers");
    expect(message).not.toContain("Install the optional");
    expect(message).not.toContain(ONNX_MISSING_MESSAGE_SNIPPET);
  });

  test("missing optional dependency is still reported with install guidance", async () => {
    const missingReranker = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      fallbackToCpu: false,
      loadModule: async () => {
        const error = Object.assign(new Error("boom loading"), { code: "ERR_MODULE_NOT_FOUND" });
        throw error;
      },
    });
    let missingMessage = "";
    try {
      await missingReranker.rerank("query", ["doc"]);
      throw new Error("expected rerank to reject");
    } catch (error) {
      missingMessage = error instanceof Error ? error.message : String(error);
    }
    expect(missingMessage).toContain("@huggingface/transformers");
    expect(missingMessage).toMatch(/install/iu);
    expect(missingMessage).toContain("fallbackToCpu");

    const cannotFind = new OnnxLocalReranker({
      preset: "ms-marco-minilm",
      fallbackToCpu: false,
      loadModule: async () => {
        throw new Error("Cannot find package '@huggingface/transformers'");
      },
    });
    await expect(cannotFind.rerank("query", ["doc"])).rejects.toThrow(
      /Install it with `npm install @huggingface\/transformers`/u,
    );
  });

  test("fallback marks degraded, warns once, and clears the latch on later success", async () => {
    let fail = true;
    const warnings: string[] = [];
    const reranker = new OnnxLocalReranker({
      preset: "hs-rerank-1",
      logger: { warn: (message) => warnings.push(message) },
      pipelineFactory: pairPipeline({
        produce: (pairs) => {
          if (fail) throw new Error("model exploded in session.run");
          return {
            logits: {
              data: Float32Array.from(pairs.map(() => 4)),
              dims: [pairs.length, 1],
            },
          };
        },
      }),
    });
    expect(reranker.effectiveMode).toBe("onnx");
    expect(reranker.degraded).toBe(false);
    expect(reranker.degradedReason).toBeUndefined();

    const query = "Colborn Bell founder Museum of Crypto Art";
    const documents = [
      "Colborn Bell is the founder of the Museum of Crypto Art (MOCA).",
      "The weather in Lisbon was mild and errands took most of the day.",
    ];
    const expectedCpu = await new CpuCrossFeatureReranker().rerank(query, documents);
    const first = await reranker.rerank(query, documents);
    expect(first).toEqual(expectedCpu);
    expect(reranker.degraded).toBe(true);
    expect(reranker.effectiveMode).toBe("cpu");
    expect(reranker.mode).toBe("cpu");
    expect(reranker.degradedReason).toContain("model exploded in session.run");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("model exploded in session.run");
    expect(warnings[0]).toContain("falling back");

    // Repeated failure: still degraded, warning stays one-time.
    const second = await reranker.rerank(query, documents);
    expect(second).toEqual(expectedCpu);
    expect(warnings).toHaveLength(1);

    // Later success clears degraded state and restores effectiveMode onnx.
    fail = false;
    const recovered = await reranker.rerank(query, documents);
    expect(recovered).toHaveLength(2);
    expect(recovered.every((row) => row.score >= 0 && row.score <= 1)).toBe(true);
    expect(recovered[0]?.score).toBeCloseTo(expectedSigmoid(4), 6);
    expect(reranker.degraded).toBe(false);
    expect(reranker.effectiveMode).toBe("onnx");
    expect(reranker.degradedReason).toBeUndefined();

    // Warning remains one-time even if it fails again.
    fail = true;
    await reranker.rerank(query, documents);
    expect(reranker.degraded).toBe(true);
    expect(warnings).toHaveLength(1);
  });
});

describe("Issue #6 CortexEngine effective-mode guard", () => {
  const NOW = 1_700_000_000_000;

  function makeEngine(reranker: Reranker): {
    engine: CortexEngine;
    human: ReturnType<typeof generateKeypair>;
    scopeId: string;
  } {
    const engine = new CortexEngine({ now: () => NOW, reranker });
    const human = generateKeypair("human:issue6", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "issue6", kind: "team" }, human);
    return { engine, human, scopeId: scope.id };
  }

  async function seedDocuments(
    engine: CortexEngine,
    human: ReturnType<typeof generateKeypair>,
    scopeId: string,
  ): Promise<void> {
    const docs = [
      "The Argon ledger reconciliation closed on 3 March 2026 after finance review.",
      "Office logistics note about calendars, desks and seating for the quarter.",
      "A deployment runbook mentions rollback steps and staging credentials.",
      "The Argon reconciliation ledger owner confirmed the closing balance.",
    ];
    for (const content of docs) {
      await engine.recordEvidence({ scopeId, content }, human);
    }
  }

  test("very first fallback recall matches a pure CPU-reranker recall (no neural fusion)", async () => {
    const failing = makeEngine(
      new OnnxLocalReranker({
        preset: "ms-marco-minilm",
        logger: { warn: () => undefined },
        pipelineFactory: async () => ({
          tokenizer: () => ({ ok: true }),
          model: async () => {
            throw new TypeError("text.replaceAll is not a function");
          },
        }),
      }),
    );
    const cpu = makeEngine(new CpuCrossFeatureReranker());
    try {
      await seedDocuments(failing.engine, failing.human, failing.scopeId);
      await seedDocuments(cpu.engine, cpu.human, cpu.scopeId);

      const query = "What did the Argon ledger reconciliation close on?";
      const onnxResponse = await failing.engine.recall({
        scopeId: failing.scopeId,
        query,
        k: 5,
        rerank: true,
      });
      const cpuResponse = await cpu.engine.recall({
        scopeId: cpu.scopeId,
        query,
        k: 5,
        rerank: true,
      });

      // First recall already ran the fallback; mode switched to cpu.
      const onnxReranker = failing.engine.reranker as OnnxLocalReranker;
      expect(onnxReranker.degraded).toBe(true);
      expect(onnxReranker.effectiveMode).toBe("cpu");

      // Identical content ordering and scores: the very first fallback recall
      // did not enter the neural-calibrated fusion profile.
      expect(onnxResponse.items.map((item) => item.content)).toEqual(
        cpuResponse.items.map((item) => item.content),
      );
      expect(onnxResponse.items.map((item) => item.score)).toEqual(
        cpuResponse.items.map((item) => item.score),
      );
    } finally {
      failing.engine.close();
      cpu.engine.close();
    }
  });
});

describe("Issue #6 OnnxLocalReranker real-library smoke (opt-in)", () => {
  test.skipIf(process.env.RUN_REAL_ONNX_TESTS !== "1")(
    "scores real (query, document) pairs with @huggingface/transformers",
    async () => {
      const reranker = new OnnxLocalReranker({
        preset: "ms-marco-minilm",
        fallbackToCpu: false,
      });
      const results = await reranker.rerank(
        "Which planet orbits closest to the Sun?",
        [
          "Mercury is the closest planet to the Sun.",
          "Bananas are yellow tropical fruit.",
        ],
      );
      expect(results).toHaveLength(2);
      expect(reranker.degraded).toBe(false);
      expect(reranker.effectiveMode).toBe("onnx");
      const byIndex = new Map(results.map((row) => [row.index, row.score]));
      const relevant = byIndex.get(0) ?? 0;
      const irrelevant = byIndex.get(1) ?? 0;
      expect(relevant).toBeGreaterThanOrEqual(0);
      expect(relevant).toBeLessThanOrEqual(1);
      expect(irrelevant).toBeGreaterThanOrEqual(0);
      expect(irrelevant).toBeLessThanOrEqual(1);
      expect(relevant).toBeGreaterThan(irrelevant);
    },
    120_000,
  );
});
