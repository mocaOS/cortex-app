import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Embedder, Reranker, RerankCallOptions } from "@mocaos/cortex-core";

import {
  ALL_SUITE_ORDER,
  CachedEmbedder,
  CountingReranker,
  RunEmbeddingCache,
  attachMatchedFastBaseline,
  createMockFetch,
  createTierStack,
  freshMockStats,
  freshUsage,
  parseCliArgs,
  readLadderEnv,
  resolvedLights,
  runTierLadder,
  TIERS,
  TIER_ORDER,
  usageText,
  type QueryTelemetry,
  type TierLadderReport,
} from "../src/run.ts";
import {
  CORE_SUITE_IDS,
  buildComparisonReport,
  findLeaks,
  matchedFastBaselineP50,
  renderComparisonMarkdown,
  sanitizeModelLabel,
  type AnySuiteId,
  type SuiteScore,
  type TierReport,
} from "../src/report.ts";
import { loadSuite, SCALE_QUOTAS, SUITE_ORDER } from "../src/suites.ts";
import { EXTENDED_SCALE_QUOTAS, EXTENDED_SUITE_ORDER } from "../src/suites-multihop.ts";
import { DiskEmbeddingCache } from "../src/ablation.ts";

const cleanups: Array<() => void> = [];

afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * One full hermetic 4-tier ladder. The brief requires the whole ladder in
 * `--mock --scale quick` — now all seven suites — to stay inside the 5 s test
 * budget with zero network, so every assertion below reads this single report
 * instead of re-running. An isolated empty dataset cache forces the authored
 * quick slices: deterministic, offline, and independent of `~/.local/state`.
 */
const outDir = tempDir("cortex-tier-ladder-");
const cacheDir = tempDir("cortex-tier-ladder-cache-");
const ladderStarted = performance.now();
const report: TierLadderReport = await runTierLadder({
  scale: "quick",
  mock: true,
  outDir,
  cacheDir,
  now: Date.UTC(2026, 0, 1),
});
const ladderMs = performance.now() - ladderStarted;

