import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createMockFetch,
  freshMockStats,
  freshUsage,
  parseCliArgs,
  readLadderEnv,
  resolvedLights,
  runTierLadder,
  TIERS,
  TIER_ORDER,
  usageText,
  type TierLadderReport,
} from "../src/run.ts";
import { findLeaks, sanitizeModelLabel } from "../src/report.ts";
import { loadSuite, SCALE_QUOTAS, SUITE_ORDER } from "../src/suites.ts";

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
 * `--mock --scale quick` to stay inside the 5 s test budget with zero network,
 * so every assertion below reads this single report instead of re-running.
 */
const outDir = tempDir("cortex-tier-ladder-");
const report: TierLadderReport = await runTierLadder({
  scale: "quick",
  mock: true,
  outDir,
  now: Date.UTC(2026, 0, 1),
});

describe("4-tier ladder (hermetic mock run)", () => {
  test("all four tiers execute cleanly", () => {
    expect(report.tiers).toHaveLength(4);
    expect(report.tiers.map((tier) => tier.tier)).toEqual(["A", "B", "C", "D"]);
    expect(report.tiers.map((tier) => tier.id)).toEqual([...TIER_ORDER]);
    for (const tier of report.tiers) {
      expect(tier.suites).toHaveLength(SUITE_ORDER.length);
      expect(tier.queries).toBeGreaterThan(0);
      expect(tier.documents).toBeGreaterThan(0);
      expect(tier.forbiddenHits).toBe(0);
    }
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
    expect(findLeaks(json)).toEqual([]);
    expect(findLeaks(markdown)).toEqual([]);
    expect(json).not.toContain("http");
    expect(json).not.toContain("Bearer ");
    expect(markdown).toContain("4-Tier RAG & Knowledge-Graph Ladder");
    expect(markdown).toContain("Frozen slices");
    for (const marker of ["🟢 Rerank (CPU)", "🟢 LLM Graph (32x)"]) {
      expect(markdown).toContain(marker);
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
