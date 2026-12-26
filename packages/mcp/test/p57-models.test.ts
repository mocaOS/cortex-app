/**
 * Spec 24 §4 — shared inward-facing model-stack resolution and standalone MCP
 * startup helpers.
 *
 * All tests are hermetic: deterministic embedder, CPU reranker, in-memory or
 * temp SQLite stores, and an injected fetch failure for the HTTP fallback case.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  DEFAULT_PRIVATE_SCOPE_ID,
  DeterministicMultilingualEmbedder,
  generateKeypair,
} from "@mocaos/cortex-core";

import { resolveModelStackFromEnv } from "../../core/src/model-stack-env.ts";
import {
  McpScopeAmbiguityError,
  createMcpEngineFromEnv,
  normalizeMcpScopeId,
  resolveEffectiveMcpRerank,
  resolveMcpScope,
  type McpEngineFromEnv,
} from "../src/startup-models.ts";

const engines: CortexEngine[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function track(startup: McpEngineFromEnv): McpEngineFromEnv {
  engines.push(startup);
  return startup;
}

const QUERY = "zebra planning migration budget";

async function seedMultiCandidateCorpus(
  engine: CortexEngine,
  scopeId: string,
): Promise<void> {
  const signer = generateKeypair("pr_owner", "human");
  engine.registerPrincipal(signer);
  const documents = [
    "The quarterly budget memo lists facilities, travel and software renewals.",
    "Zebra planning migration budget is approved for Q4 with a dedicated reserve.",
    "A zebra crossing near the planning office was repainted beside the budget board.",
    "Lunch menu: soup, sandwiches and seasonal fruit.",
  ];
  for (const [index, content] of documents.entries()) {
    await engine.recordEvidence(
      {
        scopeId,
        content,
        sourceUri: `doc://p57/${index}`,
        cryptoShred: false,
      },
      signer,
    );
  }
}

async function recallWithRerank(
  startup: McpEngineFromEnv,
  argsRerank: boolean | undefined,
) {
  const decision = resolveEffectiveMcpRerank(argsRerank, startup.rerankDefault);
  const response = await startup.engine.recall({
    scopeId: startup.scopeId,
    query: QUERY,
    k: 5,
    ...(decision.rerank ? { rerank: true } : {}),
  });
  return { decision, response };
}

describe("p57 model-stack-env resolver", () => {
  test("zero-key default returns DeterministicMultilingualEmbedder(256) + CpuCrossFeatureReranker", async () => {
    const stack = resolveModelStackFromEnv({}, { defaultCpuReranker: true });
    expect(stack.embedder).toBeInstanceOf(DeterministicMultilingualEmbedder);
    expect(stack.embedder.dim).toBe(256);
    expect(stack.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(stack.reranker?.mode).toBe("cpu");
    expect(stack.rerankActive).toBe(true);
    expect(stack.diagnostics.reranker).toEqual({
      configuredMode: "cpu",
      effectiveMode: "cpu",
      degraded: false,
      model: "cpu",
    });
    expect(stack.diagnostics.embedder).toEqual({
      configuredMode: "hash",
      effectiveMode: "hash",
      degraded: false,
      model: null,
    });
    expect(stack.diagnostics.degraded).toBe(false);
    expect(stack.diagnostics.effectiveMode).toBe("hash+cpu");
  });

  test("explicit CORTEX_RERANK=cpu selects the CPU reranker with no default option", () => {
    const stack = resolveModelStackFromEnv({ CORTEX_RERANK: "cpu" });
    expect(stack.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(stack.diagnostics.reranker.configuredMode).toBe("cpu");
    expect(stack.diagnostics.reranker.effectiveMode).toBe("cpu");
    expect(stack.diagnostics.reranker.degraded).toBe(false);
  });

  test("CORTEX_RERANK=off disables the daemon default cleanly", () => {
    const stack = resolveModelStackFromEnv(
      { CORTEX_RERANK: "off" },
      { defaultCpuReranker: true },
    );
    expect(stack.reranker).toBeUndefined();
    expect(stack.rerankActive).toBe(false);
    expect(stack.diagnostics.reranker).toMatchObject({
      configuredMode: "off",
      effectiveMode: "off",
      degraded: false,
      model: null,
    });
    expect(stack.diagnostics.reranker.reason).toBe("CORTEX_RERANK=off");
  });

  test("HTTP and ONNX parsing degrades truthfully when config is missing or invalid", () => {
    const missingBase = resolveModelStackFromEnv(
      { CORTEX_RERANK_MODEL: "qwen-rerank" },
      { defaultCpuReranker: true },
    );
    expect(missingBase.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(missingBase.diagnostics.reranker).toMatchObject({
      configuredMode: "gpu",
      effectiveMode: "cpu",
      degraded: true,
    });
    expect(missingBase.diagnostics.reranker.reason).toContain("CORTEX_RERANK_BASE_URL");

    const invalidUrl = resolveModelStackFromEnv(
      {
        CORTEX_RERANK_BASE_URL: "not-a-url",
        CORTEX_RERANK_MODEL: "qwen-rerank",
      },
      { defaultCpuReranker: true },
    );
    expect(invalidUrl.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(invalidUrl.diagnostics.reranker.degraded).toBe(true);
    expect(invalidUrl.diagnostics.reranker.effectiveMode).toBe("cpu");
    expect(invalidUrl.diagnostics.reranker.effectiveMode).not.toBe("gpu");
    expect(invalidUrl.diagnostics.reranker.reason).toContain("CORTEX_RERANK_BASE_URL");

    const invalidOnnx = resolveModelStackFromEnv(
      { CORTEX_RERANK_MODEL: "onnx:nope-1" },
      { defaultCpuReranker: true },
    );
    expect(invalidOnnx.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(invalidOnnx.diagnostics.reranker.degraded).toBe(true);
    expect(invalidOnnx.diagnostics.reranker.effectiveMode).toBe("cpu");
    expect(invalidOnnx.diagnostics.reranker.reason).toContain('unknown ONNX reranker preset "nope-1"');

    const validOnnx = resolveModelStackFromEnv({ CORTEX_RERANK_MODEL: "onnx:ms-marco-minilm" });
    expect(validOnnx.reranker?.id).toBe("onnx-rerank:Xenova/ms-marco-MiniLM-L-6-v2");
    expect(validOnnx.diagnostics.reranker).toMatchObject({
      configuredMode: "onnx",
      effectiveMode: "onnx",
      degraded: false,
      model: "onnx:ms-marco-minilm",
    });

    const invalidEmbedder = resolveModelStackFromEnv(
      {
        CORTEX_EMBEDDING_BASE_URL: "not-a-url",
        CORTEX_EMBEDDING_MODEL: "embed-model",
      },
      { defaultCpuReranker: true },
    );
    expect(invalidEmbedder.embedder).toBeInstanceOf(DeterministicMultilingualEmbedder);
    expect(invalidEmbedder.embedder.dim).toBe(256);
    expect(invalidEmbedder.diagnostics.embedder).toMatchObject({
      configuredMode: "remote",
      effectiveMode: "hash",
      degraded: true,
    });
    expect(invalidEmbedder.diagnostics.embedder.reason).toContain("CORTEX_EMBEDDING_BASE_URL");
    expect(invalidEmbedder.diagnostics.degraded).toBe(true);
    expect(invalidEmbedder.diagnostics.effectiveMode).toBe("hash+cpu");
  });

  test("valid HTTP embedder/reranker config parses existing CORTEX_* vars and records egress origins", () => {
    const stack = resolveModelStackFromEnv(
      {
        CORTEX_LLM_BASE_URL: "http://localhost:4000/v1",
        CORTEX_LLM_API_KEY: "shared-secret",
        CORTEX_EMBEDDING_MODEL: "qwen3-embed",
        CORTEX_RERANK_MODEL: "qwen3-rerank",
      },
      { defaultCpuReranker: true },
    );
    expect(stack.embedder.id).toBe("openai-compatible:qwen3-embed");
    expect(stack.reranker?.id).toBe("rerank:qwen3-rerank");
    expect(stack.diagnostics.embedder).toMatchObject({
      configuredMode: "remote",
      effectiveMode: "remote",
      degraded: false,
      model: "qwen3-embed",
    });
    expect(stack.diagnostics.reranker).toMatchObject({
      configuredMode: "gpu",
      effectiveMode: "gpu",
      degraded: false,
      model: "qwen3-rerank",
    });
    expect(stack.egressHosts).toEqual(["http://localhost:4000"]);
    expect(JSON.stringify(stack.diagnostics)).not.toContain("shared-secret");
  });

  test("model-stack-env introduces zero new CORTEX_* env vars", () => {
    const source = readFileSync(
      new URL("../../core/src/model-stack-env.ts", import.meta.url),
      "utf8",
    );
    const frozen = new Set([
      "CORTEX_AUTO_ENRICH",
      "CORTEX_DECISION_MODEL",
      "CORTEX_EMBEDDING_API_KEY",
      "CORTEX_EMBEDDING_BASE_URL",
      "CORTEX_EMBEDDING_DIM",
      "CORTEX_EMBEDDING_MODEL",
      "CORTEX_EMBEDDING_MULTIMODAL",
      "CORTEX_EMBEDDING_ONNX_PRESET",
      "CORTEX_EMBED_CONCURRENCY",
      "CORTEX_INGEST_API_KEY",
      "CORTEX_INGEST_BASE_URL",
      "CORTEX_INGEST_CONCURRENCY",
      "CORTEX_INGEST_MODEL",
      "CORTEX_LLM_API_KEY",
      "CORTEX_LLM_BASE_URL",
      "CORTEX_RERANK",
      "CORTEX_RERANK_API_KEY",
      "CORTEX_RERANK_BASE_URL",
      "CORTEX_RERANK_MODEL",
    ]);
    const tokens = [...new Set(source.match(/\bCORTEX_[A-Z0-9_]+\b/g) ?? [])].filter(
      (name) => !name.endsWith("_"),
    );
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.filter((name) => !frozen.has(name))).toEqual([]);
  });
});

describe("p57 standalone MCP startup", () => {
  test("default env constructs the CPU reranker and omitted rerank actually executes on multiple candidates", async () => {
    const startup = track(
      createMcpEngineFromEnv({ dbPath: ":memory:", scopeId: "private", env: {} }),
    );
    expect(startup).toBeInstanceOf(CortexEngine);
    expect(startup.engine).toBe(startup);
    expect(startup.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(startup.scope.normalized).toBe(true);
    expect(startup.scope.exists).toBe(true);
    expect(startup.models.embedder).toBeInstanceOf(DeterministicMultilingualEmbedder);
    expect(startup.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(startup.defaultRerank).toBe(true);
    expect(startup.rerankerDiagnostics).toMatchObject({
      configuredMode: "cpu",
      effectiveMode: "cpu",
      degraded: false,
      model: "cpu",
    });

    await seedMultiCandidateCorpus(startup, startup.scopeId);
    const { decision, response } = await recallWithRerank(startup, undefined);
    expect(decision.rerank).toBe(true);
    expect(decision.defaulted).toBe(true);
    expect(decision.available).toBe(true);
    expect(response.status).toBe("ok");
    expect(response.stats.fusedCandidates).toBeGreaterThanOrEqual(2);
    expect(response.stats.reranked).toBe(true);
    expect(response.stats.rerankMs ?? 0).toBeGreaterThanOrEqual(0);
  });

  test("CORTEX_RERANK=off disables the reranker and reports honest reranked:false + diagnostic reason", async () => {
    const startup = track(
      createMcpEngineFromEnv({
        dbPath: ":memory:",
        scopeId: "scope:private",
        env: { CORTEX_RERANK: "off" },
      }),
    );
    expect(startup.reranker).toBeUndefined();
    expect(startup.defaultRerank).toBe(false);
    expect(startup.diagnostics.reranker).toMatchObject({
      configuredMode: "off",
      effectiveMode: "off",
      degraded: false,
      reason: "CORTEX_RERANK=off",
    });

    const omitted = resolveEffectiveMcpRerank(undefined, startup.rerankDefault);
    expect(omitted.rerank).toBe(false);
    expect(omitted.defaulted).toBe(true);
    expect(omitted.reason).toBe("CORTEX_RERANK=off");

    const explicit = resolveEffectiveMcpRerank(true, startup.rerankDefault);
    expect(explicit.rerank).toBe(false);
    expect(explicit.requested).toBe(true);
    expect(explicit.reason).toBe("CORTEX_RERANK=off");
    expect(explicit.available).toBe(false);

    await seedMultiCandidateCorpus(startup, startup.scopeId);
    const response = await startup.engine.recall({
      scopeId: startup.scopeId,
      query: QUERY,
      k: 5,
      rerank: true,
    });
    expect(response.status).toBe("ok");
    expect(response.stats.reranked).toBe(false);
  });

  test("explicit rerank:false cancels the default rerank even when the CPU reranker is loaded", async () => {
    const startup = track(
      createMcpEngineFromEnv({ dbPath: ":memory:", scopeId: "private", env: {} }),
    );
    expect(startup.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(startup.defaultRerank).toBe(true);

    await seedMultiCandidateCorpus(startup, startup.scopeId);
    const { decision, response } = await recallWithRerank(startup, false);
    expect(decision.rerank).toBe(false);
    expect(decision.requested).toBe(false);
    expect(decision.defaulted).toBe(false);
    expect(decision.available).toBe(true);
    expect(response.status).toBe("ok");
    expect(response.stats.reranked).toBe(false);

    // The same corpus with the startup default really does rerank.
    const reranked = await recallWithRerank(startup, undefined);
    expect(reranked.decision.rerank).toBe(true);
    expect(reranked.response.stats.reranked).toBe(true);
  });

  test("missing/invalid neural endpoint degrades truthfully and never claims neural mode", async () => {
    const missingModel = track(
      createMcpEngineFromEnv({
        dbPath: ":memory:",
        scopeId: "scope:private",
        env: {
          CORTEX_RERANK: "on",
          CORTEX_RERANK_BASE_URL: "http://127.0.0.1:9/v1",
        },
      }),
    );
    expect(missingModel.reranker).toBeInstanceOf(CpuCrossFeatureReranker);
    expect(missingModel.diagnostics.reranker.degraded).toBe(true);
    expect(missingModel.diagnostics.reranker.effectiveMode).toBe("cpu");
    expect(missingModel.diagnostics.reranker.configuredMode).toBe("gpu");
    expect(missingModel.diagnostics.reranker.reason).toContain("CORTEX_RERANK_MODEL");
    expect(missingModel.diagnostics.degraded).toBe(true);

    const invalidEndpoint = track(
      createMcpEngineFromEnv({
        dbPath: ":memory:",
        scopeId: "scope:private",
        env: {
          CORTEX_RERANK: "on",
          CORTEX_RERANK_BASE_URL: "not-a-url",
          CORTEX_RERANK_MODEL: "qwen-rerank",
        },
      }),
    );
    expect(invalidEndpoint.diagnostics.reranker.degraded).toBe(true);
    expect(invalidEndpoint.diagnostics.reranker.effectiveMode).toBe("cpu");
    expect(invalidEndpoint.diagnostics.reranker.effectiveMode).not.toBe("gpu");
    expect(invalidEndpoint.diagnostics.reranker.reason).toContain("CORTEX_RERANK_BASE_URL");

    await seedMultiCandidateCorpus(invalidEndpoint, invalidEndpoint.scopeId);
    const { response } = await recallWithRerank(invalidEndpoint, true);
    expect(response.status).toBe("ok");
    expect(response.stats.reranked).toBe(true);
    expect(invalidEndpoint.diagnostics.reranker.effectiveMode).toBe("cpu");
  });

  test("HTTP reranker runtime failure falls back to CPU and records truthful degraded diagnostics", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed: connection refused");
    }) as unknown as typeof fetch;
    try {
      const startup = track(
        createMcpEngineFromEnv({
          dbPath: ":memory:",
          scopeId: "scope:private",
          env: {
            CORTEX_RERANK: "on",
            CORTEX_RERANK_BASE_URL: "http://127.0.0.1:9/v1",
            CORTEX_RERANK_MODEL: "qwen-rerank",
          },
        }),
      );
      expect(startup.diagnostics.reranker).toMatchObject({
        configuredMode: "gpu",
        effectiveMode: "gpu",
        degraded: false,
      });

      await seedMultiCandidateCorpus(startup, startup.scopeId);
      const { response } = await recallWithRerank(startup, true);
      expect(response.status).toBe("ok");
      expect(response.stats.reranked).toBe(true);

      const diag = startup.diagnostics.reranker;
      expect(diag.degraded).toBe(true);
      expect(diag.effectiveMode).toBe("cpu");
      expect(diag.effectiveMode).not.toBe("gpu");
      expect(diag.reason).toContain("fetch failed");
      expect(startup.diagnostics.degraded).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("scope normalization maps private -> scope:private and diagnoses legacy ambiguity without merging", () => {
    const fresh = track(
      createMcpEngineFromEnv({ dbPath: ":memory:", scopeId: "private", env: {} }),
    );
    expect(fresh.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(fresh.scope).toMatchObject({
      requested: "private",
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      normalized: true,
      exists: true,
      ambiguous: false,
    });
    expect(fresh.getScope(DEFAULT_PRIVATE_SCOPE_ID)).toBeDefined();
    expect(fresh.getScope("private")).toBeUndefined();

    const canonical = track(
      createMcpEngineFromEnv({ dbPath: ":memory:", scopeId: "scope:private", env: {} }),
    );
    expect(canonical.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(canonical.scope.ambiguous).toBe(false);

    const ambiguousEngine = new CortexEngine({ dbPath: ":memory:" });
    engines.push(ambiguousEngine);
    ambiguousEngine.createScope({ id: "private", name: "Legacy private", kind: "private" });
    const resolution = resolveMcpScope(ambiguousEngine, "private");
    expect(resolution.ambiguous).toBe(true);
    expect(resolution.candidates).toEqual(["private", "scope:private"]);
    expect(resolution.reason).toContain("scope:private");
    expect(() => normalizeMcpScopeId(ambiguousEngine, "private")).toThrow(
      McpScopeAmbiguityError,
    );
    // Both rows survive untouched — nothing is merged or renamed.
    expect(ambiguousEngine.getScope("private")).toBeDefined();
    expect(ambiguousEngine.getScope(DEFAULT_PRIVATE_SCOPE_ID)).toBeDefined();

    const dir = mkdtempSync(join(tmpdir(), "cortex-p57-models-"));
    dirs.push(dir);
    const dbPath = join(dir, "cortex.db");
    const legacy = track(
      createMcpEngineFromEnv({ dbPath, scopeId: "scope:private", env: {} }),
    );
    legacy.createScope({ id: "private", name: "Legacy private", kind: "private" });
    legacy.close();

    let thrown: unknown;
    try {
      createMcpEngineFromEnv({ dbPath, scopeId: "private", env: {} });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(McpScopeAmbiguityError);
    const ambiguity = thrown as McpScopeAmbiguityError;
    expect(ambiguity.code).toBe("scope_ambiguous");
    expect(ambiguity.candidates).toEqual(["private", "scope:private"]);

    // Re-opening the same file preserves both scopes.
    const reopened = new CortexEngine({ dbPath });
    engines.push(reopened);
    expect(reopened.getScope("private")).toBeDefined();
    expect(reopened.getScope(DEFAULT_PRIVATE_SCOPE_ID)).toBeDefined();
  });

  test("startup-models.ts has zero imports from packages/cli", () => {
    const source = readFileSync(
      new URL("../src/startup-models.ts", import.meta.url),
      "utf8",
    );
    const specifiers = [
      ...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g),
    ].map((match) => match[1] as string);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier).not.toMatch(/(^|\/)(?:packages\/)?cli(\/|$)/u);
      expect(specifier).not.toMatch(/^@mocaos\/cortex(?:\/|$)/u);
      expect(specifier).not.toContain("../../cli");
    }
    expect(source).not.toContain("packages/cli");
  });
});