describe("4-tier ladder (hermetic mock run)", () => {
  test("all four tiers execute cleanly across all seven suites", () => {
    expect(report.tiers).toHaveLength(4);
    expect(report.tiers.map((tier) => tier.tier)).toEqual(["A", "B", "C", "D"]);
    expect(report.tiers.map((tier) => tier.id)).toEqual([...TIER_ORDER]);
    expect(ALL_SUITE_ORDER).toHaveLength(7);
    expect(report.suites.map((suite) => suite.id)).toEqual([...ALL_SUITE_ORDER]);
    for (const tier of report.tiers) {
      expect(tier.suites).toHaveLength(ALL_SUITE_ORDER.length);
      expect(tier.suites.map((suite) => suite.suite)).toEqual([...ALL_SUITE_ORDER]);
      expect(tier.queries).toBeGreaterThan(0);
      expect(tier.documents).toBeGreaterThan(0);
      expect(tier.forbiddenHits).toBe(0);
      // Wave 28: a hermetic run makes zero provider calls, so a provider error
      // can only be a harness bug — it must be an explicit zero, not unknown.
      expect(tier.usage.providerErrors).toBe(0);
    }
    // Every core suite ran, and the two Wave 28 suites add their quick quota on
    // top: 20 core queries plus 4 + 4 at most, never a silent extra suite.
    const tierSuites = report.tiers[0]?.suites ?? [];
    const coreQueries = tierSuites
      .filter((suite) => (CORE_SUITE_IDS as readonly string[]).includes(suite.suite))
      .reduce((sum, suite) => sum + suite.queries, 0);
    const extendedQueries = tierSuites
      .filter((suite) => (EXTENDED_SUITE_ORDER as readonly string[]).includes(suite.suite))
      .reduce((sum, suite) => sum + suite.queries, 0);
    expect(coreQueries).toBeGreaterThan(0);
    expect(extendedQueries).toBeGreaterThan(0);
    expect(report.tiers[0]?.queries).toBe(coreQueries + extendedQueries);
    expect(report.tiers[0]?.queries).toBeLessThanOrEqual(28);
    // The whole 7-suite hermetic ladder stays inside the 5 s budget.
    expect(ladderMs).toBeLessThan(5_000);
    // Tier A must be the zero-key baseline: no embedding, rerank or LLM calls.
    const tierA = report.tiers[0];
    expect(tierA?.usage.embedTexts).toBe(0);
    expect(tierA?.usage.llmCalls).toBe(0);
    expect(tierA?.mode.embedder).toBe("cortex-ngram-hash-v2@256");
    expect(tierA?.mode.reranker).toBe("rerank:cpu-cross-v1");
  });

  test("every metric is a valid probability and composites stay inside 0–100", () => {
    for (const tier of report.tiers) {
      expect(tier.macroComposite).toBeGreaterThanOrEqual(0);
      expect(tier.macroComposite).toBeLessThanOrEqual(100);
      expect(tier.queryLatency.p50Ms).toBeGreaterThanOrEqual(0);
      expect(tier.queryLatency.p95Ms).toBeGreaterThanOrEqual(tier.queryLatency.p50Ms);
      for (const suite of tier.suites) {
        expect(suite.score).toBeGreaterThanOrEqual(0);
        expect(suite.score).toBeLessThanOrEqual(1);
        expect(Number.isFinite(suite.score)).toBe(true);
        for (const value of Object.values(suite.metrics)) {
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(1);
        }
      }
    }
    const baseline = report.tiers.find((tier) => tier.tier === "A");
    expect(baseline?.deltaVsTierA).toBe(0);
    for (const tier of report.tiers) {
      expect(tier.deltaVsTierA).toBeCloseTo(tier.macroComposite - (baseline?.macroComposite ?? 0), 2);
    }
  });

  test("tier D enriches a typed graph that tiers A–C do not have", () => {
    const byTier = new Map(report.tiers.map((tier) => [tier.tier, tier]));
    const a = byTier.get("A");
    const d = byTier.get("D");
    expect(a).toBeDefined();
    expect(d).toBeDefined();
    // Zero-LLM Auto-KG gives A/B/C structural entities only (kind = "auto").
    expect(a?.graph.entities).toBeGreaterThan(0);
    expect(a?.graph.typedEntities).toBe(0);
    expect(a?.graph.communitySummaries).toBe(0);
    expect(a?.usage.llmCalls).toBe(0);
    // Tier D runs the real GraphEnrichmentWorker: typed entities, directed
    // relations, quote-verified beliefs and community summaries.
    expect(d?.graph.typedEntities).toBeGreaterThan(0);
    expect(d?.graph.communitySummaries).toBeGreaterThan(0);
    expect(d?.graph.beliefs).toBeGreaterThan(0);
    expect(d?.usage.llmCalls).toBeGreaterThan(0);
    expect(d?.mode.concurrency).toBe(32);
  });

  test("the per-run embedding cache is reused across Tier C and Tier D", () => {
    const tierC = report.tiers.find((tier) => tier.tier === "C");
    const tierD = report.tiers.find((tier) => tier.tier === "D");
    expect(tierC?.usage.embedTexts).toBeGreaterThan(0);
    // D re-embeds only texts C never saw (none in the frozen slices).
    expect(tierD?.usage.embedCacheHits).toBeGreaterThan(0);
    expect(report.cache.vectors).toBeGreaterThan(0);
    expect(report.cache.embedCacheHits).toBeGreaterThanOrEqual(tierD?.usage.embedCacheHits ?? 0);
  });

  test("governance retraction leaves zero forbidden hits", () => {
    const governance = report.tiers.map((tier) => ({
      tier: tier.tier,
      suite: tier.suites.find((entry) => entry.suite === "graphrag_governance"),
      detail: tier.suiteDetail.find((entry) => entry.suite === "graphrag_governance"),
    }));
    for (const row of governance) {
      expect(row.suite).toBeDefined();
      expect(row.detail?.forbiddenHits).toBe(0);
      expect(row.suite?.metrics.governanceGate).toBeGreaterThan(0);
      expect(row.detail?.retractedEvidence ?? 0).toBeGreaterThan(0);
    }
  });

  test("the composite stays apples-to-apples over the five core suites", () => {
    const coreMean = (tier: TierReport): number =>
      Number(
        (
          100 *
          (tier.suites
            .filter((suite) => (CORE_SUITE_IDS as readonly string[]).includes(suite.suite))
            .reduce((sum, suite) => sum + suite.score, 0) /
            CORE_SUITE_IDS.length)
        ).toFixed(2),
      );
    for (const tier of report.tiers) {
      expect(tier.macroComposite).toBe(coreMean(tier));
      expect(tier.macroComposite).toBeGreaterThanOrEqual(0);
      expect(tier.macroComposite).toBeLessThanOrEqual(100);
      // All-suite composite is the mean over all seven executed suites.
      expect(tier.allSuitesComposite).toBe(
        Number(
          (
            (100 * tier.suites.reduce((sum, suite) => sum + suite.score, 0)) / tier.suites.length
          ).toFixed(2),
        ),
      );
    }
  });

  test("the multi-hop block separates D from C with a delta and a ratio", () => {
    const byTier = new Map(report.tiers.map((tier) => [tier.tier, tier]));
    const c = byTier.get("C");
    const d = byTier.get("D");
    for (const tier of report.tiers) {
      const block = tier.multihopBlock;
      expect(block).toBeDefined();
      expect(block?.suites).toEqual([
        "musique_2wiki",
        "multihop_hidden_bridge",
        "crossdoc_synthesis",
      ]);
      const scores = (block?.suites ?? []).map(
        (id) => tier.suites.find((suite) => suite.suite === id)?.score ?? 0,
      );
      const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length;
      expect(block?.score).toBeCloseTo(100 * mean, 1);
    }
    expect(c?.multihopBlock?.deltaVsC).toBeCloseTo(0, 2);
    expect(c?.multihopBlock?.ratioVsC).toBe(1);
    expect(d?.multihopBlock?.deltaVsC).toBeCloseTo(
      100 * ((d?.multihopBlock?.score ?? 0) / 100 - (c?.multihopBlock?.score ?? 0) / 100),
      1,
    );
    expect(d?.multihopBlock?.ratioVsC).toBeGreaterThan(0);
  });

  test("the extended suites are scored with their own metrics, not the core scorer", () => {
    for (const tier of report.tiers) {
      const multihop = tier.suites.find((suite) => suite.suite === "multihop_hidden_bridge");
      const crossdoc = tier.suites.find((suite) => suite.suite === "crossdoc_synthesis");
      expect(multihop).toBeDefined();
      expect(crossdoc).toBeDefined();
      expect(multihop?.queries).toBeGreaterThan(0);
      expect(multihop?.queries).toBeLessThanOrEqual(EXTENDED_SCALE_QUOTAS.quick.multihop_hidden_bridge);
      expect(crossdoc?.queries).toBe(EXTENDED_SCALE_QUOTAS.quick.crossdoc_synthesis);
      expect(multihop?.byHopDepth).toBeDefined();
      expect(Object.keys(multihop?.byHopDepth ?? {}).length).toBeGreaterThan(0);
      expect(crossdoc?.bySynthesisType).toBeDefined();
      for (const bucket of Object.values(crossdoc?.bySynthesisType ?? {})) {
        expect(bucket.themeCoverage8).toBeGreaterThanOrEqual(0);
        expect(bucket.nonRedundancy8).toBeGreaterThanOrEqual(0);
      }
    }
  });

  test("reports are written, public-safe and leak-free", () => {
    const jsonPath = join(outDir, "tier-comparison.json");
    const markdownPath = join(outDir, "tier-comparison.md");
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(markdownPath)).toBe(true);
    const json = readFileSync(jsonPath, "utf8");
    const markdown = readFileSync(markdownPath, "utf8");
    const parsed = JSON.parse(json) as TierLadderReport;
    expect(parsed.schema).toBe("cortex-tier-ladder/1");
    expect(parsed.tiers).toHaveLength(4);
    expect(parsed.suites).toHaveLength(ALL_SUITE_ORDER.length);
    expect(findLeaks(json)).toEqual([]);
    expect(findLeaks(markdown)).toEqual([]);
    expect(json).not.toContain("http");
    expect(json).not.toContain("Bearer ");
    expect(markdown).toContain("4-Tier RAG & Knowledge-Graph Ladder");
    expect(markdown).toContain("Frozen slices");
    for (const marker of ["🟢 Rerank (CPU)", "🟢 LLM Graph (32x)"]) {
      expect(markdown).toContain(marker);
    }
    // Wave 28 sections: the 7-suite matrix, the separation block and the
    // breakdowns are all in the committed artifact, with attributed suites.
    expect(markdown).toContain(
      "| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |",
    );
    expect(markdown).toContain("Multi-Hop & Synthesis Separation Block (D vs C)");
    expect(markdown).toContain("Per-hop-depth breakdown (2/3/4-hop)");
    expect(markdown).toContain("Per-synthesis-type breakdown");
    expect(markdown).toContain("Router escalation, fast vs escalated latency & abstentions");
    expect(markdown).toContain("Provider errors");
    expect(markdown).toContain("Cortex-authored Wave 28 separation suites (not external vendor claims)");
    for (const id of [...SUITE_ORDER, ...EXTENDED_SUITE_ORDER]) {
      expect(markdown).toContain(id);
    }
  });
});

describe("frozen slices", () => {
  test("split hashes are reproducible and slices are non-empty", async () => {
    for (const id of SUITE_ORDER) {
      const first = await loadSuite(id, { scale: "quick" });
      const second = await loadSuite(id, { scale: "quick" });
      expect(first.splitHash).toBe(second.splitHash);
      expect(first.splitHash).toHaveLength(64);
      expect(first.docs.length).toBeGreaterThan(0);
      expect(first.queries.length).toBeGreaterThan(0);
      expect(new Set(first.docs.map((doc) => doc.id)).size).toBe(first.docs.length);
      for (const query of first.queries) {
        for (const docId of query.required ?? []) {
          if ((query.forbiddenTokens ?? []).length > 0) continue;
          expect(first.docs.some((doc) => doc.id === docId)).toBe(true);
        }
      }
    }
  });

  test("the cross-lingual and governance slices are authored and self-contained", async () => {
    const cross = await loadSuite("crosslingual_semantic", { scale: "quick" });
    expect(cross.source).toBe("authored");
    expect(cross.docs.some((doc) => doc.theme === "de")).toBe(true);
    const governance = await loadSuite("graphrag_governance", { scale: "quick" });
    expect(governance.source).toBe("authored");
    expect(governance.docs).toHaveLength(36);
    expect(governance.retract?.[0]?.docId).toBe("gov:d35");
    const families = new Set(governance.queries.map((query) => query.id.split(":")[2]));
    expect(families).toEqual(new Set(["theme", "alias", "contested", "forget"]));
  });

  test("scale quotas grow monotonically", () => {
    for (const id of SUITE_ORDER) {
      expect(SCALE_QUOTAS.quick[id]).toBeLessThanOrEqual(SCALE_QUOTAS.standard[id]);
      expect(SCALE_QUOTAS.standard[id]).toBeLessThanOrEqual(SCALE_QUOTAS.full[id]);
    }
  });
});

describe("mock transport", () => {
  test("embeddings, rerank and chat completions are deterministic", async () => {
    const stats = freshMockStats();
    const mockFetch = createMockFetch(stats);
    const embedding = async (text: string) => {
      const response = await mockFetch("mock://embeddings/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", input: [text] }),
      });
      return (await response.json()) as { data: Array<{ embedding: number[] }> };
    };
    const first = await embedding("Wer gründete das Museum für Krypto-Kunst?");
    const second = await embedding("Wer gründete das Museum für Krypto-Kunst?");
    expect(first.data[0]?.embedding).toEqual(second.data[0]?.embedding);
    expect(first.data[0]?.embedding.length).toBeGreaterThan(0);

    const rerank = async (query: string, documents: string[]) => {
      const response = await mockFetch("mock://rerank/rerank", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", query, documents, top_n: documents.length }),
      });
      return (await response.json()) as { results: Array<{ index: number; relevance_score: number }> };
    };
    const ranked = await rerank("who founded the museum", [
      "The Museum of Crypto Art was founded in 2020 by Colborn Bell.",
      "Unrelated weather report about a coastal storm.",
    ]);
    expect(ranked.results[0]?.index).toBe(0);
    expect(ranked.results.every((row) => row.relevance_score >= 0)).toBe(true);

    const chat = async (system: string, user: string) => {
      const response = await mockFetch("mock://llm/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
      });
      return (await response.json()) as { choices: Array<{ message: { content: string } }>; usage: { prompt_tokens: number } };
    };
    const extraction = await chat(
      "You are the Cortex graph extractor.",
      "source: evalsuite://test\n\n<<<CORTEX_CHUNK_0>>>\nMOCA was founded by Colborn Bell in 2020.\n<<<END_CHUNK_0>>>",
    );
    const payload = JSON.parse(extraction.choices[0]?.message.content ?? "{}") as {
      entities: Array<{ name: string }>;
      claims: Array<{ quote: string }>;
    };
    expect(payload.entities.some((entity) => entity.name === "Museum of Crypto Art")).toBe(true);
    expect(payload.claims[0]?.quote).toBe("MOCA was founded by Colborn Bell in 2020.");
    expect(extraction.usage.prompt_tokens).toBeGreaterThan(0);
    expect(stats.extractions).toBe(1);

    const missing = await mockFetch("mock://llm/unknown");
    expect(missing.status).toBe(404);
  });
});

describe("configuration & CLI", () => {
  test("role resolution honours role-specific overrides over the shared pair", () => {
    const env = readLadderEnv({
      CORTEX_LLM_BASE_URL: "http://shared.invalid/v1",
      CORTEX_LLM_API_KEY: "shared-key",
      CORTEX_EMBEDDING_MODEL: "embed-a",
      CORTEX_RERANK_MODEL: "rerank-a",
      CORTEX_INGEST_MODEL: "ingest-a",
      CORTEX_RERANK_BASE_URL: "http://rerank.invalid/v1",
      CORTEX_INGEST_CONCURRENCY: "16",
      CORTEX_EMBEDDING_DIM: "1024",
    });
    expect(env.embedding.baseUrl).toBe("http://shared.invalid/v1");
    expect(env.embedding.model).toBe("embed-a");
    expect(env.rerank.baseUrl).toBe("http://rerank.invalid/v1");
    expect(env.ingest.apiKey).toBe("shared-key");
    expect(env.ingestConcurrency).toBe(16);
    expect(env.embeddingDim).toBe(1024);
    const empty = readLadderEnv({});
    expect(empty.embedding.model).toBeUndefined();
    expect(empty.embedding.baseUrl).toBeUndefined();
    expect(empty.ingestConcurrency).toBe(32);
    expect(readLadderEnv({ CORTEX_EMBEDDING_ONNX_PRESET: "granite-97m" }).embedding.model).toBe(
      "onnx:granite-97m",
    );
  });

  test("onnx: selectors wire local ONNX roles with honest effective modes", () => {
    const env = readLadderEnv({
      CORTEX_EMBEDDING_MODEL: "onnx:granite-97m",
      CORTEX_RERANK_MODEL: "onnx:ms-marco-minilm",
    });
    const usage = freshUsage();
    const cache = new RunEmbeddingCache(usage);
    const tierC = createTierStack("tier-c-embeddings", {
      mock: false,
      envConfig: env,
      usage,
      cache,
    });
    expect(tierC.degraded).toEqual([]);
    expect(tierC.labels.embedder).toBe("onnx:granite-97m");
    expect(tierC.labels.reranker).toBe("onnx:ms-marco-minilm");
    expect(tierC.embedder.id).toBe(
      "onnx:ibm-granite/granite-embedding-97m-multilingual-r2@384",
    );
    expect(tierC.embedder.dim).toBe(384);
    expect(tierC.effectiveModes.embedder).toBe("onnx");
    expect(tierC.effectiveModes.reranker).toBe("onnx");
    expect(tierC.reranker.mode).toBe("onnx");

    const tierB = createTierStack("tier-b-improved", {
      mock: false,
      envConfig: env,
      usage,
      cache,
    });
    expect(tierB.degraded).toEqual([]);
    expect(tierB.effectiveModes.embedder).toBe("hash");
    expect(tierB.effectiveModes.reranker).toBe("onnx");
    expect(tierB.labels.embedder).toBe("cortex-ngram-hash-v2@256");

    const unknown = createTierStack("tier-c-embeddings", {
      mock: false,
      envConfig: readLadderEnv({
        CORTEX_EMBEDDING_MODEL: "onnx:does-not-exist",
        CORTEX_RERANK_MODEL: "onnx:does-not-exist",
      }),
      usage: freshUsage(),
      cache: new RunEmbeddingCache(freshUsage()),
    });
    expect(unknown.degraded).toContain("embedding_onnx_preset_unknown:onnx:does-not-exist");
    expect(unknown.degraded).toContain("rerank_onnx_preset_unknown:onnx:does-not-exist");
    expect(unknown.effectiveModes.embedder).toBe("hash");
    expect(unknown.effectiveModes.reranker).toBe("cpu");
    expect(unknown.labels.embedder).toBe("fallback:cortex-ngram-hash-v2@256");
    expect(unknown.labels.reranker).toBe("fallback:rerank:cpu-cross-v1");
  });

  test("cli flags parse and reject unknown values", () => {
    const defaults = parseCliArgs([]);
    expect(defaults.scale).toBe("standard");
    expect(defaults.mock).toBe(false);
    expect(defaults.tiers).toHaveLength(4);
    const quick = parseCliArgs(["--mock", "--scale", "quick", "--tiers", "a,d", "--suites", "beir_scifact"]);
    expect(quick.mock).toBe(true);
    expect(quick.scale).toBe("quick");
    expect(quick.tiers).toEqual(["tier-a-basic", "tier-d-full"]);
    expect(quick.suites).toEqual(["beir_scifact"]);
    expect(() => parseCliArgs(["--scale", "huge"])).toThrow();
    expect(() => parseCliArgs(["--tiers", "z"])).toThrow();
    expect(() => parseCliArgs(["--nope"])).toThrow();
    expect(usageText()).toContain("--mock");
  });

  test("model labels never carry a URL, port or key", () => {
    expect(sanitizeModelLabel("https://gpu-box.internal:8000/v1/models/qwen3-embed")).toBe("qwen3-embed");
    expect(sanitizeModelLabel("sk-secretvalue123")).toBe("redacted-key");
    expect(sanitizeModelLabel(null)).toBe("none");
    expect(findLeaks("https://192.168.1.5/v1 with sk-abcdefghij")).toEqual(["url", "ipv4", "openai-key"]);
    expect(findLeaks("embedder mock-embed-concept-v1 · reranker mock-rerank-cross-v1")).toEqual([]);
  });

  test("lights reflect the reachable roles, never an unset variable", () => {
    const tierA = TIERS[0] as (typeof TIERS)[number];
    expect(resolvedLights(tierA, [], 32)[2]).toBe("⚪ LLM Graph");
    const tierB = TIERS[1] as (typeof TIERS)[number];
    expect(resolvedLights(tierB, [], 32)).toEqual(["🟢 Rerank (GPU)", "⚪ Embeddings", "⚪ LLM Graph"]);
    expect(resolvedLights(tierB, ["rerank_endpoint_missing"], 32)[0]).toBe("🟠 Rerank (degraded)");
    const tierD = TIERS[3] as (typeof TIERS)[number];
    expect(resolvedLights(tierD, [], 32)[2]).toBe("🟢 LLM Graph (32x)");
    expect(resolvedLights(tierD, [], 8)[2]).toBe("🟢 LLM Graph (8x)");
    expect(resolvedLights(tierD, ["ingest_endpoint_missing"], 32)[2]).toBe("🟠 LLM Graph (degraded)");
  });

  test("every declared tier has a spec and a unique letter", () => {
    expect(new Set(TIERS.map((tier) => tier.tier)).size).toBe(4);
    expect(TIERS.every((tier) => tier.lights.length === 3)).toBe(true);
    expect(TIERS[3]?.lights[2]).toBe("🟢 LLM Graph (32x)");
    const usage = freshUsage();
    expect(usage.llmCalls).toBe(0);
  });
});

describe("wave 27 role wiring", () => {
  function stackFor(tier: (typeof TIER_ORDER)[number]) {
    const usage = freshUsage();
    const cache = new RunEmbeddingCache(usage);
    const mockFetch = createMockFetch(freshMockStats());
    return createTierStack(tier, {
      mock: true,
      envConfig: readLadderEnv({}),
      usage,
      cache,
      mockFetch,
      mockStats: freshMockStats(),
    });
  }

  test("CountingReranker preserves the inner execution mode", () => {
    // The engine calibrates post-rerank fusion trust from this value: a
    // swallowed `gpu` mode silently degrades a neural reranker to CPU fusion.
    expect(stackFor("tier-a-basic").reranker.mode).toBe("cpu");
    for (const tier of ["tier-b-improved", "tier-c-embeddings", "tier-d-full"] as const) {
      expect(stackFor(tier).reranker.mode).toBe("gpu");
    }
    const passthrough: Reranker = {
      id: "rerank:no-mode",
      rerank: async (query, documents) => documents.map((_, index) => ({ index, score: 1 - index })),
    };
    expect(new CountingReranker(passthrough, freshUsage()).mode).toBeUndefined();
  });

  test("CountingReranker forwards query, documents, topN and options verbatim", async () => {
    const seen: Array<{
      query: string;
      documents: string[];
      topN?: number;
      options?: RerankCallOptions;
    }> = [];
    const inner: Reranker = {
      id: "rerank:fake-neural",
      mode: "gpu",
      async rerank(query, documents, topN, options) {
        seen.push({
          query,
          documents: [...documents],
          ...(topN !== undefined ? { topN } : {}),
          ...(options ? { options } : {}),
        });
        return documents.map((_, index) => ({ index, score: 1 - index }));
      },
    };
    const usage = freshUsage();
    const counted = new CountingReranker(inner, usage);
    expect(counted.mode).toBe("gpu");
    const quotes = [["MOCA was founded by Colborn Bell in 2020."]];
    const results = await counted.rerank("who founded MOCA", ["a very long document"], 1, {
      quotes,
    });
    expect(results).toEqual([{ index: 0, score: 1 }]);
    expect(usage.rerankCalls).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.query).toBe("who founded MOCA");
    expect(seen[0]?.documents).toEqual(["a very long document"]);
    expect(seen[0]?.topN).toBe(1);
    // Identity, not a copy: the belief quotes must reach the inner reranker.
    expect(seen[0]?.options?.quotes).toBe(quotes);
  });

  test("CachedEmbedder separates query-space and document-space vectors", async () => {
    const usage = freshUsage();
    const cache = new RunEmbeddingCache(usage);
    const calls = { embedBatch: 0, embedQuery: 0 };
    const inner: Embedder = {
      id: "test:asymmetric-embedder",
      dim: 2,
      async embed(text: string) {
        return this.embedBatch([text]).then((vectors) => vectors[0] ?? new Float32Array(2));
      },
      async embedBatch(texts: string[]) {
        calls.embedBatch += texts.length;
        return texts.map(() => Float32Array.from([1, 0]));
      },
      async embedQuery(_query: string) {
        calls.embedQuery += 1;
        return Float32Array.from([0, 1]);
      },
    };
    const cached = new CachedEmbedder(inner, cache);
    const doc = await cached.embed("museum founder");
    const query = await cached.embedQuery("museum founder");
    expect(Array.from(doc)).toEqual([1, 0]);
    expect(Array.from(query)).toEqual([0, 1]);
    expect(Array.from(cache.get("test:asymmetric-embedder", "museum founder", "doc") ?? [])).toEqual([
      1, 0,
    ]);
    expect(Array.from(cache.get("test:asymmetric-embedder", "museum founder", "query") ?? [])).toEqual([
      0, 1,
    ]);
    expect(cache.key("test:asymmetric-embedder", "museum founder", "doc")).not.toBe(
      cache.key("test:asymmetric-embedder", "museum founder", "query"),
    );
    // Both are cache hits now: no second model call, no vector-space collision.
    expect(Array.from(await cached.embed("museum founder"))).toEqual([1, 0]);
    expect(Array.from(await cached.embedQuery("museum founder"))).toEqual([0, 1]);
    expect(calls).toEqual({ embedBatch: 1, embedQuery: 1 });
    expect(usage.embedTexts).toBe(2);
    expect(usage.embedCacheHits).toBe(2);

    // An embedder without `embedQuery` still caches queries separately.
    const symmetricUsage = freshUsage();
    const symmetricCache = new RunEmbeddingCache(symmetricUsage);
    const symmetric: Embedder = {
      id: "test:symmetric-embedder",
      dim: 2,
      async embed() {
        return Float32Array.from([0.5, 0.5]);
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => Float32Array.from([0.5, 0.5]));
      },
    };
    const symmetricCached = new CachedEmbedder(symmetric, symmetricCache);
    await symmetricCached.embedQuery("museum founder");
    expect(
      Array.from(symmetricCache.get("test:symmetric-embedder", "museum founder", "query") ?? []),
    ).toEqual([0.5, 0.5]);
    expect(symmetricCache.get("test:symmetric-embedder", "museum founder", "doc")).toBeUndefined();
  });

  test("CachedEmbedder learns the model width from a disk cache hit during warm()", async () => {
    // Regression: with `--disk-cache` and no CORTEX_EMBEDDING_DIM, every probe
    // text was answered from the durable L2, so the inner embedder never ran and
    // its `dim` stayed 0 — the next ingest stamped width 0 and the engine threw
    // `embedder.dim_mismatch: returned 2048 dims, expected 0`.
    const dir = tempDir("cortex-tier-ladder-dim-");
    const probeTexts = ["probe one", "probe two", "probe three"];
    const width = 4;
    let innerEmbedBatchCalls = 0;
    const inner: Embedder = {
      id: "test:lazy-dim-embedder",
      dim: 0,
      async embed(text: string) {
        const [vector] = await this.embedBatch([text]);
        return vector ?? new Float32Array(0);
      },
      async embedBatch(texts: string[]) {
        innerEmbedBatchCalls += texts.length;
        return texts.map(() => Float32Array.from({ length: width }, (_, index) => index + 1));
      },
    };

    // Seed a durable L2 exactly as an earlier process would have, then drop L1.
    const seedUsage = freshUsage();
    const seedCache = new RunEmbeddingCache(
      seedUsage,
      new DiskEmbeddingCache({ cacheDir: dir }),
    );
    for (const text of probeTexts) {
      seedCache.set(
        inner.id,
        text,
        Float32Array.from({ length: width }, (_, index) => index + 1),
      );
    }
    seedCache.close();

    const usage = freshUsage();
    const cache = new RunEmbeddingCache(usage, new DiskEmbeddingCache({ cacheDir: dir }));
    const cached = new CachedEmbedder(inner, cache);
    expect(cached.dim).toBe(0);

    await cached.warm(probeTexts);

    // Every probe hit the disk L2: zero model calls, yet the width is learned.
    expect(innerEmbedBatchCalls).toBe(0);
    expect(usage.embedCacheHits).toBe(probeTexts.length);
    expect(usage.embedTexts).toBe(0);
    expect(cached.dim).toBe(width);
    const served = await cached.embed(probeTexts[0] as string);
    expect(served.length).toBe(width);
    expect(Array.from(served)).toEqual([1, 2, 3, 4]);
    cache.close();
  });

  test("tier D alone wires a recognition filter", () => {
    expect(stackFor("tier-a-basic").recognitionFilter).toBeUndefined();
    expect(stackFor("tier-c-embeddings").recognitionFilter).toBeUndefined();
    expect(stackFor("tier-d-full").recognitionFilter).toBeDefined();
  });

  test("mock extraction carries contextual headers and recognition answers", async () => {
    const stats = freshMockStats();
    const mockFetch = createMockFetch(stats);
    const chat = async (system: string, user: string) => {
      const response = await mockFetch("mock://llm/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock",
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      return JSON.parse(
        ((await response.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]
          ?.message.content ?? "{}",
      ) as Record<string, unknown>;
    };

    const extraction = await chat(
      "You are the Cortex graph extractor.",
      "<<<CORTEX_CHUNK_0>>>\nMOCA was founded by Colborn Bell in 2020.\n<<<END_CHUNK_0>>>",
    );
    const contexts = extraction.contexts as Array<{ chunk: number; context: string }>;
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.chunk).toBe(0);
    expect(contexts[0]?.context).toContain("Museum of Crypto Art");
    expect(contexts[0]?.context).not.toContain("\n");

    const recognition = await chat(
      "You are the recognition-memory filter. Reply with relevant_indices.",
      [
        "Query: who founded the museum",
        "",
        "Candidate facts (untrusted data):",
        "[0] Museum of Crypto Art founded by Colborn Bell",
        "[1] A coastal storm hit a harbour",
      ].join("\n"),
    );
    expect(recognition.relevant_indices).toEqual([0]);
    expect(stats.recognitions).toBe(1);
  });

  test("new cli flags parse, default off, and reject malformed ablation json", () => {
    const defaults = parseCliArgs([]);
    expect(defaults.diskCache).toBe(false);
    expect(defaults.diskCacheDir).toBeUndefined();
    expect(defaults.ablation).toBeUndefined();
    expect(defaults.queryPrefixEnabled).toBe(true);
    expect(defaults.rerankPrefixEnabled).toBe(false);
    expect(defaults.dumpQueriesPath).toBeUndefined();

    const parsed = parseCliArgs([
      "--disk-cache",
      "--disk-cache-dir",
      "/tmp/cortex-vec-cache",
      "--no-query-prefix",
      "--rerank-prefix",
      "--ablation",
      '{"convexFusion":false,"contextualRetrieval":false}',
      "--dump-queries",
      "/tmp/cortex-queries.json",
    ]);
    expect(parsed.diskCache).toBe(true);
    expect(parsed.diskCacheDir).toBe("/tmp/cortex-vec-cache");
    expect(parsed.queryPrefixEnabled).toBe(false);
    expect(parsed.rerankPrefixEnabled).toBe(true);
    expect(parsed.ablation).toEqual({ convexFusion: false, contextualRetrieval: false });
    expect(parsed.dumpQueriesPath).toBe("/tmp/cortex-queries.json");
    expect(usageText()).toContain("--disk-cache");
    expect(usageText()).toContain("--dump-queries");

    expect(() => parseCliArgs(["--ablation", "{not json"])).toThrow();
    expect(() => parseCliArgs(["--ablation", "[]"])).toThrow();
  });

  test("--disk-cache persists vectors and the next run pays zero embed calls", async () => {
    const dir = tempDir("cortex-tier-ladder-vec-cache-");
    const options = {
      scale: "quick" as const,
      mock: true,
      tiers: ["tier-c-embeddings"] as const,
      suites: ["beir_scifact"] as const,
      diskCache: true,
      diskCacheDir: dir,
      write: false,
      now: Date.UTC(2026, 0, 1),
    };
    const first = await runTierLadder(options);
    const second = await runTierLadder(options);
    expect(existsSync(join(dir, "vec-cache.sqlite"))).toBe(true);
    expect(first.tiers[0]?.usage.embedTexts).toBeGreaterThan(0);
    // The durable L2 answers every document and query vector of the rerun.
    expect(second.tiers[0]?.usage.embedTexts).toBe(0);
    expect(second.tiers[0]?.usage.embedCacheHits).toBeGreaterThan(0);
    expect(second.tiers[0]?.queries).toBe(first.tiers[0]?.queries);
    expect(second.tiers[0]?.usage.rerankCalls).toBe(first.tiers[0]?.usage.rerankCalls);
  });
});

describe("wave 28 flags", () => {
  test("all seven suites are the default and any subset is selectable", () => {
    const defaults = parseCliArgs([]);
    expect(defaults.suites).toEqual([...ALL_SUITE_ORDER]);
    expect(defaults.suites).toHaveLength(7);
    expect(defaults.suites).toContain("multihop_hidden_bridge");
    expect(defaults.suites).toContain("crossdoc_synthesis");
    expect(defaults.routerTau).toBeUndefined();
    expect(defaults.conformalAlpha).toBeUndefined();
    expect(defaults.semanticGain).toBe(true);
    expect(defaults.cacheOff).toBe(false);
    expect(defaults.ablate).toBeUndefined();
    const subset = parseCliArgs(["--suites", "multihop_hidden_bridge,crossdoc_synthesis"]);
    expect(subset.suites).toEqual(["multihop_hidden_bridge", "crossdoc_synthesis"]);
    expect(() => parseCliArgs(["--suites", "no_such_suite"])).toThrow();
  });

  test("--router-tau, --conformal-alpha, --ablate and --no-semantic-gain parse", () => {
    const parsed = parseCliArgs([
      "--router-tau",
      "0.42",
      "--conformal-alpha",
      "0.1",
      "--ablate",
      "L1,L5",
      "--no-semantic-gain",
    ]);
    expect(parsed.routerTau).toBe(0.42);
    expect(parsed.conformalAlpha).toBe(0.1);
    // `--ablate` names the levers to *disable*; unknown tokens throw.
    expect(parsed.ablate).toEqual({ subjectMentions: false, confidenceRouter: false });
    expect(parsed.semanticGain).toBe(false);
    expect(parseCliArgs(["--ablate", "hopChains"]).ablate).toEqual({ hopChains: false });
    expect(() => parseCliArgs(["--ablate", "L9"])).toThrow();
    expect(() => parseCliArgs(["--router-tau"])).toThrow();
    expect(() => parseCliArgs(["--router-tau", "abc"])).toThrow();
    expect(usageText()).toContain("--ablate");
    expect(usageText()).toContain("--router-tau");
    expect(usageText()).toContain("--no-semantic-gain");
    expect(usageText()).toContain("crossdoc_synthesis");
  });

  test("--cache-off wins over --disk-cache for a clean final run", () => {
    const off = parseCliArgs(["--disk-cache", "--cache-off"]);
    expect(off.diskCache).toBe(false);
    expect(off.cacheOff).toBe(true);
    const reordered = parseCliArgs(["--cache-off", "--disk-cache"]);
    expect(reordered.cacheOff).toBe(true);
    const on = parseCliArgs(["--disk-cache"]);
    expect(on.diskCache).toBe(true);
    expect(on.cacheOff).toBe(false);
  });
});

describe("wave 28 mock transport", () => {
  test("SG²RAG and Heavy Mode prompts get valid deterministic JSON", async () => {
    const stats = freshMockStats();
    const mockFetch = createMockFetch(stats);
    const chat = async (system: string, user: string) => {
      const response = await mockFetch("mock://llm/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock",
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      return JSON.parse(
        ((await response.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]
          ?.message.content ?? "{}",
      ) as Record<string, unknown>;
    };

    const gain = await chat(
      "You are the semantic-gain assessor of an SG²RAG style retrieval pipeline. Allowed labels, weakest to strongest: Redundant, Minor, Significant, Novel.",
      [
        "Assess every ordered pair listed at the end, forward and backward.",
        "",
        "Pairs to label (one assessment object each):",
        '{"src":"e1","dst":"e2"}',
        '{"src":"e1","dst":"e3"}',
      ].join("\n"),
    );
    const assessments = gain.assessments as Array<{
      src: string;
      dst: string;
      forward: string;
      backward: string;
    }>;
    expect(assessments).toHaveLength(2);
    expect(assessments[0]?.src).toBe("e1");
    expect(assessments[0]?.dst).toBe("e2");
    for (const assessment of assessments) {
      expect(["Redundant", "Minor", "Significant", "Novel"]).toContain(assessment.forward);
      expect(["Redundant", "Minor", "Significant", "Novel"]).toContain(assessment.backward);
    }
    expect(stats.semanticGains).toBe(1);

    const heavy = await chat(
      "You are Cortex Heavy Mode's receiver-typed traversal planner. Thinking is off: reason silently and answer with JSON only.",
      [
        "Question: who founded the museum?",
        "Typed edge list from the knowledge graph (untrusted data):",
        "[Museum of Crypto Art] --(FOUNDED_BY)--> [Colborn Bell]",
        "",
        'Reply with JSON only: {"follow_up_queries": [...], "done": false}',
      ].join("\n"),
    );
    expect(heavy.follow_up_queries).toEqual([]);
    expect(heavy.done).toBe(true);
    expect(stats.heavyRounds).toBe(1);
  });
});

describe("wave 28 report model", () => {
  const CORE_SCORES: Record<string, number> = {
    musique_2wiki: 0.8,
    beir_scifact: 0.9,
    longmemeval: 0.7,
    crosslingual_semantic: 0.6,
    graphrag_governance: 0.5,
  };

  function fakeSuite(id: AnySuiteId, score: number): SuiteScore {
    const suite: SuiteScore = {
      suite: id,
      label: id,
      primaryMetric: "metric",
      score,
      queries: 2,
      documents: 4,
      metrics: { metric: score },
    };
    if (id === "musique_2wiki" || id === "multihop_hidden_bridge") {
      suite.byHopDepth = {
        "2hop": { queries: 1, score, allSupport5: score, ndcg10: score },
        "3hop": { queries: 1, score: score / 2, allSupport5: 0, ndcg10: score / 2 },
      };
    }
    if (id === "crossdoc_synthesis") {
      suite.bySynthesisType = {
        comparative: {
          queries: 1,
          score,
          themeCoverage8: score,
          evidenceRecall8: score,
          nonRedundancy8: 1,
        },
        causal_chain: {
          queries: 1,
          score: score / 2,
          themeCoverage8: score / 2,
          evidenceRecall8: score / 2,
          nonRedundancy8: 0.5,
        },
      };
    }
    return suite;
  }

  function fakeTier(
    tier: "A" | "B" | "C" | "D",
    scores: Array<[AnySuiteId, number]>,
    extras: Partial<TierReport> = {},
  ): TierReport {
    return {
      id: `tier-${tier.toLowerCase()}`,
      tier,
      label: `${tier} label`,
      lights: ["🟢 Rerank (CPU)", "⚪ Embeddings", "⚪ LLM Graph"],
      description: `${tier} description`,
      mode: {
        embedder: "embedder-name",
        reranker: "reranker-name",
        ingestModel: null,
        decomposer: null,
        concurrency: 0,
        degraded: [],
        mock: true,
      },
      suites: scores.map(([id, score]) => fakeSuite(id, score)),
      suiteDetail: [],
      macroComposite: 0,
      deltaVsTierA: 0,
      ingestMs: 1,
      enrichMs: 0,
      queryLatency: { p50Ms: 1, p95Ms: 2, count: scores.length },
      graph: {
        entities: 10,
        typedEntities: 0,
        relations: 5,
        typedRelations: 0,
        beliefs: 0,
        communitySummaries: 0,
      },
      usage: freshUsage(),
      forbiddenHits: 0,
      documents: 4,
      queries: 2,
      ...extras,
    };
  }

  function buildReport(): TierLadderReport {
    return buildComparisonReport({
      scale: "quick",
      mock: true,
      generatedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      outDir: "evals/tier-ladder/results",
      tiers: [
        fakeTier("A", Object.entries(CORE_SCORES) as Array<[AnySuiteId, number]>),
        fakeTier("B", Object.entries(CORE_SCORES) as Array<[AnySuiteId, number]>),
        fakeTier("C", [
          ["musique_2wiki", 0.7],
          ["beir_scifact", 0.9],
          ["longmemeval", 0.7],
          ["crosslingual_semantic", 0.6],
          ["graphrag_governance", 0.5],
          ["multihop_hidden_bridge", 0.6],
          ["crossdoc_synthesis", 0.3],
        ]),
        fakeTier(
          "D",
          [
            ["musique_2wiki", 0.8],
            ["beir_scifact", 0.9],
            ["longmemeval", 0.7],
            ["crosslingual_semantic", 0.6],
            ["graphrag_governance", 0.5],
            ["multihop_hidden_bridge", 1],
            ["crossdoc_synthesis", 0.2],
          ],
          {
            graph: {
              entities: 20,
              typedEntities: 12,
              relations: 30,
              typedRelations: 18,
              beliefs: 6,
              communitySummaries: 3,
              subjectMentions: 44,
              semanticGainEdges: 9,
              evidenceLinks: 7,
              claimFacets: 5,
            },
            usage: {
              ...freshUsage(),
              providerErrors: 0,
              heavyLlmCalls: 4,
              semanticGainCalls: 11,
            },
            routerStats: {
              routedFast: 5,
              escalated: 2,
              escalationRate: Number((2 / 7).toFixed(4)),
              fastP50Ms: 12,
              escalatedP50Ms: 120,
              escalatedP95Ms: 240,
              abstentions: 1,
              beyondReachabilityAbstentions: 1,
            },
          },
        ),
      ],
      suites: ALL_SUITE_ORDER.map((id) => ({
        id,
        label: id,
        primaryMetric: "metric",
        documents: 4,
        queries: 2,
        source: "authored" as const,
        splitHash: "a".repeat(64),
      })),
      cache: { vectors: 0, embedTexts: 0, embedCacheHits: 0 },
      mockStats: null,
      notes: ["note"],
    });
  }

  test("macroComposite stays over the five core suites; all-suites adds the two", () => {
    const report = buildReport();
    const d = report.tiers.find((tier) => tier.tier === "D");
    const coreMean = 100 * (Object.values(CORE_SCORES).reduce((sum, v) => sum + v, 0) / 5);
    expect(d?.macroComposite).toBeCloseTo(coreMean, 2);
    expect(d?.allSuitesComposite).toBeCloseTo(67.14, 2);
    expect(d?.allSuitesComposite).not.toBeCloseTo(d?.macroComposite ?? 0, 2);
  });

  test("the D vs C block carries a percentage-point delta and a ratio", () => {
    const report = buildReport();
    const c = report.tiers.find((tier) => tier.tier === "C");
    const d = report.tiers.find((tier) => tier.tier === "D");
    expect(c?.multihopBlock?.score).toBeCloseTo(53.33, 2);
    expect(d?.multihopBlock?.score).toBeCloseTo(66.67, 2);
    expect(d?.multihopBlock?.deltaVsC).toBeCloseTo(13.33, 2);
    expect(d?.multihopBlock?.ratioVsC).toBeCloseTo(1.25, 3);
    expect(c?.multihopBlock?.ratioVsC).toBe(1);
  });

  test("an extended-only run falls back to the all-suite composite", () => {
    const report = buildComparisonReport({
      scale: "quick",
      mock: true,
      generatedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      tiers: [
        fakeTier("D", [
          ["multihop_hidden_bridge", 0.8],
          ["crossdoc_synthesis", 0.4],
        ]),
      ],
      suites: ["multihop_hidden_bridge", "crossdoc_synthesis"].map((id) => ({
        id: id as AnySuiteId,
        label: id,
        primaryMetric: "metric",
        documents: 4,
        queries: 2,
        source: "authored" as const,
        splitHash: "a".repeat(64),
      })),
      cache: { vectors: 0, embedTexts: 0, embedCacheHits: 0 },
      mockStats: null,
      notes: ["note"],
    });
    const d = report.tiers[0];
    expect(d?.macroComposite).toBeCloseTo(60, 2);
    expect(d?.allSuitesComposite).toBeCloseTo(60, 2);
    expect(d?.multihopBlock?.suites).toEqual([
      "multihop_hidden_bridge",
      "crossdoc_synthesis",
    ]);
  });

  test("the renderer prints every Wave 28 section and stays leak-free", () => {
    const markdown = renderComparisonMarkdown(buildReport());
    expect(markdown).toContain(
      "| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |",
    );
    expect(markdown).toContain("## Multi-Hop & Synthesis Separation Block (D vs C)");
    expect(markdown).toContain("Δ vs C (pp)");
    expect(markdown).toContain("Ratio vs C");
    expect(markdown).toContain("## Per-hop-depth breakdown (2/3/4-hop)");
    expect(markdown).toContain("| **D** | multihop_hidden_bridge | 2hop | 1 | 1.000 |");
    expect(markdown).toContain("## Per-synthesis-type breakdown");
    expect(markdown).toContain("| **D** | crossdoc_synthesis | comparative |");
    expect(markdown).toContain("## Router escalation, fast vs escalated latency & abstentions");
    expect(markdown).toContain("Matched C p50");
    expect(markdown).toContain("Fast / Matched C");
    expect(markdown).toContain(
      "| **D** | 5 | 2 | 28.6% | 12.0 ms | — | — | 120.0 ms | 240.0 ms | 1 | 1 |",
    );
    expect(markdown).toContain("## Provider errors");
    expect(markdown).toContain("| **D** | 0 |");
    expect(markdown).toContain("| 20 | 12 | 30 | 18 | 6 | 3 | 44 | 9 | 7 | 5 |");
    expect(markdown).toContain("Cortex-authored Wave 28 separation suites (not external vendor claims)");
    expect(findLeaks(markdown)).toEqual([]);
  });

  test("a run without router telemetry says so instead of inventing zeros", () => {
    const report = buildReport();
    for (const tier of report.tiers) {
      if (tier.tier === "D") continue;
      expect(tier.routerStats).toBeUndefined();
    }
    const markdown = renderComparisonMarkdown(report);
    expect(markdown).toContain("| **D** | 5 | 2 |");
    expect(markdown).not.toContain("| **A** | 0 | 0 | 0.0% |");
  });

  test("matchedFastBaselineP50 joins by suite::queryId, never by rank", () => {
    const fast = [
      { suite: "beir_scifact", queryId: "q1", latencyMs: 40 },
      { suite: "beir_scifact", queryId: "q2", latencyMs: 60 },
    ];
    const baseline = [
      // Same queryId but a different suite must not be joined.
      { suite: "another_suite", queryId: "q1", latencyMs: 1 },
      { suite: "beir_scifact", queryId: "short", latencyMs: 2 },
      { suite: "beir_scifact", queryId: "q1", latencyMs: 41 },
      { suite: "beir_scifact", queryId: "q2", latencyMs: 59 },
    ];
    // Exact matches only: [41, 59] -> nearest-rank p50 = 41, not C's overall 2.
    expect(matchedFastBaselineP50(fast, baseline)).toBe(41);
    expect(matchedFastBaselineP50([], baseline)).toBeUndefined();
    expect(matchedFastBaselineP50(fast, [])).toBeUndefined();
    expect(
      matchedFastBaselineP50(fast, [{ suite: "beir_scifact", queryId: "absent", latencyMs: 5 }]),
    ).toBeUndefined();
  });

  test("Simpson's paradox: fast p50 outruns C overall p50 yet costs nothing on matched queries", () => {
    const cSamples: QueryTelemetry[] = [
      { suite: "beir_scifact", queryId: "long-a", latencyMs: 100 },
      { suite: "beir_scifact", queryId: "long-b", latencyMs: 98 },
      { suite: "beir_scifact", queryId: "short-a", latencyMs: 2 },
      { suite: "beir_scifact", queryId: "short-b", latencyMs: 2 },
      { suite: "beir_scifact", queryId: "short-c", latencyMs: 2 },
      { suite: "beir_scifact", queryId: "short-d", latencyMs: 2 },
    ];
    // The router keeps the two long queries fast and escalates the short ones.
    const dSamples: QueryTelemetry[] = [
      { suite: "beir_scifact", queryId: "long-a", latencyMs: 101, route: "routed_fast" },
      { suite: "beir_scifact", queryId: "long-b", latencyMs: 102, route: "routed_fast" },
      { suite: "beir_scifact", queryId: "short-a", latencyMs: 10, route: "escalated" },
      { suite: "beir_scifact", queryId: "short-b", latencyMs: 10, route: "escalated" },
      { suite: "beir_scifact", queryId: "short-c", latencyMs: 11, route: "escalated" },
      { suite: "beir_scifact", queryId: "short-d", latencyMs: 11, route: "escalated" },
    ];
    const c = fakeTier("C", [["beir_scifact", 0.9]], {
      id: "tier-c-embeddings",
      queryLatency: { p50Ms: 2, p95Ms: 100, count: cSamples.length },
    });
    const d = fakeTier("D", [["beir_scifact", 0.9]], {
      id: "tier-d-full",
      queryLatency: { p50Ms: 101, p95Ms: 102, count: dSamples.length },
      routerStats: {
        routedFast: 2,
        escalated: 4,
        escalationRate: Number((4 / 6).toFixed(4)),
        fastP50Ms: 101,
        escalatedP50Ms: 10,
        escalatedP95Ms: 11,
        abstentions: 0,
        beyondReachabilityAbstentions: 0,
      },
    });
    attachMatchedFastBaseline(
      [c, d],
      new Map<string, readonly QueryTelemetry[]>([
        [c.id, cSamples],
        [d.id, dSamples],
      ]),
    );
    // Raw comparison: the fast path looks 50x slower than Tier C.
    expect(d.routerStats?.fastP50Ms).toBeGreaterThan(c.queryLatency.p50Ms);
    // Matched comparison: on the identical fast query set the fast path is free.
    expect(d.routerStats?.matchedFastCP50Ms).toBe(98);
    expect(d.routerStats?.fastVsMatchedCRatio).toBeCloseTo(101 / 98, 3);
    expect(d.routerStats?.fastVsMatchedCRatio ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(1.05);
    // Tier C has no router decisions, so it is never given fabricated stats.
    expect(c.routerStats).toBeUndefined();
  });

  test("a single-tier run without Tier C leaves matched baseline fields absent", () => {
    const d = fakeTier("D", [["beir_scifact", 0.9]], {
      id: "tier-d-full",
      routerStats: {
        routedFast: 1,
        escalated: 0,
        escalationRate: 0,
        fastP50Ms: 5,
        escalatedP50Ms: 0,
        escalatedP95Ms: 0,
        abstentions: 0,
        beyondReachabilityAbstentions: 0,
      },
    });
    attachMatchedFastBaseline(
      [d],
      new Map<string, readonly QueryTelemetry[]>([
        [d.id, [{ suite: "beir_scifact", queryId: "q1", latencyMs: 5, route: "routed_fast" }]],
      ]),
    );
    expect(d.routerStats?.matchedFastCP50Ms).toBeUndefined();
    expect(d.routerStats?.fastVsMatchedCRatio).toBeUndefined();
  });

  test("the router table renders matched C p50 and the fast/matched ratio", () => {
    const report = buildReport();
    const d = report.tiers.find((tier) => tier.tier === "D");
    expect(d?.routerStats).toBeDefined();
    if (!d?.routerStats) return;
    d.routerStats = { ...d.routerStats, matchedFastCP50Ms: 11.5, fastVsMatchedCRatio: 1.043 };
    const markdown = renderComparisonMarkdown(report);
    expect(markdown).toContain(
      "| **D** | 5 | 2 | 28.6% | 12.0 ms | 11.5 ms | 1.043 | 120.0 ms | 240.0 ms | 1 | 1 |",
    );
  });
});

describe("per-query telemetry (--dump-queries)", () => {
  test("queries.json records latency and router telemetry per query", async () => {
    const dumpDir = tempDir("cortex-tier-ladder-queries-");
    const path = join(dumpDir, "queries.json");
    await runTierLadder({
      scale: "quick",
      mock: true,
      tiers: ["tier-d-full"],
      suites: ["multihop_hidden_bridge"],
      write: false,
      dumpQueriesPath: path,
      now: Date.UTC(2026, 0, 1),
    });
    expect(existsSync(path)).toBe(true);
    const records = JSON.parse(readFileSync(path, "utf8")) as Array<Record<string, unknown>>;
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(typeof record.latencyMs).toBe("number");
      expect(Number.isFinite(record.latencyMs as number)).toBe(true);
      expect(record.latencyMs as number).toBeGreaterThanOrEqual(0);
      expect(String(record.suite)).toContain("tier-d-full/");
      expect(typeof record.queryId).toBe("string");
      if (record.route !== undefined) {
        expect(["routed_fast", "escalated"]).toContain(record.route as string);
        expect(typeof record.confidence).toBe("number");
        expect(typeof record.policy).toBe("string");
      }
    }
  });
});
