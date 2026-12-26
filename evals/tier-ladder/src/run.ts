#!/usr/bin/env bun
/**
 * Reproducible 4-tier Cortex v2 RAG & knowledge-graph benchmark ladder.
 *
 *   bun run evals/tier-ladder/src/run.ts --scale quick --mock
 *   bun run evals/tier-ladder/src/run.ts --scale standard
 *
 * The four tiers are the same engine with different model roles (doc 14 §1):
 *
 *   A  Basic        deterministic 256-d embedder + FTS5 + Auto-KG PPR + CPU reranker
 *   B  Improved     A + HttpReranker (`CORTEX_RERANK_MODEL`)
 *   C  Embeddings   B + HttpOpenAIEmbedder (`CORTEX_EMBEDDING_MODEL`, per-run vector cache)
 *   D  Full         C + GraphEnrichmentWorker (`CORTEX_INGEST_MODEL`, parallel) + query decomposer
 *
 * Every tier runs the identical frozen slices (`suites.ts` plus the additive
 * Wave 28 `suites-multihop.ts`), so a delta is a model-role delta, never a data
 * delta. `--mock` swaps every network role for a deterministic mock transport
 * (real `HttpReranker` / `HttpOpenAIEmbedder` / `HttpQueryDecomposer` /
 * `OpenAICompatibleCompilerClient` code paths, zero sockets), which keeps the
 * hermetic test under the 5 s budget even across all seven suites.
 *
 * Only model *names* are reported: no URL, host, IP or key is ever written.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  DeterministicMultilingualEmbedder,
  HttpOpenAIEmbedder,
  HttpQueryDecomposer,
  HttpRecognitionFilter,
  HttpReranker,
  ONNX_EMBEDDER_PRESETS,
  ONNX_RERANKER_PRESETS,
  OnnxLocalEmbedder,
  OnnxLocalReranker,
  generateKeypair,
  type CandidateFact,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
  type QueryExpansion,
  type RecognitionFilter,
  type RecallAblationFlags,
  type Reranker,
  type RerankCallOptions,
  type RerankResult,
} from "@mocaos/cortex-core";
import { mrrAtK, ndcgAtK, recallAtK } from "../../benchmarks/src/metrics.ts";
import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  OpenAICompatibleCompilerClient,
  type CompilerLlmClient,
  type GraphEnrichmentOptions,
  type GraphEnrichmentResult,
} from "@mocaos/cortex-worker";

import { DiskEmbeddingCache, parseAblateArg, type EmbeddingKind, type QueryScoreRecord } from "./ablation.ts";
import {
  CONCEPT_LEXICON,
  ENTITY_HINTS,
  cosine,
  conceptCounts,
  documentSourceUri,
  governanceRelationHint,
  loadSuites,
  mockEmbedding,
  MOCK_EMBED_DIM,
  SUITE_ORDER,
  type Scale,
  type SuiteId,
  type SuiteQuery,
  type SuiteSlice,
} from "./suites.ts";
import {
  EXTENDED_SUITE_ORDER,
  extendedDocumentSourceUri,
  loadExtendedSuite,
  redundancyAt8,
  scoreCrossdocSynthesis,
  scoreMultihopHiddenBridge,
  themeCoverageAt8,
  type ExtendedSuiteId,
  type ExtendedSuiteSlice,
} from "./suites-multihop.ts";
import {
  buildComparisonReport,
  matchedFastBaselineP50,
  renderComparisonMarkdown,
  summarizePairedComparison,
  summarizeSupportAttribution,
  writeComparisonReport,
  type AnySuiteId,
  type GraphRichness,
  type PairedComparisonSummary,
  type PairedQueryScore,
  type QueryLatencySample,
  type RouterSuiteAttribution,
  type RouterTierAttribution,
  type SuiteScore,
  type SupportAttributionSummary,
  type SupportSample,
  type TierEffectiveModes,
  type TierEnrichmentStats,
  type TierReport,
  type TierLadderReport,
  type UsageCounters,
} from "./report.ts";

export type {
  RouterAttribution,
  RouterSuiteAttribution,
  RouterTierAttribution,
  RouterTierStats,
  PairedComparisonSummary,
  PairedQueryScore,
  PairedSuiteComparison,
  SupportAttributionSummary,
  SupportBudgetCoverage,
  SupportSample,
  SupportStage,
  SupportStageCounts,
  SupportSuiteAttribution,
  TierLadderReport,
  TierReport,
  SuiteScore,
  GraphRichness,
  TierEnrichmentStats,
  UsageCounters,
} from "./report.ts";

/** Any frozen slice the ladder can execute: five core plus two Wave 28 suites. */
export type AnySuiteSlice = SuiteSlice | ExtendedSuiteSlice;

/**
 * Every suite in Wave 28 order: the five frozen Wave 27 core suites first, then
 * the two additive multi-hop / synthesis separation suites.
 *
 * `runTierLadder` and `parseCliArgs` default to this full order, so a standard
 * run exercises all seven suites (280 queries by quota) and a quick run up to
 * 28.
 */
export const ALL_SUITE_ORDER: readonly AnySuiteId[] = [
  ...SUITE_ORDER,
  ...EXTENDED_SUITE_ORDER,
] as const;

function isExtendedSuiteId(id: AnySuiteId): id is ExtendedSuiteId {
  return (EXTENDED_SUITE_ORDER as readonly string[]).includes(id);
}

/** Slice-level narrowing: an extended suite id makes the slice extended. */
function isExtendedSlice(slice: AnySuiteSlice): slice is ExtendedSuiteSlice {
  return isExtendedSuiteId(slice.id);
}

/* ------------------------------------------------------------------- tiers */

export type TierId = "tier-a-basic" | "tier-b-improved" | "tier-c-embeddings" | "tier-d-full";

export interface TierSpec {
  id: TierId;
  tier: "A" | "B" | "C" | "D";
  label: string;
  lights: [string, string, string];
  description: string;
}

export const TIERS: readonly TierSpec[] = [
  {
    id: "tier-a-basic",
    tier: "A",
    label: "Basic (CPU Rerank, Zero Keys)",
    lights: ["🟢 Rerank (CPU)", "⚪ Embeddings", "⚪ LLM Graph"],
    description:
      "DeterministicMultilingualEmbedder(256) + FTS5 + Auto-KG PPR + CpuCrossFeatureReranker. Zero sockets, zero keys.",
  },
  {
    id: "tier-b-improved",
    tier: "B",
    label: "Improved (+ Dedicated GPU Reranker)",
    lights: ["🟢 Rerank (GPU)", "⚪ Embeddings", "⚪ LLM Graph"],
    description:
      "Identical zero-cost ingest to Tier A; rerank moves to HttpReranker (CORTEX_LLM_BASE_URL + CORTEX_RERANK_MODEL).",
  },
  {
    id: "tier-c-embeddings",
    tier: "C",
    label: "Embeddings (+ Dense Neural Vectors + GPU Reranker)",
    lights: ["🟢 Rerank (GPU)", "🟢 Embeddings", "⚪ LLM Graph"],
    description:
      "Tier B + HttpOpenAIEmbedder (CORTEX_EMBEDDING_MODEL) with a shared per-run (model, sha256(text)) vector cache.",
  },
  {
    id: "tier-d-full",
    tier: "D",
    label: "Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)",
    lights: ["🟢 Rerank (GPU)", "🟢 Embeddings", "🟢 LLM Graph (32x)"],
    description:
      "Tier C + GraphEnrichmentWorker (CORTEX_INGEST_MODEL, concurrency = CORTEX_INGEST_CONCURRENCY ?? 32) + optional HttpQueryDecomposer.",
  },
] as const;

export const TIER_ORDER: readonly TierId[] = TIERS.map((tier) => tier.id);

/* -------------------------------------------------------------- env config */

export interface RoleConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface LadderEnvConfig {
  embedding: RoleConfig;
  rerank: RoleConfig;
  ingest: RoleConfig;
  ingestConcurrency: number;
  embedConcurrency: number;
  embeddingDim: number;
}

/** Strict role resolution from doc 14 §2.1: role-specific wins, else shared, else OFF. */
export function readLadderEnv(env: Record<string, string | undefined> = process.env): LadderEnvConfig {
  const sharedBase = env.CORTEX_LLM_BASE_URL?.trim() || undefined;
  const sharedKey = env.CORTEX_LLM_API_KEY?.trim() || undefined;
  const role = (prefix: string, model?: string): RoleConfig => {
    const baseUrl = env[`CORTEX_${prefix}_BASE_URL`]?.trim() || sharedBase;
    const apiKey = env[`CORTEX_${prefix}_API_KEY`]?.trim() || sharedKey;
    return {
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(model && model.trim().length > 0 ? { model: model.trim() } : {}),
    };
  };
  const dim = Number(env.CORTEX_EMBEDDING_DIM ?? "");
  const concurrency = Number(env.CORTEX_INGEST_CONCURRENCY ?? "");
  const embedConc = Number(env.CORTEX_EMBED_CONCURRENCY ?? "");
  // `CORTEX_EMBEDDING_ONNX_PRESET` is the existing local-preset selector; map
  // it onto the same `onnx:<preset>` model notation used by CORTEX_*_MODEL so
  // the ladder adds no new env knob.
  const onnxEmbeddingPreset = env.CORTEX_EMBEDDING_ONNX_PRESET?.trim();
  const embeddingModel = onnxEmbeddingPreset
    ? `onnx:${onnxEmbeddingPreset}`
    : env.CORTEX_EMBEDDING_MODEL;
  return {
    embedding: role("EMBEDDING", embeddingModel),
    rerank: role("RERANK", env.CORTEX_RERANK_MODEL),
    ingest: role("INGEST", env.CORTEX_INGEST_MODEL),
    ingestConcurrency:
      Number.isFinite(concurrency) && concurrency > 0 ? Math.trunc(concurrency) : 32,
    embedConcurrency:
      Number.isFinite(embedConc) && embedConc > 0 ? Math.min(64, Math.trunc(embedConc)) : 8,
    embeddingDim: Number.isFinite(dim) && dim > 0 ? Math.trunc(dim) : 0,
  };
}

/* --------------------------------------------------------------- telemetry */

export function freshUsage(): UsageCounters {
  return {
    embedTexts: 0,
    embedCacheHits: 0,
    rerankCalls: 0,
    llmCalls: 0,
    llmInputTokens: 0,
    llmOutputTokens: 0,
    decomposerCalls: 0,
    // Wave 28 additive counters start at an explicit zero so a run can assert
    // "no provider error, no escalated heavy call" instead of reading a missing
    // field as unknown.
    providerErrors: 0,
    heavyLlmCalls: 0,
    semanticGainCalls: 0,
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Shared per-run embedding vector cache keyed by `(model, kind, sha256(text))`.
 * Tier C and Tier D ingest the same documents — the second tier pays 0 embedding
 * calls, which is exactly the re-upload-free upgrade doc 14 §1.3 promises.
 *
 * The `kind` component keeps an asymmetric query-space vector (`kind = "query"`)
 * from ever being served back as a document vector of the same text: a qwen3
 * `query:`-prefixed embedding is not interchangeable with the raw document
 * embedding. When `--disk-cache` is on, an optional `DiskEmbeddingCache` backs
 * this map with an L2 that survives between invocations; L1 (memory) always
 * wins and every L2 write uses the identical key shape.
 */
export class RunEmbeddingCache {
  private readonly store = new Map<string, Float32Array>();
  private readonly disk?: DiskEmbeddingCache;
  readonly counters: UsageCounters;

  constructor(counters: UsageCounters, disk?: DiskEmbeddingCache) {
    this.counters = counters;
    this.disk = disk;
  }

  key(modelId: string, text: string, kind: EmbeddingKind = "doc"): string {
    return `${modelId}|${kind}|${sha256(text)}`;
  }

  get(modelId: string, text: string, kind: EmbeddingKind = "doc"): Float32Array | undefined {
    const key = this.key(modelId, text, kind);
    const memory = this.store.get(key);
    if (memory) return memory;
    const disk = this.disk?.get(modelId, text, kind);
    if (!disk) return undefined;
    this.store.set(key, disk);
    return disk;
  }

  set(modelId: string, text: string, vector: Float32Array, kind: EmbeddingKind = "doc"): void {
    this.store.set(this.key(modelId, text, kind), vector);
    this.disk?.set(modelId, text, vector, kind);
  }

  /** Vectors answered from this run's L1 map (disk reuses are not counted here). */
  size(): number {
    return this.store.size;
  }

  /** Close an opened disk L2 (no-op for a memory-only cache). */
  close(): void {
    this.disk?.close();
  }
}

/** `Embedder` wrapper that serves cached vectors and counts real requests. */
export class CachedEmbedder implements Embedder {
  private readonly inner: Embedder;
  private readonly cache: RunEmbeddingCache;
  private readonly queryCacheKeyPrefix: string;
  /**
   * Width learned from a *served* vector when the inner embedder reports
   * `dim = 0` (a remote embedder's width is only known after its first answer;
   * with a warm disk cache that answer may never be asked for).
   */
  private observedDim = 0;

  constructor(inner: Embedder, cache: RunEmbeddingCache, queryCacheTag = "default") {
    this.inner = inner;
    this.cache = cache;
    this.queryCacheKeyPrefix = queryCacheTag === "default" ? "" : `${queryCacheTag}\u0000`;
  }

  get id(): string {
    return this.inner.id;
  }

  get dim(): number {
    return this.inner.dim > 0 ? this.inner.dim : this.observedDim;
  }

  get minCosine(): number | undefined {
    return this.inner.minCosine;
  }

  /**
   * Learn the vector width from any non-empty vector this wrapper actually
   * serves — cache hit or model answer. A cache hit is a real answer of the
   * same width, so `warm()` over a warm L2 must still teach `dim`.
   */
  private observe(vector: Float32Array | undefined): void {
    if (vector && vector.length > 0 && this.observedDim === 0) {
      this.observedDim = vector.length;
    }
  }

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    if (!vector) return new Float32Array(this.dim);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const modelId = this.inner.id;
    const out: Float32Array[] = new Array(texts.length);
    const missing: Array<{ index: number; text: string }> = [];
    for (const [index, text] of texts.entries()) {
      const hit = this.cache.get(modelId, text);
      if (hit) {
        this.cache.counters.embedCacheHits += 1;
        this.observe(hit);
        out[index] = hit;
      } else {
        missing.push({ index, text });
      }
    }
    if (missing.length > 0) {
      const vectors = await this.inner.embedBatch(missing.map((entry) => entry.text));
      this.cache.counters.embedTexts += missing.length;
      for (const [offset, entry] of missing.entries()) {
        const vector = vectors[offset] ?? new Float32Array(this.inner.dim);
        this.observe(vector);
        this.cache.set(modelId, entry.text, vector);
        out[entry.index] = vector;
      }
    }
    return out;
  }

  async embedMultimodal(input: { text?: string; media?: never }): Promise<Float32Array> {
    if (this.inner.embedMultimodal) {
      return this.inner.embedMultimodal(input as never);
    }
    return this.embed(input.text ?? "");
  }

  /**
   * Query-side embedding, cached under `kind = "query"` and never sharing a
   * slot with `embed`: an instruction-aware remote embedder returns an
   * asymmetric query-space vector for the same text, so a shared key would
   * silently serve query vectors as document vectors (or the reverse).
   */
  async embedQuery(query: string): Promise<Float32Array> {
    const modelId = this.inner.id;
    const cacheText = `${this.queryCacheKeyPrefix}${query}`;
    const hit = this.cache.get(modelId, cacheText, "query");
    if (hit) {
      this.cache.counters.embedCacheHits += 1;
      this.observe(hit);
      return hit;
    }
    const vector = this.inner.embedQuery
      ? await this.inner.embedQuery(query)
      : await this.inner.embed(query);
    this.observe(vector);
    this.cache.counters.embedTexts += 1;
    this.cache.set(modelId, cacheText, vector, "query");
    return vector;
  }

  /** Warm the cache and learn a remote embedder's width before ingest stamps `dim`. */
  async warm(texts: string[]): Promise<void> {
    await this.embedBatch(texts);
  }
}

export class CountingReranker implements Reranker {
  readonly id: string;
  private readonly inner: Reranker;
  private readonly counters: UsageCounters;

  constructor(inner: Reranker, counters: UsageCounters) {
    this.inner = inner;
    this.id = inner.id;
    this.counters = counters;
  }

  /**
   * Forward the inner reranker's execution mode verbatim. `CortexEngine` reads
   * this to calibrate post-rerank fusion trust: a missing mode makes a neural
   * `HttpReranker` look like a lexical CPU reranker, which silently disables
   * convex fusion and honest GPU/CPU reporting.
   */
  get mode(): "cpu" | "gpu" | "onnx" | undefined {
    return this.inner.mode;
  }

  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    options?: RerankCallOptions,
  ): Promise<RerankResult[]> {
    this.counters.rerankCalls += 1;
    return this.inner.rerank(query, documents, topN, options);
  }
}

/** Counts recognition-filter calls without widening the report's usage schema. */
export class CountingRecognitionFilter implements RecognitionFilter {
  readonly id: string;
  private readonly inner: RecognitionFilter;
  private readonly counters: { count: number };

  constructor(inner: RecognitionFilter, counters: { count: number } = { count: 0 }) {
    this.inner = inner;
    this.id = inner.id;
    this.counters = counters;
  }

  /** Real screening requests made by this filter (fail-open skips included). */
  get calls(): number {
    return this.counters.count;
  }

  async filterFacts(query: string, facts: readonly CandidateFact[]) {
    this.counters.count += 1;
    return this.inner.filterFacts(query, facts);
  }
}

/**
 * Deterministic stand-in for `HttpOpenAIEmbedder` (which posts to the global
 * `fetch`). Same `Embedder` contract and stamped id shape as the live adapter,
 * so Tier C/D differ from Tier A only in the vector space, never in plumbing.
 */
class MockHttpEmbedder implements Embedder {
  readonly id = "openai-compatible:mock-embed-concept-v1";
  /**
   * A real multilingual dense model carries semantic concepts *and* surface
   * lexical/morphological similarity across topics. The mock vector keeps both
   * channels in one space: concept-bearing texts occupy the semantic concept
   * slots, conceptless texts the normalized deterministic n-gram slots, so the
   * dense leg is not concept-only on non-lexicon documents.
   */
  readonly dim = MOCK_EMBED_DIM + 256;
  readonly minCosine = 0.5;
  private readonly stats: MockStats;
  private readonly surface = new DeterministicMultilingualEmbedder(256);
  private readonly vectorCache = new Map<string, Float32Array>();

  constructor(stats: MockStats) {
    this.stats = stats;
  }

  private vectorOf(text: string): Float32Array {
    const cached = this.vectorCache.get(text);
    if (cached !== undefined) return cached;
    const out = new Float32Array(this.dim);
    if (conceptCounts(text).size > 0) {
      const concept = mockEmbedding(text);
      for (let index = 0; index < MOCK_EMBED_DIM; index += 1) {
        out[index] = concept[index] ?? 0;
      }
    } else {
      const lexical = this.surface.embedSync(text);
      for (let index = 0; index < 256; index += 1) {
        out[MOCK_EMBED_DIM + index] = lexical[index] ?? 0;
      }
    }
    this.vectorCache.set(text, out);
    return out;
  }

  async embed(text: string): Promise<Float32Array> {
    this.stats.embeddings += 1;
    return this.vectorOf(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.stats.embeddings += texts.length;
    return texts.map((text) => this.vectorOf(text));
  }
}

class CountingLlm implements CompilerLlmClient {
  readonly model: string;
  readonly endpointLabel: string;
  private readonly inner: CompilerLlmClient;
  private readonly counters: UsageCounters;

  constructor(inner: CompilerLlmClient, counters: UsageCounters) {
    this.inner = inner;
    this.model = inner.model;
    this.endpointLabel = inner.endpointLabel;
    this.counters = counters;
  }

  async completeJson(systemPrompt: string, userPrompt: string, maxTokens?: number) {
    this.counters.llmCalls += 1;
    // Offline SG²RAG assessment calls are an LLM call *and* their own counter,
    // so the usage table can separate offline graph engineering from the
    // online enrichment calls it sits next to.
    if (isSemanticGainPrompt(systemPrompt, userPrompt)) {
      this.counters.semanticGainCalls = (this.counters.semanticGainCalls ?? 0) + 1;
    }
    const completion = await this.inner.completeJson(systemPrompt, userPrompt, maxTokens);
    this.counters.llmInputTokens += completion.usage.inputTokens;
    this.counters.llmOutputTokens += completion.usage.outputTokens;
    return completion;
  }
}

/**
 * True for the SG²RAG semantic-gain assessment prompt (mirrors the model-facing
 * vocabulary of `buildSemanticGainPrompt`), so the usage counter notices the
 * offline call without importing the core prompt constant.
 */
function isSemanticGainPrompt(systemPrompt: string, userPrompt: string): boolean {
  const haystack = `${systemPrompt}\n${userPrompt}`;
  return (
    systemPrompt.includes("semantic-gain assessor") ||
    haystack.includes('"assessments"') ||
    (haystack.includes("Redundant") && haystack.includes("Significant"))
  );
}

/**
 * Wrap the platform `fetch` so every non-OK provider response is counted.
 *
 * The mock transport is never wrapped: a mock 404 is a fixture bug, not a
 * provider error, and the hermetic run must be able to assert zero errors.
 */
function countedFetch(counters: UsageCounters): FetchLike {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const response = await fetch(input as Parameters<typeof fetch>[0], init);
    if (!response.ok) {
      counters.providerErrors = (counters.providerErrors ?? 0) + 1;
    }
    return response;
  };
}

class CountingDecomposer implements QueryDecomposer {
  readonly id: string;
  private readonly inner: QueryDecomposer;
  private readonly counters: UsageCounters;

  constructor(inner: QueryDecomposer, counters: UsageCounters) {
    this.inner = inner;
    this.id = inner.id;
    this.counters = counters;
  }

  async decompose(query: string): Promise<string[]> {
    this.counters.decomposerCalls += 1;
    return this.inner.decompose(query);
  }

  async expand(query: string): Promise<QueryExpansion> {
    this.counters.decomposerCalls += 1;
    if (this.inner.expand) return this.inner.expand(query);
    return { subQueries: await this.inner.decompose(query), synonyms: [] };
  }

  async followUp(query: string, hop1Snippets: string[]): Promise<string[]> {
    this.counters.decomposerCalls += 1;
    if (this.inner.followUp) return this.inner.followUp(query, hop1Snippets);
    return [];
  }

  /**
   * Wave 39A/39B: verification (claim or multi-hop chain) is one more model
   * call, so the counter must see it — and only when the inner decomposer
   * actually implements it. A decomposer without `verifyOrder` spends no call,
   * so it is not counted.
   */
  async verifyOrder(
    query: string,
    passages: readonly string[],
    mode?: "claim" | "multihop_chain",
  ): Promise<number[]> {
    if (!this.inner.verifyOrder) return [];
    this.counters.decomposerCalls += 1;
    return this.inner.verifyOrder(query, passages, mode);
  }
}

/* ------------------------------------------------------------ mock transport */

interface MockStats {
  embeddings: number;
  reranks: number;
  chats: number;
  extractions: number;
  summaries: number;
  decompositions: number;
  recognitions: number;
  semanticGains: number;
  heavyRounds: number;
}

/**
 * One fenced chunk of an extraction prompt.
 *
 * Wave 33B packs short chunks from *several* documents into one call and tags
 * each fence with its own sanitized `source` attribute; single-document batches
 * keep the historical untagged fence. Both shapes must parse identically or the
 * mock Tier D would silently see fewer chunks than the prompt carries.
 */
const CHUNK_PATTERN = /<<<CORTEX_CHUNK_(\d+)(?:\s+source="[^"]*")?>>>\n([\s\S]*?)\n<<<END_CHUNK_\1>>>/g;

function normalizeMatch(text: string): string {
  return ` ${text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function lexicalOverlap(query: string, document: string): number {
  const queryTokens = new Set(
    (query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (token) => token.length > 1,
    ),
  );
  if (queryTokens.size === 0) return 0;
  const documentTokens = new Set(document.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  let hits = 0;
  for (const token of queryTokens) if (documentTokens.has(token)) hits += 1;
  return hits / queryTokens.size;
}

function mockEntities(chunk: string, chunkIndex: number): Array<Record<string, unknown>> {
  const haystack = normalizeMatch(chunk);
  const entities: Array<Record<string, unknown>> = [];
  for (const hint of ENTITY_HINTS) {
    if (!hint.terms.some((term) => haystack.includes(normalizeMatch(term)))) continue;
    entities.push({
      name: hint.name,
      type: hint.type,
      aliases: hint.aliases,
      description: hint.description,
      chunks: [chunkIndex],
    });
  }
  return entities.slice(0, 6);
}

function extractionPayload(userPrompt: string): Record<string, unknown> {
  const entities: Array<Record<string, unknown>> = [];
  const relations: Array<Record<string, unknown>> = [];
  const claims: Array<Record<string, unknown>> = [];
  const contexts: Array<{ chunk: number; context: string }> = [];
  const seenEntities = new Set<string>();
  const seenQuotes = new Set<string>();
  for (const match of userPrompt.matchAll(CHUNK_PATTERN)) {
    const chunkIndex = Number(match[1]);
    const chunk = (match[2] ?? "").trim();
    if (chunk.length === 0) continue;
    const found = mockEntities(chunk, chunkIndex);
    contexts.push({ chunk: chunkIndex, context: contextHeader(chunk, found) });
    for (const entity of found) {
      const name = String(entity.name);
      if (!seenEntities.has(name)) {
        seenEntities.add(name);
        entities.push(entity);
      }
    }
    for (let index = 0; index + 1 < Math.min(found.length, 3); index += 1) {
      const source = found[index];
      const target = found[index + 1];
      if (!source || !target) continue;
      relations.push({
        source: String(source.name),
        target: String(target.name),
        predicate: governanceRelationHint(chunk),
        description: `Co-mentioned in ${String(source.name)} / ${String(target.name)} evidence.`,
        chunks: [chunkIndex],
      });
    }
    const quote = sentencesOf(chunk).find(
      (sentence) => sentence.length >= 24 && sentence.length <= 400,
    );
    if (quote && !seenQuotes.has(quote)) {
      seenQuotes.add(quote);
      claims.push({
        claimKey: `mock.${sha256(quote).slice(0, 16)}`,
        kind: "fact",
        content: quote,
        quote,
        chunk: chunkIndex,
      });
    }
  }
  return { entities, relations, claims, contexts };
}

/**
 * Compact one-sentence contextual header, the shape an Anthropic-style
 * contextual-retrieval call returns. It names the chunk's entities and its
 * opening sentence so the L3 context index has words that never appear in
 * `evidence.content` and mock Tier D can exercise that leg end-to-end.
 */
function contextHeader(chunk: string, entities: Array<Record<string, unknown>>): string {
  const lead = sentencesOf(chunk)[0] ?? chunk;
  const names = entities.map((entity) => String(entity.name)).slice(0, 3);
  const about = names.length > 0 ? names.join(", ") : lead.slice(0, 60);
  const header = `Context: about ${about} — ${lead}`;
  return header.replace(/\s+/gu, " ").trim().slice(0, 240);
}

/**
 * Deterministic recognition-memory answer: keep the candidates whose text
 * shares at least one query token. The first-three fallback keeps the leg
 * exercised (and the run reproducible) when nothing overlaps lexically.
 */
function recognitionPayload(userPrompt: string): Record<string, unknown> {
  const query = (/^Query:\s*(.*)$/mu.exec(userPrompt)?.[1] ?? "").trim();
  const rows: Array<{ index: number; text: string }> = [];
  for (const match of userPrompt.matchAll(/^\[(\d+)\]\s*(.*)$/gmu)) {
    rows.push({ index: Number(match[1]), text: match[2] ?? "" });
  }
  const overlapping = rows
    .filter((row) => lexicalOverlap(query, row.text) > 0)
    .map((row) => row.index);
  const relevant = overlapping.length > 0 ? overlapping : rows.slice(0, 3).map((row) => row.index);
  return { relevant_indices: relevant };
}

function summaryPayload(userPrompt: string): Record<string, unknown> {
  const evidence = userPrompt
    .replace(/<<<[^>]+>>>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const concepts = [...conceptCounts(evidence).keys()]
    .map((id) => CONCEPT_LEXICON.find((entry) => entry.id === id)?.terms[0] ?? id)
    .slice(0, 5);
  const title = concepts.length > 0 ? concepts.join(" · ").slice(0, 60) : "Institutional community";
  const summary = evidence.slice(0, 320);
  return { title, summary };
}

function decompositionPayload(query: string): Record<string, unknown> {
  const synonyms: string[] = [];
  for (const [id, count] of conceptCounts(query)) {
    if (count <= 0) continue;
    const entry = CONCEPT_LEXICON.find((candidate) => candidate.id === id);
    if (!entry) continue;
    const term = entry.terms.find((candidate) => !query.toLowerCase().includes(candidate.toLowerCase()));
    if (term) synonyms.push(term);
    if (synonyms.length >= 4) break;
  }
  return { sub_queries: [], synonyms };
}

/**
 * Deterministic SG²RAG answer: label every ordered pair the prompt listed.
 *
 * The pair list is the authoritative shape of the call, so the mock echoes
 * exactly those ids with a fixed, defensible label pair (`Significant` forward,
 * `Minor` backward) instead of inventing neighbours. A prompt with no parsable
 * pairs still returns the valid `{"assessments":[]}` shape.
 */
function semanticGainPayload(userPrompt: string): Record<string, unknown> {
  const assessments: Array<{
    src: string;
    dst: string;
    forward: string;
    backward: string;
  }> = [];
  const seen = new Set<string>();
  for (const match of userPrompt.matchAll(/\{"src":("(?:[^"\\]|\\.)*"),"dst":("(?:[^"\\]|\\.)*")\}/g)) {
    let src = "";
    let dst = "";
    try {
      src = String(JSON.parse(match[1] ?? '""'));
      dst = String(JSON.parse(match[2] ?? '""'));
    } catch {
      continue;
    }
    if (src.length === 0 || dst.length === 0 || src === dst) continue;
    const key = `${src}\u0000${dst}`;
    if (seen.has(key)) continue;
    seen.add(key);
    assessments.push({ src, dst, forward: "Significant", backward: "Minor" });
  }
  return { assessments };
}

/** True when the prompt asks for SG²RAG semantic-gain assessments. */
function isSemanticGainChat(system: string, user: string): boolean {
  const haystack = `${system}\n${user}`;
  return (
    system.includes("semantic-gain assessor") ||
    haystack.includes('"assessments"') ||
    (haystack.includes("Redundant") && haystack.includes("Significant") && haystack.includes("assessments"))
  );
}

/**
 * True when the chat call is a Cortex Heavy Mode traversal round.
 *
 * Heavy Mode hands the planner retrieved snippets plus a typed subgraph
 * rendered as `[Entity] --(PREDICATE)--> [Entity]`, so both the planner prompt
 * and that edge shape must be recognised and answered with the round schema
 * (`{"follow_up_queries": [...], "done": boolean}`) rather than a decomposer
 * payload.
 */
function isHeavyModeChat(system: string, user: string): boolean {
  const haystack = `${system}\n${user}`;
  return (
    haystack.includes("Heavy Mode") ||
    haystack.includes("receiver-typed traversal planner") ||
    (haystack.includes("follow_up_queries") && haystack.includes("done")) ||
    /\[[^\]]+\]\s*--\([A-Za-z0-9_:]+\)-->/u.test(haystack)
  );
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function createMockFetch(stats: MockStats): FetchLike {
  /** Surface n-gram geometry used by the deterministic rerank stand-in. */
  const rerankSurface = new DeterministicMultilingualEmbedder(256);
  /** Local cross-feature scorer; a deterministic stand-in for a neural cross-encoder. */
  const rerankCpu = new CpuCrossFeatureReranker();
  /** Pure stand-in feature caches: the same query/document pair scores identically. */
  const conceptVectorCache = new Map<string, number[]>();
  const surfaceVectorCache = new Map<string, number[]>();
  const cpuScoreCache = new Map<string, number[]>();
  const conceptVectorOf = (text: string): number[] => {
    const cached = conceptVectorCache.get(text);
    if (cached !== undefined) return cached;
    const vector = mockEmbedding(text);
    conceptVectorCache.set(text, vector);
    return vector;
  };
  const surfaceVectorOf = (text: string): number[] => {
    const cached = surfaceVectorCache.get(text);
    if (cached !== undefined) return cached;
    const vector = Array.from(rerankSurface.embedSync(text));
    surfaceVectorCache.set(text, vector);
    return vector;
  };
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const json = (payload: unknown): Response =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (url.pathname.endsWith("/embeddings")) {
      stats.embeddings += 1;
      const inputs = Array.isArray(body.input) ? body.input.map((item) => String(item)) : [String(body.input ?? "")];
      return json({
        data: inputs.map((text, index) => ({ index, embedding: mockEmbedding(text) })),
      });
    }
    if (url.pathname.endsWith("/rerank")) {
      stats.reranks += 1;
      const query = String(body.query ?? "");
      const documents = Array.isArray(body.documents) ? body.documents.map((doc) => String(doc)) : [];
      const queryVector = conceptVectorOf(query);
      const querySurface = surfaceVectorOf(query);
      const cpuKey = `${query}\u0000${documents.join("\u0000")}`;
      let cpuByIndex = cpuScoreCache.get(cpuKey);
      if (cpuByIndex === undefined) {
        const cpuScores = await rerankCpu.rerank(query, documents);
        const scores = new Array<number>(documents.length).fill(0);
        for (const entry of cpuScores) {
          if (entry.index >= 0 && entry.index < scores.length) scores[entry.index] = entry.score;
        }
        cpuByIndex = scores;
        cpuScoreCache.set(cpuKey, scores);
      }
      const scored = documents.map((document, index) => ({
        index,
        relevance_score: Number(
          (
            0.7 * (cpuByIndex[index] ?? 0) +
            0.35 * cosine(queryVector, conceptVectorOf(document)) +
            0.05 * cosine(querySurface, surfaceVectorOf(document))
          ).toFixed(6),
        ),
      }));
      scored.sort((left, right) => right.relevance_score - left.relevance_score || left.index - right.index);
      const topN = typeof body.top_n === "number" && body.top_n > 0 ? body.top_n : scored.length;
      return json({ results: scored.slice(0, topN) });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      stats.chats += 1;
      const messages = Array.isArray(body.messages) ? (body.messages as Array<{ content?: string }>) : [];
      const system = String(messages[0]?.content ?? "");
      const user = String(messages[1]?.content ?? "");
      let payload: Record<string, unknown>;
      if (system.includes("relevant_indices") || user.includes("Candidate facts")) {
        stats.recognitions += 1;
        payload = recognitionPayload(user);
      } else if (system === GRAPH_EXTRACT_SYSTEM_PROMPT || system.includes("You are the Cortex graph extractor")) {
        stats.extractions += 1;
        payload = extractionPayload(user);
      } else if (system === COMMUNITY_SUMMARY_SYSTEM_PROMPT || system.includes("You are the Cortex community summarizer")) {
        stats.summaries += 1;
        payload = summaryPayload(user);
      } else if (isSemanticGainChat(system, user)) {
        stats.semanticGains += 1;
        payload = semanticGainPayload(user);
      } else if (isHeavyModeChat(system, user)) {
        stats.heavyRounds += 1;
        payload = { follow_up_queries: [], done: true };
      } else if (system.includes("IRCoT")) {
        payload = { follow_up_queries: [] };
      } else {
        stats.decompositions += 1;
        payload = decompositionPayload(user);
      }
      const content = JSON.stringify(payload);
      return json({
        choices: [{ message: { role: "assistant", content } }],
        usage: {
          prompt_tokens: estimateTokens(`${system}\n${user}`),
          completion_tokens: estimateTokens(content),
        },
      });
    }
    return new Response(JSON.stringify({ error: `mock fetch: unknown path ${url.pathname}` }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function freshMockStats(): MockStats {
  return {
    embeddings: 0,
    reranks: 0,
    chats: 0,
    extractions: 0,
    summaries: 0,
    decompositions: 0,
    recognitions: 0,
    semanticGains: 0,
    heavyRounds: 0,
  };
}

/* ---------------------------------------------------------------- tier stack */

export interface TierStack {
  tier: TierId;
  embedder: Embedder;
  reranker: Reranker;
  llm?: CompilerLlmClient;
  decomposer?: QueryDecomposer;
  recognitionFilter?: RecognitionFilter;
  labels: {
    embedder: string;
    reranker: string;
    ingestModel: string | null;
    decomposer: string | null;
  };
  effectiveModes: TierEffectiveModes;
  concurrency: number;
  embedConcurrency: number;
  degraded: string[];
  cache: RunEmbeddingCache;
  usage: UsageCounters;
}

export interface StackOptions {
  mock: boolean;
  envConfig: LadderEnvConfig;
  usage: UsageCounters;
  cache: RunEmbeddingCache;
  mockFetch?: FetchLike;
  mockStats?: MockStats;
  ingestConcurrency?: number;
  /** Asymmetric query prefixing for an instruction-aware embedder (default true). */
  queryPrefixEnabled?: boolean;
  /** Opt-in qwen3 rerank instruction prefix (default false). */
  rerankPrefixEnabled?: boolean;
  /**
   * Wave 41 (2×2 causal decomposition): Tier D still builds the enriched LLM
   * graph, but recalls with no decomposer and therefore spends zero query-time
   * LLM calls (the "D graph-only" arm).
   */
  disableDecomposer?: boolean;
  /**
   * Wave 41 (2×2 causal decomposition): attach the query decomposer on Tier C
   * (query-time reasoning without graph enrichment) when the ingest/builder
   * model is configured, or in `--mock` mode.
   */
  enableDecomposerOnC?: boolean;
}

function sanitizeModelName(model: string): string {
  const trimmed = model.trim();
  const tail = trimmed.split(/[/\\]/u).filter(Boolean).pop() ?? trimmed;
  return tail
    .replace(/^(https?|wss?):/iu, "")
    .replace(/^[a-z0-9.-]+:\d+\/?/iu, "")
    .replace(/sk-[A-Za-z0-9_-]+/gu, "redacted-key")
    .slice(0, 80) || "unnamed-model";
}

const ONNX_MODEL_PREFIX = "onnx:";
/**
 * Bounded CPU thread pool for local ONNX scoring. onnxruntime's default
 * all-core pool adds scheduling overhead on small cross-encoders / embedders
 * (measured ~3x slower at 64 threads than 8 on this host); 8 intra-op threads
 * with 1 inter-op thread keeps batches predictable across all seven suites.
 */
const ONNX_SESSION_OPTIONS = { intraOpNumThreads: 8, interOpNumThreads: 1 } as const;

function hasPreset(table: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, name);
}

/**
 * Resolve the local-ONNX embedder selector from the existing
 * `CORTEX_EMBEDDING_MODEL` / `CORTEX_EMBEDDING_ONNX_PRESET` variables.
 *
 * Accepts `onnx:<preset>` (the resolver notation), a bare preset alias
 * (`granite-97m`, `cpu` → `granite-97m`) matching `model-config.ts`, and
 * returns `undefined` for HTTP model ids so the existing HTTP path is intact.
 */
export function resolveOnnxEmbedderPreset(
  model: string | undefined,
): { selector: string; preset?: string } | undefined {
  const raw = model?.trim();
  if (!raw) return undefined;
  if (raw.startsWith(ONNX_MODEL_PREFIX)) {
    const requested = raw.slice(ONNX_MODEL_PREFIX.length).trim();
    const preset = requested === "cpu" ? "granite-97m" : requested;
    return hasPreset(ONNX_EMBEDDER_PRESETS, preset)
      ? { selector: raw, preset }
      : { selector: raw };
  }
  if (raw === "cpu") return { selector: raw, preset: "granite-97m" };
  if (hasPreset(ONNX_EMBEDDER_PRESETS, raw)) return { selector: raw, preset: raw };
  return undefined;
}

/** Resolve `CORTEX_RERANK_MODEL=onnx:<preset>` into a local ONNX cross-encoder. */
export function resolveOnnxRerankerPreset(
  model: string | undefined,
): { selector: string; preset?: string } | undefined {
  const raw = model?.trim();
  if (!raw?.startsWith(ONNX_MODEL_PREFIX)) return undefined;
  const preset = raw.slice(ONNX_MODEL_PREFIX.length).trim();
  return hasPreset(ONNX_RERANKER_PRESETS, preset) ? { selector: raw, preset } : { selector: raw };
}

export function createTierStack(tier: TierId, options: StackOptions): TierStack {
  const env = options.envConfig;
  const degraded: string[] = [];
  const mockFetch = options.mockFetch;
  // In live mode every provider call goes through a counting wrapper, so a
  // 4xx/5xx is reported as a provider error instead of silently degrading.
  const fetchImpl = mockFetch ?? (options.mock ? undefined : countedFetch(options.usage));
  const fetchOption = fetchImpl ? { fetch: fetchImpl as unknown as typeof fetch } : {};
  const spec = TIERS.find((entry) => entry.id === tier);
  if (!spec) throw new Error(`unknown tier ${tier}`);

  const deterministic = new DeterministicMultilingualEmbedder(256);
  let rawEmbedder: Embedder = deterministic;
  let embedderLabel = "cortex-ngram-hash-v2@256";
  let embedderMode: TierEffectiveModes["embedder"] = "hash";

  if (tier === "tier-c-embeddings" || tier === "tier-d-full") {
    const baseUrl = options.mock ? "mock://embeddings" : env.embedding.baseUrl;
    const model = options.mock ? "mock-embed-concept-v1" : env.embedding.model;
    const onnxEmbedder = options.mock ? undefined : resolveOnnxEmbedderPreset(model);
    if (options.mock) {
      rawEmbedder = new MockHttpEmbedder(options.mockStats ?? freshMockStats());
      embedderLabel = "mock-embed-concept-v1";
      embedderMode = "remote";
    } else if (onnxEmbedder?.preset) {
      rawEmbedder = new OnnxLocalEmbedder({
        preset: onnxEmbedder.preset,
        maxChars: 900,
        sessionOptions: { ...ONNX_SESSION_OPTIONS },
        ...(options.queryPrefixEnabled === false ? { queryPrefix: "" } : {}),
      });
      embedderLabel = `onnx:${onnxEmbedder.preset}`;
      embedderMode = "onnx";
    } else if (onnxEmbedder) {
      degraded.push(`embedding_onnx_preset_unknown:${onnxEmbedder.selector}`);
      embedderLabel = `fallback:${deterministic.id}`;
    } else if (baseUrl && model) {
      rawEmbedder = new HttpOpenAIEmbedder({
        baseUrl,
        model,
        ...(env.embeddingDim > 0 ? { dim: env.embeddingDim } : {}),
        ...(env.embedding.apiKey ? { apiKey: env.embedding.apiKey } : {}),
        queryPrefixEnabled: options.queryPrefixEnabled ?? true,
        ...fetchOption,
      });
      embedderLabel = sanitizeModelName(model);
      embedderMode = "remote";
    } else {
      degraded.push("embedding_endpoint_missing");
      embedderLabel = `fallback:${deterministic.id}`;
    }
  } else {
    embedderLabel = deterministic.id;
  }

  // Cache only neural vectors: the deterministic embedder is pure CPU work and
  // should not inflate the "embedded texts" model-usage counter.
  const queryCacheTag = options.queryPrefixEnabled === false ? "raw" : "default";
  const embedder: Embedder =
    rawEmbedder === deterministic
      ? deterministic
      : new CachedEmbedder(rawEmbedder, options.cache, queryCacheTag);

  let reranker: Reranker = new CpuCrossFeatureReranker();
  let rerankerLabel = "rerank:cpu-cross-v1";
  if (tier !== "tier-a-basic") {
    const baseUrl = options.mock ? "mock://rerank" : env.rerank.baseUrl;
    const model = options.mock ? "mock-rerank-cross-v1" : env.rerank.model;
    const onnxReranker = options.mock ? undefined : resolveOnnxRerankerPreset(model);
    if (onnxReranker?.preset) {
      // `fallbackToCpu: false`: a benchmark tier must fail loudly rather than
      // silently measure the CPU heuristic under an ONNX label.
      reranker = new OnnxLocalReranker({
        preset: onnxReranker.preset,
        fallbackToCpu: false,
        batchSize: 40,
        maxDocChars: 600,
        sessionOptions: { ...ONNX_SESSION_OPTIONS },
      });
      rerankerLabel = `onnx:${onnxReranker.preset}`;
    } else if (onnxReranker) {
      degraded.push(`rerank_onnx_preset_unknown:${onnxReranker.selector}`);
      rerankerLabel = "fallback:rerank:cpu-cross-v1";
    } else if (baseUrl && model) {
      reranker = new HttpReranker({
        baseUrl,
        model,
        ...(!options.mock && env.rerank.apiKey ? { apiKey: env.rerank.apiKey } : {}),
        ...fetchOption,
        ...(options.rerankPrefixEnabled === true
          ? { queryPrefixEnabled: true, forceQueryPrefix: true }
          : {}),
      });
      rerankerLabel = sanitizeModelName(model);
    } else {
      degraded.push("rerank_endpoint_missing");
      rerankerLabel = "fallback:rerank:cpu-cross-v1";
    }
  }

  const countedReranker = new CountingReranker(reranker, options.usage);
  const effectiveModes: TierEffectiveModes = {
    embedder: embedderMode,
    get reranker(): TierEffectiveModes["reranker"] {
      return countedReranker.mode ?? "cpu";
    },
  };

  let llm: CompilerLlmClient | undefined;
  let decomposer: QueryDecomposer | undefined;
  let recognitionFilter: RecognitionFilter | undefined;
  let ingestModel: string | null = null;
  let decomposerLabel: string | null = null;
  const decomposerOnC = tier === "tier-c-embeddings" && options.enableDecomposerOnC === true;
  const decomposerOnD = tier === "tier-d-full" && options.disableDecomposer !== true;
  if (tier === "tier-d-full" || decomposerOnC) {
    const baseUrl = options.mock ? "mock://llm" : env.ingest.baseUrl;
    const model = options.mock ? "mock-ingest-v1" : env.ingest.model;
    if (baseUrl && model) {
      if (tier === "tier-d-full") {
        const client = new OpenAICompatibleCompilerClient({
          baseUrl,
          model,
          ...(!options.mock && env.ingest.apiKey ? { apiKey: env.ingest.apiKey } : {}),
          ...fetchOption,
        });
        llm = new CountingLlm(client, options.usage);
        ingestModel = sanitizeModelName(model);
      }
      if (decomposerOnD || decomposerOnC) {
        decomposer = new CountingDecomposer(
          new HttpQueryDecomposer({
            baseUrl,
            model,
            ...(!options.mock && env.ingest.apiKey ? { apiKey: env.ingest.apiKey } : {}),
            ...fetchOption,
          }),
          options.usage,
        );
        decomposerLabel = sanitizeModelName(model);
      }
      if (tier === "tier-d-full" && decomposerOnD) {
        // Tier D is the only tier with an LLM role, so it is also the only tier
        // that can screen retrieved triple facts (HippoRAG-2 recognition memory).
        // The engine consults this filter on every recall where `tripleIndex`
        // yields candidates; it always fails open. The Wave 41 "D graph-only"
        // arm (`disableDecomposer`) omits it too so query time stays 0 LLM calls.
        recognitionFilter = new CountingRecognitionFilter(
          new HttpRecognitionFilter({
            baseUrl,
            model,
            ...(!options.mock && env.ingest.apiKey ? { apiKey: env.ingest.apiKey } : {}),
            ...fetchOption,
          }),
        );
      }
    } else if (tier === "tier-d-full") {
      degraded.push("ingest_endpoint_missing");
    } else if (decomposerOnC) {
      degraded.push("decomposer_endpoint_missing");
    }
  }

  return {
    tier,
    embedder,
    reranker: countedReranker,
    ...(llm ? { llm } : {}),
    ...(decomposer ? { decomposer } : {}),
    ...(recognitionFilter ? { recognitionFilter } : {}),
    labels: { embedder: embedderLabel, reranker: rerankerLabel, ingestModel, decomposer: decomposerLabel },
    effectiveModes,
    concurrency: options.ingestConcurrency ?? env.ingestConcurrency,
    embedConcurrency: env.embedConcurrency,
    degraded,
    cache: options.cache,
    usage: options.usage,
  };
}

/* ------------------------------------------------------------- graph metrics */

/** Wave 28 additive index tables (`sqlite_master`-checked; absent = unknown). */
const WAVE28_GRAPH_TABLES: ReadonlyArray<{ key: keyof GraphRichness; table: string }> = [
  { key: "subjectMentions", table: "subject_mentions" },
  { key: "semanticGainEdges", table: "semantic_gain_edges" },
  { key: "evidenceLinks", table: "evidence_links" },
  { key: "claimFacets", table: "claim_facets" },
] as const;

/**
 * Count rows of one additive table for one scope.
 *
 * The table name is a literal from `WAVE28_GRAPH_TABLES` (never user input) and
 * the table is probed through `sqlite_master` first, so a run against a schema
 * that predates the table reports `undefined` (an honest "not instrumented")
 * instead of throwing on the hot path.
 */
function countScopeRows(engine: CortexEngine, table: string, scopeId: string): number | undefined {
  const present = engine.db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ present: number }>(table);
  if (present === undefined || present === null) return undefined;
  const row = engine.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ?`)
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

export function graphRichness(engine: CortexEngine, scopeId: string, beliefs: number): GraphRichness {
  const row = engine.db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM entities WHERE scope_id = ?) AS entities,
         (SELECT COUNT(*) FROM entities WHERE scope_id = ? AND kind IS NOT NULL AND kind != '' AND kind != 'auto') AS typed_entities,
         (SELECT COUNT(*) FROM relations WHERE scope_id = ?) AS relations,
         (SELECT COUNT(*) FROM relations WHERE scope_id = ? AND predicate NOT IN ('co_occurs','CO_OCCURS','')) AS typed_relations,
         (SELECT COUNT(*) FROM community_summaries WHERE scope_id = ?) AS community_summaries`,
    )
    .get<{
      entities: number;
      typed_entities: number;
      relations: number;
      typed_relations: number;
      community_summaries: number;
    }>(scopeId, scopeId, scopeId, scopeId, scopeId);
  const richness: GraphRichness = {
    entities: Number(row?.entities ?? 0),
    typedEntities: Number(row?.typed_entities ?? 0),
    relations: Number(row?.relations ?? 0),
    typedRelations: Number(row?.typed_relations ?? 0),
    beliefs,
    communitySummaries: Number(row?.community_summaries ?? 0),
  };
  for (const { key, table } of WAVE28_GRAPH_TABLES) {
    const count = countScopeRows(engine, table, scopeId);
    if (count !== undefined) {
      (richness as unknown as Record<string, unknown>)[key] = count;
    }
  }
  return richness;
}

/** Additive optional counter: absent stays absent, present values sum. */
function addOptionalCount(total: number | undefined, value: number | undefined): number | undefined {
  if (value === undefined) return total;
  return (total ?? 0) + value;
}

function communitySummaryQuality(engine: CortexEngine, scopeId: string, queries: SuiteQuery[]): number {
  const rows = engine.db
    .prepare(`SELECT title, summary FROM community_summaries WHERE scope_id = ?`)
    .all<{ title: string; summary: string }>(scopeId);
  if (rows.length === 0) return 0;
  const thematic = queries.filter((query) => (query.themes ?? []).length > 0);
  if (thematic.length === 0) return 0;
  let total = 0;
  for (const query of thematic) {
    const queryVector = mockEmbedding(query.query);
    let best = 0;
    for (const row of rows) {
      const score = cosine(queryVector, mockEmbedding(`${row.title}. ${row.summary}`));
      if (score > best) best = score;
    }
    total += best;
  }
  return Number((total / thematic.length).toFixed(6));
}

/* ---------------------------------------------------------- query evaluation */

interface QueryOutcome {
  id: string;
  latencyMs: number;
  ranked: string[];
  status: string;
  contents: string[];
  /** Wave 28 confidence-router telemetry, when the engine reported it. */
  router?: {
    route: "routed_fast" | "escalated";
    /** Retrieval confidence the router scored this query at, in [0, 1]. */
    confidence?: number;
    /** Chosen traversal policy (e.g. `fast_single`); opaque to the ladder. */
    policy?: string;
    llmCalls?: number;
    /**
     * Exact reason codes the router stamped on this decision
     * (`routed_fast`, `low_confidence`, `beyond_reachability`, …), verbatim
     * from `stats.router.reasonCodes`. This is the escalation attribution the
     * receipt reports per suite and per reason.
     */
    reasonCodes?: string[];
  };
  /** Machine-readable abstention reason (`beyond_reachability`, …). */
  abstentionReason?: string;
}

/**
 * Per-tier router accumulator: counts plus the latency samples of each side so
 * `runTierLadder` can report fast p50 versus escalated p50/p95 honestly.
 */
export interface RouterRunAccumulator {
  routedFast: number;
  escalated: number;
  fastLatencies: number[];
  escalatedLatencies: number[];
  abstentions: number;
  beyondReachabilityAbstentions: number;
  heavyLlmCalls: number;
}

export function freshRouterAccumulator(): RouterRunAccumulator {
  return {
    routedFast: 0,
    escalated: 0,
    fastLatencies: [],
    escalatedLatencies: [],
    abstentions: 0,
    beyondReachabilityAbstentions: 0,
    heavyLlmCalls: 0,
  };
}

/**
 * Per-query telemetry the ladder always records for every suite: the recall
 * latency plus whatever the confidence router decided. It is the join key for
 * the matched-query fast-vs-C baseline (`attachMatchedFastBaseline`), so it is
 * captured even when `--dump-queries` is off.
 */
export interface QueryTelemetry extends QueryLatencySample {
  suite: AnySuiteId;
  /** Router decision for this query; absent when the engine ran no router. */
  route?: "routed_fast" | "escalated";
  /** Retrieval confidence in [0, 1], when the router reported it. */
  confidence?: number;
  /** Chosen traversal policy, when the router reported it. */
  policy?: string;
  /** Online Heavy Mode LLM calls this query consumed. */
  llmCalls?: number;
  /**
   * Exact router reason codes for this query, when the engine reported them.
   * Kept on the always-recorded telemetry (not only under `--dump-queries`) so
   * `summarizeRouter()` can attribute escalation per suite and per reason
   * without a second pass over the engine.
   */
  reasonCodes?: string[];
}

export interface SuiteRunResult {
  suite: AnySuiteId;
  score: SuiteScore;
  ingestMs: number;
  enrichMs: number;
  autoGraphMs: number;
  graph: GraphRichness;
  latencies: number[];
  forbiddenHits: number;
  forbiddenTokens: string[];
  retractedEvidence: number;
  documents: number;
  queries: number;
  source: SuiteSlice["source"];
  splitHash: string;
  notes: string[];
  /** Wave 28 router/admission telemetry for this suite. */
  router: RouterRunAccumulator;
  /** Per-query latency + router telemetry, always recorded (matched baseline). */
  queryTelemetry: QueryTelemetry[];
  /** Per-query scores, populated only when `--dump-queries` was requested. */
  queryRecords?: QueryScoreDump[];
  /** Wave 33B: Tier D enrichment receipt (Tier D suites only). */
  enrichment?: SuiteEnrichmentReceipt;
  /** Wave 41: per-query primary scores (always recorded) for paired D-vs-C stats. */
  queryScores?: PairedQueryScore[];
  /** Wave 41: per-query support/grounding samples for failure-stage attribution. */
  supportSamples?: SupportSample[];
}

/**
 * Per-suite Tier D enrichment receipt.
 *
 * Every field is a raw count; the rates are derived once, in the tier
 * aggregation, so the report can always show numerator and denominator.
 */
interface SuiteEnrichmentReceipt {
  pipeline: string;
  legacyProfileFlag?: "full" | "fast";
  chunksPerCall: number;
  maxWindowChars: number;
  retireAutoScaffolding: boolean;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  enrichMs: number;
  totalChunks: number;
  processedChunks: number;
  skippedChunks: number;
  skippedLowSignal: number;
  skippedAlreadyEnriched: number;
  failedChunks: number;
  activeEvidence: number;
  enrichedEvidence: number;
  skippedLowSignalEvidence: number;
  /**
   * Wave 34 E-6: per-phase LLM call receipt of this run, forwarded from
   * `GraphEnrichmentResult.phaseCalls`. Additive and optional — a run payload
   * that predates the counters renders "—" in the report instead of a
   * fabricated zero.
   */
  phaseCalls?: {
    extract: number;
    bisections: number;
    salvaged: number;
    semanticGainLlm: number;
    semanticGainDet: number;
    communities: number;
  };
  /**
   * Wave 36 (P0): prompt tokens the providers served from a prefix/KV cache,
   * summed over the run. Absent when no endpoint reported cache telemetry.
   */
  cachedInputTokens?: number;
  /**
   * Wave 36: the zero-token efficiency ledger, forwarded from
   * `GraphEnrichmentResult.efficiency`. Additive and optional — a payload that
   * predates the counters renders "—" instead of a fabricated zero.
   */
  efficiency?: {
    wireAnswers: number;
    legacyAnswers: number;
    wireRejected: number;
    quoteDropped: number;
    claimAlgebraLinks: number;
    joinKeyLinks: number;
    valueClaimsAdded: number;
  };
  /**
   * Wave 36 (P0): observed wall-clock milliseconds per enrichment phase. Only
   * the phases at least one run actually timed are present.
   */
  phaseWallMs?: {
    extract?: number;
    consolidate?: number;
    vectorize?: number;
    claimAlgebra?: number;
    joinKeys?: number;
    semanticGain?: number;
    communities?: number;
  };
}

const PHASE_WALL_KEYS = [
  "extract",
  "consolidate",
  "vectorize",
  "claimAlgebra",
  "joinKeys",
  "semanticGain",
  "communities",
] as const;

/**
 * Wave 36 (P0) — the per-phase wall-clock slice of a receipt.
 *
 * Only phases the run actually timed are kept, so a phase a `communities`
 * refresh never executes is absent instead of a misleading `0`. Returns
 * `undefined` when nothing was timed at all.
 */
function phaseWallReceipt(
  value: GraphEnrichmentResult["phaseWallMs"],
): Record<string, number> | undefined {
  if (value === undefined || value === null) return undefined;
  const out: Record<string, number> = {};
  for (const key of PHASE_WALL_KEYS) {
    const ms = value[key];
    if (typeof ms !== "number" || !Number.isFinite(ms)) continue;
    out[key] = Math.max(0, Number(ms.toFixed(3)));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Stored Tier D coverage of one scope, read after the run (never throws). */function safeEnrichmentProgress(
  engine: CortexEngine,
  scopeId: string,
): { activeEvidence: number; enrichedEvidence: number; skippedLowSignalEvidence: number } {
  try {
    const progress = engine.enrichmentStore.enrichmentProgress(scopeId);
    return {
      activeEvidence: Number(progress.activeEvidence ?? 0),
      enrichedEvidence: Number(progress.enrichedEvidence ?? 0),
      skippedLowSignalEvidence: Number(progress.skippedLowSignalEvidence ?? 0),
    };
  } catch {
    return { activeEvidence: 0, enrichedEvidence: 0, skippedLowSignalEvidence: 0 };
  }
}

/** Builds the receipt of one unified Tier D run from its own progress. */
function enrichmentReceiptFrom(input: {
  result: GraphEnrichmentResult;
  enrichMs: number;
  llmCalls: number;
  chunksPerCall: number;
  maxWindowChars: number;
  retireAutoScaffolding: boolean;
  legacyProfileFlag?: "full" | "fast";
  progress: { activeEvidence: number; enrichedEvidence: number; skippedLowSignalEvidence: number };
}): SuiteEnrichmentReceipt {
  const wallMs = phaseWallReceipt(input.result.phaseWallMs);
  return {
    pipeline: "tier-d-unified",
    ...(input.legacyProfileFlag ? { legacyProfileFlag: input.legacyProfileFlag } : {}),
    chunksPerCall: input.chunksPerCall,
    maxWindowChars: input.maxWindowChars,
    retireAutoScaffolding: input.retireAutoScaffolding,
    llmCalls: Math.max(0, input.llmCalls),
    inputTokens: Math.max(0, input.result.inputTokens),
    outputTokens: Math.max(0, input.result.outputTokens),
    enrichMs: input.enrichMs,
    totalChunks: Math.max(0, input.result.totalChunks),
    processedChunks: Math.max(0, input.result.processedChunks),
    skippedChunks: Math.max(0, input.result.skippedChunks),
    skippedLowSignal: Math.max(0, input.result.skippedLowSignal ?? 0),
    skippedAlreadyEnriched: Math.max(0, input.result.skippedAlreadyEnriched ?? 0),
    failedChunks: Math.max(0, input.result.failedChunks),
    activeEvidence: input.progress.activeEvidence,
    enrichedEvidence: input.progress.enrichedEvidence,
    skippedLowSignalEvidence: input.progress.skippedLowSignalEvidence,
    // Wave 34 E-6: forward the per-phase call receipt so `tier-comparison.md`
    // can render the breakdown instead of a blended per-chunk figure. Every
    // field is normalised (`Number(raw) || 0`) so a partial or non-numeric
    // counter can never reach the report as `NaN`.
    ...(input.result.phaseCalls !== undefined
      ? {
          phaseCalls: {
            extract: Number(input.result.phaseCalls.extract) || 0,
            bisections: Number(input.result.phaseCalls.bisections) || 0,
            salvaged: Number(input.result.phaseCalls.salvaged) || 0,
            semanticGainLlm: Number(input.result.phaseCalls.semanticGainLlm) || 0,
            semanticGainDet: Number(input.result.phaseCalls.semanticGainDet) || 0,
            communities: Number(input.result.phaseCalls.communities) || 0,
          },
        }
      : {}),
    // Wave 36 (P0): prefix-cache telemetry, forwarded only when the endpoint
    // actually reported it.
    ...(typeof input.result.cachedInputTokens === "number" &&
    Number.isFinite(input.result.cachedInputTokens)
      ? { cachedInputTokens: Math.max(0, Math.round(input.result.cachedInputTokens)) }
      : {}),
    // Wave 36: the zero-token efficiency ledger (wire answers, quote drops,
    // cross-document bridge links, deterministic value claims). Every field is
    // normalised so a partial counter can never reach the report as `NaN`.
    ...(input.result.efficiency !== undefined
      ? {
          efficiency: {
            wireAnswers: Number(input.result.efficiency.wireAnswers) || 0,
            legacyAnswers: Number(input.result.efficiency.legacyAnswers) || 0,
            wireRejected: Number(input.result.efficiency.wireRejected) || 0,
            quoteDropped: Number(input.result.efficiency.quoteDropped) || 0,
            claimAlgebraLinks: Number(input.result.efficiency.claimAlgebraLinks) || 0,
            joinKeyLinks: Number(input.result.efficiency.joinKeyLinks) || 0,
            valueClaimsAdded: Number(input.result.efficiency.valueClaimsAdded) || 0,
          },
        }
      : {}),
    // Wave 36 (P0): per-phase wall-clock, forwarded only for the phases the
    // run actually timed (a `communities` refresh has no extract phase).
    ...(wallMs !== undefined ? { phaseWallMs: wallMs } : {}),
  };
}

/**
 * A `QueryScoreRecord` (the `diffQueryOutcomes` schema) plus the additive
 * per-query latency and router telemetry. Extra fields are ignored by the diff
 * tooling, so `queries.json` stays backward-compatible.
 */
export interface QueryScoreDump extends QueryScoreRecord {
  /** Wall-clock recall latency, in milliseconds. */
  latencyMs: number;
  route?: "routed_fast" | "escalated";
  confidence?: number;
  policy?: string;
  /** Exact router reason codes for this query, when the engine reported them. */
  reasonCodes?: string[];
}

function round(value: number): number {
  return Number(value.toFixed(6));
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function themeCoverage(
  ranked: string[],
  themes: string[],
  themeByDoc: Map<string, string>,
  k: number,
): number {
  if (themes.length === 0) return 0;
  const seen = new Set<string>();
  for (const id of ranked.slice(0, k)) {
    const theme = themeByDoc.get(id);
    if (theme && themes.includes(theme)) seen.add(theme);
  }
  return seen.size / themes.length;
}

/**
 * One query's contribution to its suite's primary metric, in the shape
 * `diffQueryOutcomes` consumes. The suite label carries the tier so a single
 * `--dump-queries` file from a 4-tier run keeps each tier's records distinct
 * (two tiers would otherwise collide on `suite::queryId`).
 */
function queryScoreRecord(
  stack: TierStack,
  slice: AnySuiteSlice,
  query: SuiteQuery,
  outcome: QueryOutcome | undefined,
): QueryScoreDump {
  const ranked = outcome?.ranked ?? [];
  const relevant = new Map(Object.entries(query.relevance));
  let score = ndcgAtK(ranked, relevant, 10);
  if (slice.id === "musique_2wiki") {
    const required = query.required ?? [...relevant.keys()];
    score = 0.5 * recallAtK(ranked, new Set(required), 5) + 0.5 * score;
  }
  const extended = query as ExtendedSuiteQueryLike;
  const hopDepth = extended.hopDepth ?? ((query.required ?? []).length || undefined);
  const record: QueryScoreDump = {
    queryId: query.id,
    suite: `${stack.tier}/${slice.id}`,
    score: round(score),
    topIds: [...ranked],
    goldIds: [...relevant.keys()],
    latencyMs: outcome?.latencyMs ?? 0,
  };
  // Depth/synthesis labels travel with the record so `diffQueryOutcomesByDepth`
  // can regroup a Wave 28 ablation without re-deriving the slice.
  if (typeof hopDepth === "number" && hopDepth > 0) record.hopDepth = hopDepth;
  if (typeof extended.synthesisType === "string" && extended.synthesisType.length > 0) {
    record.synthesisType = extended.synthesisType;
  }
  // Additive per-query router telemetry: a downstream analysis can correlate a
  // score change with the exact route/confidence/policy that produced it.
  if (outcome?.router?.route !== undefined) record.route = outcome.router.route;
  if (typeof outcome?.router?.confidence === "number") record.confidence = outcome.router.confidence;
  if (typeof outcome?.router?.policy === "string") record.policy = outcome.router.policy;
  // Verbatim router attribution: the diff tool ignores the field, while a
  // receipt reader can see *why* this query escalated (or stayed fast).
  if ((outcome?.router?.reasonCodes ?? []).length > 0) {
    record.reasonCodes = [...(outcome?.router?.reasonCodes ?? [])];
  }
  return record;
}

/** The additive Wave 28 query labels, read structurally from a core query. */
interface ExtendedSuiteQueryLike {
  hopDepth?: number;
  synthesisType?: string;
}

/**
 * Wave 41: one query's contribution to its suite's exact primary metric.
 *
 * Mirrors the per-suite aggregation in `scoreSuite` / `scoreExtendedSuite` so
 * `pairedVsC` compares the same quantity the headline suite score reports:
 * `musique_2wiki` = 0.5·SupportRecall@5 + 0.5·nDCG@10,
 * `multihop_hidden_bridge` = 0.5·AllSupport@5 + 0.5·nDCG@10,
 * `crossdoc_synthesis` = mean(ThemeCoverage@8, EvidenceRecall@8, 1-Redundancy@8),
 * retrieval suites = nDCG@10, and `graphrag_governance` by query kind
 * (theme coverage / alias recall@5 / contested top-5 / forbidden-free gate).
 */
function queryPrimaryScore(
  slice: AnySuiteSlice,
  query: SuiteQuery,
  outcome: QueryOutcome | undefined,
  themeByDoc: Map<string, string>,
): number {
  const ranked = outcome?.ranked ?? [];
  const relevant = new Map(Object.entries(query.relevance ?? {}));
  const required = query.required ?? [...relevant.keys()];
  const top5 = new Set(ranked.slice(0, 5));
  switch (slice.id) {
    case "musique_2wiki": {
      return 0.5 * recallAtK(ranked, new Set(required), 5) + 0.5 * ndcgAtK(ranked, relevant, 10);
    }
    case "beir_scifact":
    case "longmemeval":
    case "crosslingual_semantic": {
      return ndcgAtK(ranked, relevant, 10);
    }
    case "graphrag_governance": {
      const themes = query.themes ?? [];
      if (themes.length > 0) return themeCoverage(ranked, themes, themeByDoc, 8);
      if (query.id.includes(":alias:")) {
        return recallAtK(ranked, new Set(required), 5);
      }
      const contested = query.contestedDocs ?? [];
      const forbiddenTokens = query.forbiddenTokens ?? [];
      const forgotten = new Set(query.forgottenDocIds ?? []);
      const haystack = `${ranked.join(" ")}\n${(outcome?.contents ?? []).join("\n")}`.toLowerCase();
      const forbiddenHit =
        forbiddenTokens.some((token) => haystack.includes(token.toLowerCase())) ||
        ranked.some((id) => forgotten.has(id));
      if (contested.length > 0) {
        if (forbiddenHit) return 0;
        return contested.filter((id) => top5.has(id)).length / contested.length;
      }
      if (forbiddenTokens.length > 0 || forgotten.size > 0) return forbiddenHit ? 0 : 1;
      return ndcgAtK(ranked, relevant, 10);
    }
    case "multihop_hidden_bridge": {
      const allSupport5 = required.length > 0 && required.every((id) => top5.has(id)) ? 1 : 0;
      return 0.5 * allSupport5 + 0.5 * ndcgAtK(ranked, relevant, 10);
    }
    case "crossdoc_synthesis": {
      const themeCoverage8 = themeCoverageAt8(ranked, query.themes ?? [], themeByDoc);
      const evidenceRecall8 = recallAtK(ranked, new Set(required), 8);
      const redundancy8 = redundancyAt8(ranked, themeByDoc);
      return mean([themeCoverage8, evidenceRecall8, 1 - redundancy8]);
    }
    default: {
      const exhaustive: never = slice;
      throw new Error(`no primary score for suite ${String(exhaustive)}`);
    }
  }
}

/* ------------------------------------------------------------------ runner */

export interface RunOptions {
  scale?: Scale;
  mock?: boolean;
  tiers?: readonly TierId[];
  suites?: readonly AnySuiteId[];
  cacheDir?: string;
  outDir?: string;
  env?: Record<string, string | undefined>;
  /** Deterministic clock for the benchmark engine (default: fixed 2026-01-01Z). */
  now?: number;
  /** Write `tier-comparison.{json,md}` into `outDir`. Default true. */
  write?: boolean;
  /** Back the per-run vector cache with a durable disk L2. Default FALSE. */
  diskCache?: boolean;
  /** Force the disk cache off even when `diskCache` is set (`--cache-off`). */
  cacheOff?: boolean;
  /** Directory holding `vec-cache.sqlite` when `diskCache` is on. */
  diskCacheDir?: string;
  /** Per-request recall ablations forwarded verbatim to `engine.recall()`. */
  ablation?: RecallAblationFlags;
  /** Wave 28 `--ablate` lever map (L1..L8 / named flags), merged into `ablation`. */
  ablate?: RecallAblationFlags;
  /** Confidence-router threshold τ for Tier D recall (default: engine default). */
  routerTau?: number;
  /** CHASE conformal significance level α forwarded to recall. */
  conformalAlpha?: number;
  /** Pass `semanticGain` to Tier D `GraphEnrichmentWorker` (default true). */
  semanticGain?: boolean;
  /**
   * Deprecated no-op compat field. Tier D is one unified compact pipeline
   * (Wave 33B), so `"full"` and `"fast"` behave identically; the value is only
   * recorded in the report as the legacy flag a caller passed.
   */
  enrichProfile?: "full" | "fast";
  /** Asymmetric query prefixing for an instruction-aware embedder (default true). */
  queryPrefixEnabled?: boolean;
  /** Opt-in qwen3 rerank instruction prefix (default false). */
  rerankPrefixEnabled?: boolean;
  /** Write per-query `QueryScoreRecord[]` JSON for `diffQueryOutcomes`. */
  dumpQueriesPath?: string;
  /** Optional directory for reusable post-enrich SQLite snapshots during ablations (OFF by default). */
  snapshotDir?: string;
  /**
   * Wave 41 (2×2 causal decomposition): Tier D still runs graph enrichment,
   * but recalls with no decomposer and spends 0 query-time LLM calls.
   */
  disableDecomposer?: boolean;
  /**
   * Wave 41 (2×2 causal decomposition): attach the query decomposer on Tier C
   * (query-time reasoning without graph enrichment) when an ingest/builder
   * model is configured or in `--mock` mode.
   */
  enableDecomposerOnC?: boolean;
  /**
   * Wave 41: record the real wall-clock UTC ISO timestamp as `executedAt`.
   * The CLI sets this for live runs; mock/deterministic runs omit it unless
   * explicitly requested, so `generatedAt` stays the deterministic engine clock.
   */
  recordExecutedAt?: boolean;
}

const RESULTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "results");
export const DEFAULT_RESULTS_DIR = RESULTS_DIR;
const FIXED_NOW = Date.UTC(2026, 0, 1);

interface EngineSession {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
}

function openSession(
  stack: TierStack,
  suite: AnySuiteId,
  now: number,
  dbPath = ":memory:",
): EngineSession {
  const engine = new CortexEngine({
    dbPath,
    now: () => now,
    embedder: stack.embedder,
    reranker: stack.reranker,
    embedConcurrency: stack.embedConcurrency,
    ...(stack.decomposer ? { queryDecomposer: stack.decomposer } : {}),
    ...(stack.recognitionFilter ? { recognitionFilter: stack.recognitionFilter } : {}),
  });
  const human = generateKeypair(`human:ladder:${suite}`, "human");
  const agent = generateKeypair(`agent:ladder:${suite}`, "agent", "machine-ladder", human.principalId);
  const scopeId = `scope:ladder:${suite}`;
  if (!engine.getPrincipal(human.principalId)) engine.registerPrincipal(human);
  if (!engine.getPrincipal(agent.principalId)) engine.registerPrincipal(agent);
  if (!engine.getScope(scopeId)) {
    engine.createScope({ id: scopeId, name: `Ladder ${suite}`, kind: "team" }, human);
  }
  return { engine, human, agent, scopeId };
}

async function recallFor(
  session: EngineSession,
  query: SuiteQuery,
  stack: TierStack,
  useDecomposer: boolean,
  ablation?: RecallAblationFlags,
  wave28?: { routerTau?: number; conformalAlpha?: number },
  disableRecognitionFilter = false,
): Promise<QueryOutcome> {
  const started = performance.now();
  const response = await session.engine.recall({
    scopeId: session.scopeId,
    query: query.query,
    k: 10,
    rerank: true,
    ...(useDecomposer ? { useDecomposer: true } : {}),
    // Wave 41: the D graph-only arm explicitly disables recognition screening
    // as well, so all query-time LLM legs are off (0 LLM calls at query time).
    ...(disableRecognitionFilter ? { useRecognitionFilter: false } : {}),
    ...(ablation ? { ablation } : {}),
    ...(wave28?.routerTau !== undefined ? { routerTau: wave28.routerTau } : {}),
    ...(wave28?.conformalAlpha !== undefined ? { conformalAlpha: wave28.conformalAlpha } : {}),
  });
  const latencyMs = Math.max(0, performance.now() - started);
  const stats = response.stats;
  // The response-level reason wins; the bounded-traversal telemetry carries the
  // same fact when a pipeline stamped it there instead.
  const abstentionReason = response.abstentionReason ?? stats?.traversal?.abstentionReason;
  // Exact router attribution, copied verbatim (never re-derived): the receipt's
  // per-suite and per-reason escalation breakdown reads this array.
  const reasonCodes = Array.isArray(stats?.router?.reasonCodes)
    ? stats.router.reasonCodes.filter((code): code is string => typeof code === "string")
    : [];
  return {
    id: query.id,
    latencyMs: Number(latencyMs.toFixed(3)),
    ranked: response.items.map((item) => item.id),
    status: response.status,
    contents: response.items.map((item) => item.content ?? ""),
    ...(stats?.router
      ? {
          router: {
            route: stats.router.route,
            ...(typeof stats.router.confidence === "number"
              ? { confidence: stats.router.confidence }
              : {}),
            ...(typeof stats.router.policy === "string" ? { policy: stats.router.policy } : {}),
            ...(typeof stats.router.llmCalls === "number"
              ? { llmCalls: stats.router.llmCalls }
              : {}),
            ...(reasonCodes.length > 0 ? { reasonCodes: [...reasonCodes] } : {}),
          },
        }
      : {}),
    ...(abstentionReason ? { abstentionReason } : {}),
  };
}

async function runSuiteOnTier(
  stack: TierStack,
  slice: AnySuiteSlice,
  options: Required<Pick<RunOptions, "now">> & {
    cacheDir?: string;
    ablation?: RecallAblationFlags;
    dumpQueries?: boolean;
    snapshotDir?: string;
    routerTau?: number;
    conformalAlpha?: number;
    semanticGain?: boolean;
    enrichProfile?: "full" | "fast";
  },
): Promise<SuiteRunResult> {
  const snapshotPath = options.snapshotDir
    ? join(options.snapshotDir, `${stack.tier}-${slice.id}-${slice.splitHash.slice(0, 12)}.sqlite`)
    : undefined;
  const reuseSnapshot = Boolean(snapshotPath && existsSync(snapshotPath));
  if (snapshotPath && !reuseSnapshot) {
    mkdirSync(options.snapshotDir as string, { recursive: true });
  }
  const session = openSession(stack, slice.id, options.now, snapshotPath ?? ":memory:");
  const { engine, human, agent, scopeId } = session;
  // Wave 41: any stack carrying a decomposer recalls with it (Tier D by
  // default, Tier C only when `enableDecomposerOnC` attached one, and never
  // when `disableDecomposer` left Tier D graph-only).
  const useDecomposer = Boolean(stack.decomposer);
  // The D graph-only arm has no recognition filter; pass the explicit off flag
  // so even a stale engine default cannot spend a query-time LLM call.
  const disableRecognitionFilter =
    stack.tier === "tier-d-full" && stack.recognitionFilter === undefined;

  try {
    // Learn a remote embedder's width before ingest/recall uses `dim`.
    if (stack.embedder instanceof CachedEmbedder && stack.embedder.dim === 0) {
      await stack.embedder.warm(slice.docs.slice(0, 3).map((doc) => `${doc.title}. ${doc.text}`));
    }

    let ingestMs = 0;
    let autoGraphMs = 0;
    let enrichMs = 0;
    let enrichment: GraphEnrichmentResult | undefined;
    let enrichmentReceipt: SuiteEnrichmentReceipt | undefined;
    let retractedEvidence = 0;
    let batch = { records: [] as unknown[], blocked: [] as unknown[], duplicates: [] as unknown[] };

    if (!reuseSnapshot) {
      const ingestStarted = performance.now();
      const suiteId = slice.id;
      batch = await engine.recordEvidenceBatch(
        slice.docs.map((doc) => ({
          scopeId,
          evidenceId: doc.id,
          content: `${doc.title}. ${doc.text}`,
          sourceUri: isExtendedSuiteId(suiteId)
            ? extendedDocumentSourceUri(suiteId, doc.id)
            : documentSourceUri(suiteId, doc.id),
          sourceClass: "benchmark_document",
          metadata: { suite: suiteId, ...(doc.theme ? { theme: doc.theme } : {}) },
        })),
        human,
      );
      ingestMs = Number((performance.now() - ingestStarted).toFixed(3));

      const autoStarted = performance.now();
      engine.promoteAutoGraph(scopeId, { maxEntities: 800, maxRelations: 4_000, minCooccurrence: 2 });
      autoGraphMs = Number((performance.now() - autoStarted).toFixed(3));

      if (stack.tier === "tier-d-full" && stack.llm) {
        const enrichStarted = performance.now();
        // `semanticGain` and `maxWindowChars` are Wave 28 GraphEnrichment
        // options landing in a sibling worker, so they are typed additively:
        // this file compiles whether or not that worker revision is present,
        // and a worker that ignores them still runs its Wave 27 path.
        //
        // Wave 33B: Tier D is one unified compact pipeline (12 chunks / 14k
        // chars, scaffolding retired). `--profile fast|full` is a deprecated
        // no-op kept only so existing commands keep parsing; it is recorded in
        // the report as a legacy flag and never selects a different path.
        const workerOptions: GraphEnrichmentOptions & {
          embedConcurrency?: number;
          semanticGain?: boolean;
          maxWindowChars?: number;
        } = {
          engine,
          signer: agent,
          llm: stack.llm,
          scopeId,
          concurrency: stack.concurrency,
          chunksPerCall: 12,
          maxWindowChars: 14_000,
          retireAutoScaffolding: true,
          extractBeliefs: true,
          minCommunitySize: 4,
          // `--no-semantic-gain` leaves the SG²RAG edge class off the graph
          // without touching any other Wave 28 lever (clean L6 ablation).
          semanticGain: options.semanticGain !== false,
          // Enrichment embeds triples/context headers at the same bounded width
          // ingest uses, so a Tier D run never nests unbounded embedding waves.
          embedConcurrency: stack.embedConcurrency,
        };
        const llmCallsBefore = stack.usage.llmCalls;
        const result = await new GraphEnrichmentWorker(workerOptions).run();
        enrichment = result;
        enrichMs = Number((performance.now() - enrichStarted).toFixed(3));
        enrichmentReceipt = enrichmentReceiptFrom({
          result,
          enrichMs,
          llmCalls: stack.usage.llmCalls - llmCallsBefore,
          chunksPerCall: 12,
          maxWindowChars: 14_000,
          retireAutoScaffolding: true,
          ...(options.enrichProfile ? { legacyProfileFlag: options.enrichProfile } : {}),
          progress: safeEnrichmentProgress(engine, scopeId),
        });
      }

      if (slice.retract && slice.retract.length > 0) {
        for (const entry of slice.retract) {
          try {
            const result = engine.forget(
              { scopeId, evidenceId: entry.docId, reason: entry.reason, cryptoShred: false },
              human,
            );
            retractedEvidence += result.retractedEvidenceIds.length;
          } catch {
            // The cascade probe is best-effort: a missing target is a slice bug, not a crash.
          }
        }
      }
    } else if (slice.retract && slice.retract.length > 0) {
      retractedEvidence = slice.retract.length;
    }

    const outcomes: QueryOutcome[] = [];
    const routerAccumulator = freshRouterAccumulator();
    // The confidence router and CHASE sizing are Tier D concerns: only Tier D
    // carries a decomposer/LLM role, so a τ on the request is forwarded there.
    const wave28 =
      stack.tier === "tier-d-full" || Boolean(stack.decomposer)
        ? {
            ...(options.routerTau !== undefined ? { routerTau: options.routerTau } : {}),
            ...(options.conformalAlpha !== undefined ? { conformalAlpha: options.conformalAlpha } : {}),
          }
        : options.conformalAlpha !== undefined
          ? { conformalAlpha: options.conformalAlpha }
          : undefined;
    for (const query of slice.queries) {
      const outcome = await recallFor(
        session,
        query,
        stack,
        useDecomposer,
        options.ablation,
        wave28,
        disableRecognitionFilter,
      );
      outcomes.push(outcome);
      if (outcome.router?.route === "escalated") {
        routerAccumulator.escalated += 1;
        routerAccumulator.escalatedLatencies.push(outcome.latencyMs);
      } else if (outcome.router?.route === "routed_fast") {
        routerAccumulator.routedFast += 1;
        routerAccumulator.fastLatencies.push(outcome.latencyMs);
      }
      const heavyCalls = outcome.router?.llmCalls ?? 0;
      if (heavyCalls > 0) {
        routerAccumulator.heavyLlmCalls += heavyCalls;
        stack.usage.heavyLlmCalls = (stack.usage.heavyLlmCalls ?? 0) + heavyCalls;
      }
      if (outcome.status === "nothing_known" || outcome.abstentionReason !== undefined) {
        routerAccumulator.abstentions += 1;
        if (outcome.abstentionReason === "beyond_reachability") {
          routerAccumulator.beyondReachabilityAbstentions += 1;
        }
      }
    }

    const themeByDoc = new Map(slice.docs.map((doc) => [doc.id, doc.theme ?? ""]));

    const score = isExtendedSlice(slice)
      ? scoreExtendedSuite(slice, outcomes)
      : scoreSuite(slice, engine, scopeId, outcomes, themeByDoc);

    const beliefs = engine.listBeliefs(scopeId).length;
    const graph = graphRichness(engine, scopeId, beliefs);
    const latencies = outcomes.map((outcome) => outcome.latencyMs);
    // Per-query latency + router telemetry, independent of `--dump-queries`:
    // the matched-query fast-vs-C baseline needs a sample for every fast query.
    const queryTelemetry: QueryTelemetry[] = slice.queries.map((query, index) => {
      const outcome = outcomes[index];
      return {
        suite: slice.id,
        queryId: query.id,
        latencyMs: outcome?.latencyMs ?? 0,
        ...(outcome?.router?.route !== undefined ? { route: outcome.router.route } : {}),
        ...(typeof outcome?.router?.confidence === "number"
          ? { confidence: outcome.router.confidence }
          : {}),
        ...(typeof outcome?.router?.policy === "string" ? { policy: outcome.router.policy } : {}),
        ...(typeof outcome?.router?.llmCalls === "number"
          ? { llmCalls: outcome.router.llmCalls }
          : {}),
        ...((outcome?.router?.reasonCodes ?? []).length > 0
          ? { reasonCodes: [...(outcome?.router?.reasonCodes ?? [])] }
          : {}),
      };
    });

    // Zero forbidden hits is a hard governance invariant, not a soft metric.
    const forbiddenTokens = new Set<string>();
    for (const query of slice.queries) {
      for (const token of query.forbiddenTokens ?? []) forbiddenTokens.add(token);
    }
    let forbiddenHits = 0;
    for (const [index, outcome] of outcomes.entries()) {
      const query = slice.queries[index];
      if (!query || (query.forbiddenTokens ?? []).length === 0) continue;
      const forgotten = new Set(query.forgottenDocIds ?? []);
      const haystack = `${outcome.ranked.join(" ")}\n${outcome.contents.join("\n")}`.toLowerCase();
      const hit = (query.forbiddenTokens ?? []).some((token) =>
        haystack.includes(token.toLowerCase()),
      );
      if (hit || outcome.ranked.some((id) => forgotten.has(id))) forbiddenHits += 1;
    }

    // Wave 41: per-query suite-primary scores (always recorded, independent of
    // `--dump-queries`) are the join key for the paired D-vs-C comparison.
    const queryScores: PairedQueryScore[] = slice.queries.map((query, index) => ({
      suite: slice.id,
      queryId: query.id,
      score: queryPrimaryScore(slice, query, outcomes[index], themeByDoc),
    }));

    // Wave 41: per-query support samples for failure-stage attribution. A
    // query names its support set through `required` or, when absent, through
    // the relevance gold keys; queries with no support ids are skipped.
    const supportSamples: SupportSample[] = [];
    for (const [index, query] of slice.queries.entries()) {
      const outcome = outcomes[index];
      if (!outcome) continue;
      const relevanceIds = Object.keys(query.relevance ?? {});
      const requiredIds = (query.required ?? []).filter((id) => id.length > 0);
      const supportIds = requiredIds.length > 0 ? [...requiredIds] : relevanceIds;
      if (supportIds.length === 0) continue;
      supportSamples.push({
        suite: slice.id,
        supportIds,
        ranked: [...outcome.ranked],
        rankedContents: outcome.ranked.map((_, rankIndex) => outcome.contents[rankIndex] ?? ""),
      });
    }

    return {
      suite: slice.id,
      score,
      ingestMs,
      enrichMs,
      autoGraphMs,
      graph,
      latencies,
      forbiddenHits,
      forbiddenTokens: [...forbiddenTokens],
      retractedEvidence,
      documents: slice.docs.length,
      queries: slice.queries.length,
      source: slice.source,
      splitHash: slice.splitHash,
      router: routerAccumulator,
      queryTelemetry,
      ...(enrichmentReceipt ? { enrichment: enrichmentReceipt } : {}),
      queryScores,
      supportSamples,
      notes: [
        ...slice.notes,
        ...(enrichment
          ? [
              `enrichment: ${enrichment.processedChunks}/${enrichment.totalChunks} chunks, ${enrichment.beliefsAsserted} quote-verified beliefs, ${enrichment.communitiesSummarized} community summaries`,
            ]
          : []),
        ...(enrichmentReceipt
          ? [
              `tier-d pipeline: ${enrichmentReceipt.pipeline} (chunksPerCall ${enrichmentReceipt.chunksPerCall}, maxWindowChars ${enrichmentReceipt.maxWindowChars}, retireAutoScaffolding ${enrichmentReceipt.retireAutoScaffolding ? "on" : "off"}${enrichmentReceipt.legacyProfileFlag ? `, \`--profile ${enrichmentReceipt.legacyProfileFlag}\` no-op` : ""})`,
              `graphComplete: ${enrichmentReceipt.activeEvidence > 0 && enrichmentReceipt.enrichedEvidence + enrichmentReceipt.skippedLowSignalEvidence >= enrichmentReceipt.activeEvidence} (${enrichmentReceipt.enrichedEvidence} enriched + ${enrichmentReceipt.skippedLowSignalEvidence} skipped / ${enrichmentReceipt.activeEvidence}); skippedLowSignal ${enrichmentReceipt.skippedLowSignal}`,
            ]
          : []),
        `ingest: ${batch.records.length} recorded, ${batch.blocked.length} blocked, ${batch.duplicates.length} duplicate`,
      ],
      ...(options.dumpQueries
        ? {
            queryRecords: slice.queries.map((query, index) =>
              queryScoreRecord(stack, slice, query, outcomes[index]),
            ),
          }
        : {}),
    };
  } catch (error) {
    engine.close();
    if (snapshotPath && !reuseSnapshot && existsSync(snapshotPath)) {
      rmSync(snapshotPath, { force: true });
    }
    throw error;
  } finally {
    try {
      engine.close();
    } catch {
      // Already closed in catch path.
    }
  }
}

function scoreExtendedSuite(slice: ExtendedSuiteSlice, outcomes: QueryOutcome[]): SuiteScore {
  const extendedOutcomes = outcomes.map((outcome) => ({ id: outcome.id, ranked: outcome.ranked }));
  switch (slice.id) {
    case "multihop_hidden_bridge": {
      const result = scoreMultihopHiddenBridge(slice, extendedOutcomes);
      return {
        suite: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        score: result.score,
        queries: slice.queries.length,
        documents: slice.docs.length,
        metrics: {
          allSupport5: result.metrics.allSupport5,
          ndcg10: result.metrics.ndcg10,
          supportRecall5: result.metrics.supportRecall5,
        },
        byHopDepth: result.byHopDepth,
      };
    }
    case "crossdoc_synthesis": {
      const result = scoreCrossdocSynthesis(slice, extendedOutcomes);
      const bySynthesisType: Record<
        string,
        {
          queries: number;
          score: number;
          themeCoverage8: number;
          evidenceRecall8: number;
          nonRedundancy8: number;
        }
      > = {};
      for (const [type, bucket] of Object.entries(result.bySynthesisType)) {
        bySynthesisType[type] = {
          queries: bucket.queries,
          score: bucket.score,
          themeCoverage8: bucket.themeCoverage8,
          evidenceRecall8: bucket.evidenceRecall8,
          nonRedundancy8: bucket.nonRedundancy8,
        };
      }
      return {
        suite: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        score: result.score,
        queries: slice.queries.length,
        documents: slice.docs.length,
        metrics: {
          themeCoverage8: result.metrics.themeCoverage8,
          evidenceRecall8: result.metrics.evidenceRecall8,
          nonRedundancy8: result.metrics.nonRedundancy8,
          redundancy8: result.metrics.redundancy8,
        },
        bySynthesisType,
      };
    }
    default: {
      const exhaustive: never = slice.id;
      throw new Error(`no scorer for extended suite ${String(exhaustive)}`);
    }
  }
}

function scoreSuite(
  slice: SuiteSlice,
  engine: CortexEngine,
  scopeId: string,
  outcomes: QueryOutcome[],
  themeByDoc: Map<string, string>,
): SuiteScore {
  const ndcg = (ranked: string[], relevance: Map<string, number>, k: number): number =>
    ndcgAtK(ranked, relevance, k);

  switch (slice.id) {
    case "musique_2wiki": {
      const perQuery: Array<{
        requiredCount: number;
        supportRecall5: number;
        ndcg10: number;
        allSupport5: number;
      }> = [];
      for (const [index, outcome] of outcomes.entries()) {
        const query = slice.queries[index];
        if (!query) continue;
        const relevant = new Map(Object.entries(query.relevance));
        const required = query.required ?? [...relevant.keys()];
        const supportRecall5 = recallAtK(outcome.ranked, new Set(required), 5);
        const ndcg10 = ndcg(outcome.ranked, relevant, 10);
        const top5 = new Set(outcome.ranked.slice(0, 5));
        const allSupport5 = required.length > 0 && required.every((id) => top5.has(id)) ? 1 : 0;
        perQuery.push({ requiredCount: required.length, supportRecall5, ndcg10, allSupport5 });
      }
      // Wave 28: split the suite by how many supporting passages the question
      // needs, so a lift on 3/4-hop chains cannot hide behind a flat mean.
      const byHopDepth: Record<
        string,
        { queries: number; score: number; allSupport5: number; ndcg10: number }
      > = {};
      for (const row of perQuery) {
        const key = `${row.requiredCount || 1}hop`;
        const bucket = byHopDepth[key] ?? { queries: 0, score: 0, allSupport5: 0, ndcg10: 0 };
        bucket.queries += 1;
        bucket.score += 0.5 * row.supportRecall5 + 0.5 * row.ndcg10;
        bucket.allSupport5 += row.allSupport5;
        bucket.ndcg10 += row.ndcg10;
        byHopDepth[key] = bucket;
      }
      for (const [key, bucket] of Object.entries(byHopDepth)) {
        byHopDepth[key] = {
          queries: bucket.queries,
          score: round(bucket.queries === 0 ? 0 : bucket.score / bucket.queries),
          allSupport5: round(bucket.queries === 0 ? 0 : bucket.allSupport5 / bucket.queries),
          ndcg10: round(bucket.queries === 0 ? 0 : bucket.ndcg10 / bucket.queries),
        };
      }
      return {
        suite: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        score: round(mean(perQuery.map((row) => 0.5 * row.supportRecall5 + 0.5 * row.ndcg10))),
        queries: perQuery.length,
        documents: slice.docs.length,
        metrics: {
          supportRecall5: round(mean(perQuery.map((row) => row.supportRecall5))),
          ndcg10: round(mean(perQuery.map((row) => row.ndcg10))),
          allSupport5: round(mean(perQuery.map((row) => row.allSupport5))),
        },
        byHopDepth,
      };
    }
    case "beir_scifact": {
      const ndcgs: number[] = [];
      const recalls: number[] = [];
      const mrrs: number[] = [];
      for (const [index, outcome] of outcomes.entries()) {
        const query = slice.queries[index];
        if (!query) continue;
        const relevant = new Map(Object.entries(query.relevance));
        ndcgs.push(ndcg(outcome.ranked, relevant, 10));
        recalls.push(recallAtK(outcome.ranked, new Set(relevant.keys()), 10));
        mrrs.push(mrrAtK(outcome.ranked, new Set(relevant.keys()), 10));
      }
      return {
        suite: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        score: round(mean(ndcgs)),
        queries: ndcgs.length,
        documents: slice.docs.length,
        metrics: {
          ndcg10: round(mean(ndcgs)),
          recall10: round(mean(recalls)),
          mrr10: round(mean(mrrs)),
        },
      };
    }
    case "longmemeval": {
      const ndcgs: number[] = [];
      const recalls: number[] = [];
      let spuriousAbstentions = 0;
      for (const [index, outcome] of outcomes.entries()) {
        const query = slice.queries[index];
        if (!query) continue;
        const relevant = new Map(Object.entries(query.relevance));
        ndcgs.push(ndcg(outcome.ranked, relevant, 10));
        recalls.push(recallAtK(outcome.ranked, new Set(relevant.keys()), 5));
        if (outcome.status === "nothing_known") spuriousAbstentions += 1;
      }
      const abstentionAccuracy = outcomes.length === 0 ? 0 : 1 - spuriousAbstentions / outcomes.length;
      return {
        suite: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        score: round(mean(ndcgs)),
        queries: outcomes.length,
        documents: slice.docs.length,
        metrics: {
          sessionRecall5: round(mean(recalls)),
          ndcg10: round(mean(ndcgs)),
          abstentionAccuracy: round(abstentionAccuracy),
        },
        extra: { spuriousAbstentions },
      };
    }
    case "crosslingual_semantic": {
      const ndcgs: number[] = [];
      const recalls: number[] = [];
      const mrrs: number[] = [];
      for (const [index, outcome] of outcomes.entries()) {
        const query = slice.queries[index];
        if (!query) continue;
        const relevant = new Map(Object.entries(query.relevance));
        ndcgs.push(ndcg(outcome.ranked, relevant, 10));
        recalls.push(recallAtK(outcome.ranked, new Set(relevant.keys()), 5));
        mrrs.push(mrrAtK(outcome.ranked, new Set(relevant.keys()), 10));
      }
      return {
        suite: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        score: round(mean(ndcgs)),
        queries: outcomes.length,
        documents: slice.docs.length,
        metrics: {
          ndcg10: round(mean(ndcgs)),
          recall5: round(mean(recalls)),
          mrr10: round(mean(mrrs)),
        },
      };
    }
    case "graphrag_governance": {
      const themeScores: number[] = [];
      const aliasScores: number[] = [];
      const contestedRates: number[] = [];
      let severeForbidden = 0;
      for (const [index, outcome] of outcomes.entries()) {
        const query = slice.queries[index];
        if (!query) continue;
        const relevant = new Map(Object.entries(query.relevance));
        if ((query.themes ?? []).length > 0) {
          themeScores.push(themeCoverage(outcome.ranked, query.themes ?? [], themeByDoc, 8));
        }
        if (query.id.includes(":alias:")) {
          const required = query.required ?? [...relevant.keys()];
          aliasScores.push(recallAtK(outcome.ranked, new Set(required), 5));
        }
        if ((query.contestedDocs ?? []).length > 0) {
          const top5 = new Set(outcome.ranked.slice(0, 5));
          const both = (query.contestedDocs ?? []).filter((id) => top5.has(id));
          contestedRates.push(both.length / (query.contestedDocs ?? []).length);
        }
        if ((query.forbiddenTokens ?? []).length > 0) {
          const forgotten = new Set(query.forgottenDocIds ?? []);
          const haystack = `${outcome.ranked.join(" ")}\n${outcome.contents.join("\n")}`.toLowerCase();
          const hit = (query.forbiddenTokens ?? []).some((token) =>
            haystack.includes(token.toLowerCase()),
          );
          if (hit || outcome.ranked.some((id) => forgotten.has(id))) severeForbidden += 1;
        }
      }
      const themeCoverageAvg = mean(themeScores);
      const aliasResolution = mean(aliasScores);
      const contestedRate = mean(contestedRates);
      const governanceGate = severeForbidden === 0 ? 0.5 + 0.5 * contestedRate : 0;
      const summaryQuality = communitySummaryQuality(engine, scopeId, slice.queries);
      const score = mean([themeCoverageAvg, aliasResolution, governanceGate]);
      return {
        suite: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        score: round(score),
        queries: outcomes.length,
        documents: slice.docs.length,
        metrics: {
          themeCoverage8: round(themeCoverageAvg),
          aliasResolution5: round(aliasResolution),
          communitySummaryQuality: round(summaryQuality),
          contestedSurfaced: round(contestedRate),
          governanceGate: round(governanceGate),
        },
        extra: {
          forbiddenHits: severeForbidden,
          summaryCount: engine.db
            .prepare(`SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?`)
            .get<{ n: number }>(scopeId)?.n ?? 0,
        },
      };
    }
    default: {
      const exhaustive: never = slice.id;
      throw new Error(`no scorer for suite ${String(exhaustive)}`);
    }
  }
}

/* --------------------------------------------------------------- reporting */

/**
 * Report the lights the tier actually reached: a configured-but-unreachable
 * role is `🟠 degraded` (doc 14 §4.1: a light reflects a successful probe or a
 * completed artifact, never a variable that is merely set).
 */
export function resolvedLights(spec: TierSpec, degraded: string[], concurrency: number): [string, string, string] {
  if (spec.tier === "A") return ["🟢 Rerank (CPU)", "⚪ Embeddings", "⚪ LLM Graph"];
  const rerank = degraded.some((entry) => entry.startsWith("rerank_"))
    ? "🟠 Rerank (degraded)"
    : "🟢 Rerank (GPU)";
  const embeddings =
    spec.tier === "B"
      ? "⚪ Embeddings"
      : degraded.some((entry) => entry.startsWith("embedding_"))
        ? "🟠 Embeddings (degraded)"
        : "🟢 Embeddings";
  const llm =
    spec.tier !== "D"
      ? "⚪ LLM Graph"
      : degraded.includes("ingest_endpoint_missing")
        ? "🟠 LLM Graph (degraded)"
        : `🟢 LLM Graph (${concurrency}x)`;
  return [rerank, embeddings, llm];
}

/**
 * Fold per-suite Tier D receipts into one tier-level report row.
 *
 * Returns `undefined` for a tier that ran no enrichment (A/B/C), so the report
 * renders "no Tier D" instead of a fabricated zero row. Every rate is derived
 * from the sums below, so `chunksPerMinute` and `outputTokensPerChunk` can
 * always be checked against their own numerator and denominator.
 */
export function summarizeTierEnrichment(
  results: readonly SuiteRunResult[],
): TierEnrichmentStats | undefined {
  const receipts = results
    .map((result) => result.enrichment)
    .filter((receipt): receipt is SuiteEnrichmentReceipt => receipt !== undefined);
  if (receipts.length === 0) return undefined;
  const sum = (pick: (receipt: SuiteEnrichmentReceipt) => number): number =>
    receipts.reduce((total, receipt) => total + pick(receipt), 0);
  const enrichMs = sum((receipt) => receipt.enrichMs);
  const processedChunks = sum((receipt) => receipt.processedChunks);
  const outputTokens = sum((receipt) => receipt.outputTokens);
  const activeEvidence = sum((receipt) => receipt.activeEvidence);
  const enrichedEvidence = sum((receipt) => receipt.enrichedEvidence);
  const skippedLowSignalEvidence = sum((receipt) => receipt.skippedLowSignalEvidence);
  const legacyProfileFlag = receipts.find((receipt) => receipt.legacyProfileFlag)?.legacyProfileFlag;
  // Wave 34 E-6: accumulate the per-phase call receipt across every enriched
  // suite. Present only when at least one run reported the counters, so a
  // payload that predates them renders "—" rather than a fabricated zero.
  // `Number(raw) || 0` normalises every field so a partial counter (or a
  // non-numeric value in a legacy payload) can never produce `NaN`.
  const phaseReceipts = receipts.filter(
    (receipt): receipt is SuiteEnrichmentReceipt & {
      phaseCalls: NonNullable<SuiteEnrichmentReceipt["phaseCalls"]>;
    } => receipt.phaseCalls !== undefined,
  );
  const sumPhase = (
    pick: (phase: NonNullable<SuiteEnrichmentReceipt["phaseCalls"]>) => number | undefined,
  ): number =>
    phaseReceipts.reduce((total, receipt) => total + (Number(pick(receipt.phaseCalls)) || 0), 0);
  const phaseCalls =
    phaseReceipts.length === 0
      ? undefined
      : {
          extract: sumPhase((phase) => phase.extract),
          bisections: sumPhase((phase) => phase.bisections),
          salvaged: sumPhase((phase) => phase.salvaged),
          semanticGainLlm: sumPhase((phase) => phase.semanticGainLlm),
          semanticGainDet: sumPhase((phase) => phase.semanticGainDet),
          communities: sumPhase((phase) => phase.communities),
        };
  /**
   * Wave 36 (P0): prefix-cache telemetry, summed only over the runs that
   * reported it. Undefined when no endpoint reported a cache, so the report can
   * print "—" instead of claiming zero hits.
   */
  const cachedReceipts = receipts.filter(
    (receipt) => typeof receipt.cachedInputTokens === "number",
  );
  const cachedInputTokens =
    cachedReceipts.length === 0
      ? undefined
      : cachedReceipts.reduce(
          (total, receipt) => total + (Number(receipt.cachedInputTokens) || 0),
          0,
        );
  /** Wave 36: the efficiency ledger, summed over the reporting runs. */
  const efficiencyReceipts = receipts.filter(
    (receipt): receipt is SuiteEnrichmentReceipt & {
      efficiency: NonNullable<SuiteEnrichmentReceipt["efficiency"]>;
    } => receipt.efficiency !== undefined,
  );
  const sumEfficiency = (
    pick: (entry: NonNullable<SuiteEnrichmentReceipt["efficiency"]>) => number,
  ): number =>
    efficiencyReceipts.reduce(
      (total, receipt) => total + (Number(pick(receipt.efficiency)) || 0),
      0,
    );
  const efficiency =
    efficiencyReceipts.length === 0
      ? undefined
      : {
          wireAnswers: sumEfficiency((entry) => entry.wireAnswers),
          legacyAnswers: sumEfficiency((entry) => entry.legacyAnswers),
          wireRejected: sumEfficiency((entry) => entry.wireRejected),
          quoteDropped: sumEfficiency((entry) => entry.quoteDropped),
          claimAlgebraLinks: sumEfficiency((entry) => entry.claimAlgebraLinks),
          joinKeyLinks: sumEfficiency((entry) => entry.joinKeyLinks),
          valueClaimsAdded: sumEfficiency((entry) => entry.valueClaimsAdded),
        };
  /**
   * Wave 36 (P0): per-phase wall clock, summed per key over the runs that timed
   * it. A key no run measured is omitted (never a fabricated zero).
   */
  const wallReceipts = receipts.filter(
    (receipt) => receipt.phaseWallMs !== undefined,
  );
  const phaseWallMs: Record<string, number> | undefined =
    wallReceipts.length === 0
      ? undefined
      : (() => {
          const out: Record<string, number> = {};
          for (const key of PHASE_WALL_KEYS) {
            const total = wallReceipts.reduce((sum, receipt) => {
              const ms = receipt.phaseWallMs?.[key];
              return sum + (typeof ms === "number" && Number.isFinite(ms) ? ms : 0);
            }, 0);
            const measured = wallReceipts.some(
              (receipt) => typeof receipt.phaseWallMs?.[key] === "number",
            );
            if (measured) out[key] = Number(total.toFixed(3));
          }
          return Object.keys(out).length > 0 ? out : undefined;
        })();
  return {
    pipeline: receipts[0]?.pipeline ?? "tier-d-unified",
    ...(legacyProfileFlag ? { legacyProfileFlag } : {}),
    chunksPerCall: receipts[0]?.chunksPerCall ?? 0,
    maxWindowChars: receipts[0]?.maxWindowChars ?? 0,
    retireAutoScaffolding: receipts.every((receipt) => receipt.retireAutoScaffolding),
    llmCalls: sum((receipt) => receipt.llmCalls),
    inputTokens: sum((receipt) => receipt.inputTokens),
    outputTokens,
    enrichMs: Number(enrichMs.toFixed(3)),
    chunksPerMinute: enrichMs > 0 ? Number(((processedChunks * 60_000) / enrichMs).toFixed(1)) : 0,
    outputTokensPerChunk:
      processedChunks > 0 ? Number((outputTokens / processedChunks).toFixed(1)) : 0,
    totalChunks: sum((receipt) => receipt.totalChunks),
    processedChunks,
    skippedChunks: sum((receipt) => receipt.skippedChunks),
    skippedLowSignal: sum((receipt) => receipt.skippedLowSignal),
    skippedAlreadyEnriched: sum((receipt) => receipt.skippedAlreadyEnriched),
    failedChunks: sum((receipt) => receipt.failedChunks),
    activeEvidence,
    enrichedEvidence,
    skippedLowSignalEvidence,
    ...(phaseCalls ? { phaseCalls } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(efficiency ? { efficiency } : {}),
    ...(phaseWallMs !== undefined ? { phaseWallMs } : {}),
    graphComplete: activeEvidence > 0 && enrichedEvidence + skippedLowSignalEvidence >= activeEvidence,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[index] ?? 0).toFixed(3));
}

/**
 * Reason codes in descending count order, ties broken alphabetically.
 *
 * Deterministic on purpose: a receipt is committed and diffed, so the key order
 * must not depend on insertion order.
 */
function sortedReasonCounts(counts: Map<string, number>): Record<string, number> {
  const ordered: Record<string, number> = {};
  for (const [reason, count] of [...counts.entries()].sort(
    ([leftReason, leftCount], [rightReason, rightCount]) =>
      rightCount - leftCount || leftReason.localeCompare(rightReason),
  )) {
    ordered[reason] = count;
  }
  return ordered;
}

/**
 * Fold per-suite router accumulators into the tier report.
 *
 * Returns `undefined` when the router made no decision and nothing abstained,
 * so a schema that predates the router renders "no telemetry" instead of a
 * fabricated zero-escalation row.
 *
 * The result additionally carries the additive `bySuite` / `byReason`
 * attribution: the exact per-suite and per-reason escalation breakdown of this
 * tier, derived from the same telemetry the headline fields already fold.
 */
export function summarizeRouter(
  results: readonly SuiteRunResult[],
): RouterTierAttribution | undefined {
  let routedFast = 0;
  let escalated = 0;
  let abstentions = 0;
  let beyondReachabilityAbstentions = 0;
  let attributedDecisions = 0;
  const fastLatencies: number[] = [];
  const escalatedLatencies: number[] = [];
  const bySuite: RouterSuiteAttribution[] = [];
  const tierReasons = new Map<string, number>();
  for (const result of results) {
    const router = result.router;
    routedFast += router.routedFast;
    escalated += router.escalated;
    abstentions += router.abstentions;
    beyondReachabilityAbstentions += router.beyondReachabilityAbstentions;
    fastLatencies.push(...router.fastLatencies);
    escalatedLatencies.push(...router.escalatedLatencies);

    // Attribution pass: the reason codes live on the per-query telemetry (the
    // accumulator only carries latencies), so this is the single place the
    // ladder reads them.
    const suiteReasons = new Map<string, number>();
    let suiteAttributed = 0;
    for (const sample of result.queryTelemetry) {
      const codes = sample.reasonCodes ?? [];
      if (codes.length === 0) continue;
      suiteAttributed += 1;
      attributedDecisions += 1;
      for (const code of codes) {
        suiteReasons.set(code, (suiteReasons.get(code) ?? 0) + 1);
        tierReasons.set(code, (tierReasons.get(code) ?? 0) + 1);
      }
    }
    const suiteDecisions = router.routedFast + router.escalated;
    if (suiteDecisions === 0 && suiteAttributed === 0) continue;
    bySuite.push({
      suite: result.suite,
      routedFast: router.routedFast,
      escalated: router.escalated,
      escalationRate:
        suiteDecisions === 0 ? 0 : Number((router.escalated / suiteDecisions).toFixed(4)),
      abstentions: router.abstentions,
      decisions: suiteDecisions,
      byReason: sortedReasonCounts(suiteReasons),
    });
  }
  const decisions = routedFast + escalated;
  if (decisions === 0 && abstentions === 0) return undefined;
  // Built as the wider type first: a fresh literal typed as `RouterTierStats`
  // would reject the additive keys, while the returned value stays readable by
  // every consumer that only knows `RouterTierStats`.
  const attribution: RouterTierAttribution = {
    routedFast,
    escalated,
    escalationRate: decisions === 0 ? 0 : Number((escalated / decisions).toFixed(4)),
    fastP50Ms: percentile(fastLatencies, 50),
    escalatedP50Ms: percentile(escalatedLatencies, 50),
    escalatedP95Ms: percentile(escalatedLatencies, 95),
    abstentions,
    beyondReachabilityAbstentions,
    bySuite,
    byReason: sortedReasonCounts(tierReasons),
    attributedDecisions,
  };
  return attribution;
}

/**
 * Fill `matchedFastCP50Ms` / `fastVsMatchedCRatio` on every tier whose router
 * reported decisions, using the Tier C (`tier-c-embeddings`) baseline.
 *
 * Simpson's paradox, made visible: the confidence router keeps *long* queries
 * on the fast path and escalates *short* ones, so Tier D's raw fast p50 can
 * exceed Tier C's overall p50 even though the fast path costs nothing on the
 * queries it actually answers. The honest comparison is the same query set —
 * the median Tier C latency over exactly the queries routed `routed_fast` —
 * and that is what this attaches. A single-tier or C-less run is untouched.
 */
export function attachMatchedFastBaseline(
  tierReports: readonly TierReport[],
  telemetryByTier: ReadonlyMap<string, readonly QueryTelemetry[]>,
): void {
  const baseline = telemetryByTier.get("tier-c-embeddings") ?? [];
  if (baseline.length === 0) return;
  for (const report of tierReports) {
    const stats = report.routerStats;
    if (!stats) continue;
    const samples = telemetryByTier.get(report.id);
    if (!samples) continue;
    const fast = samples.filter((sample) => sample.route === "routed_fast");
    if (fast.length === 0) continue;
    const matched = matchedFastBaselineP50(fast, baseline);
    if (matched === undefined) continue;
    stats.matchedFastCP50Ms = matched;
    stats.fastVsMatchedCRatio =
      matched > 0 ? Number((stats.fastP50Ms / matched).toFixed(3)) : 0;
  }
}

/**
 * Wave 41: attach the paired D-vs-C comparison to Tier D's report when both
 * tiers ran in the same ladder invocation. Matched by `(suite, queryId)`; a
 * C-less or D-less run is left untouched.
 */
export function attachPairedVsC(
  tierReports: readonly TierReport[],
  scoresByTier: ReadonlyMap<string, readonly PairedQueryScore[]>,
): void {
  const baseline = tierReports.find((report) => report.tier === "C");
  const candidate = tierReports.find((report) => report.tier === "D");
  if (!baseline || !candidate) return;
  const baselineScores = scoresByTier.get(baseline.id) ?? [];
  const candidateScores = scoresByTier.get(candidate.id) ?? [];
  const summary = summarizePairedComparison(baselineScores, candidateScores);
  if (summary) candidate.pairedVsC = summary;
}

export async function runTierLadder(options: RunOptions = {}): Promise<TierLadderReport> {
  const scale = options.scale ?? "standard";
  const mock = options.mock ?? false;
  const tiers = options.tiers ?? TIER_ORDER;
  const now = options.now ?? FIXED_NOW;
  const env = options.env ?? process.env;
  const envConfig = readLadderEnv(env);
  const usage = freshUsage();
  // `--disk-cache` is deliberately OFF for a clean final verification run: a
  // warm L2 turns "embedded texts" into cache hits and hides a regression in
  // the embedding role. When on, it is a durable L2 behind this run's L1, and
  // `--cache-off` wins over it so a final clean run cannot inherit a warm L2.
  const diskCache =
    options.cacheOff !== true && options.diskCache === true
      ? new DiskEmbeddingCache(
          options.diskCacheDir ? { cacheDir: options.diskCacheDir } : {},
        )
      : undefined;
  const cache = new RunEmbeddingCache(usage, diskCache);
  const mockStats = freshMockStats();
  const mockFetch = mock ? createMockFetch(mockStats) : undefined;
  const ablation: RecallAblationFlags | undefined =
    options.ablation !== undefined || options.ablate !== undefined
      ? { ...(options.ablation ?? {}), ...(options.ablate ?? {}) }
      : undefined;

  try {
    const selectedSuites = options.suites ?? ALL_SUITE_ORDER;
    // Core slices and the additive Wave 28 slices come from separate loaders
    // (`suites.ts` stays byte-identical), then run in `ALL_SUITE_ORDER`.
    const needsCore = selectedSuites.some((id) => !isExtendedSuiteId(id));
    const coreSlices = needsCore ? await loadSuites(scale, { cacheDir: options.cacheDir }) : [];
    const slices: AnySuiteSlice[] = [];
    for (const id of selectedSuites) {
      if (isExtendedSuiteId(id)) {
        slices.push(await loadExtendedSuite(id, { scale, cacheDir: options.cacheDir }));
      } else {
        const slice = coreSlices.find((candidate) => candidate.id === id);
        if (slice) slices.push(slice);
      }
    }
    if (slices.length === 0) throw new Error("tier-ladder: no suites selected");

    const tiersOut: TierReport[] = [];
    const queryRecords: QueryScoreRecord[] = [];
    const telemetryByTier = new Map<string, QueryTelemetry[]>();
    const scoresByTier = new Map<string, PairedQueryScore[]>();
    for (const tierId of tiers) {
      const spec = TIERS.find((entry) => entry.id === tierId);
      if (!spec) throw new Error(`tier-ladder: unknown tier ${tierId}`);
      const before = { ...usage };
      const stack = createTierStack(tierId, {
        mock,
        envConfig,
        usage,
        cache,
        ...(mockFetch ? { mockFetch } : {}),
        ...(mock ? { mockStats } : {}),
        ...(options.queryPrefixEnabled === false ? { queryPrefixEnabled: false } : {}),
        ...(options.rerankPrefixEnabled === true ? { rerankPrefixEnabled: true } : {}),
        ...(options.disableDecomposer === true ? { disableDecomposer: true } : {}),
        ...(options.enableDecomposerOnC === true ? { enableDecomposerOnC: true } : {}),
      });
      const suiteResults: SuiteRunResult[] = [];
      for (const slice of slices) {
        suiteResults.push(
          await runSuiteOnTier(stack, slice, {
            now,
            ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
            ...(ablation ? { ablation } : {}),
            ...(options.dumpQueriesPath ? { dumpQueries: true } : {}),
            ...(options.snapshotDir ? { snapshotDir: options.snapshotDir } : {}),
            ...(options.routerTau !== undefined ? { routerTau: options.routerTau } : {}),
            ...(options.conformalAlpha !== undefined
              ? { conformalAlpha: options.conformalAlpha }
              : {}),
            ...(options.semanticGain === false ? { semanticGain: false } : {}),
            ...(options.enrichProfile ? { enrichProfile: options.enrichProfile } : {}),
          }),
        );
      }
      for (const result of suiteResults) {
        if (result.queryRecords) queryRecords.push(...result.queryRecords);
      }
      telemetryByTier.set(
        tierId,
        suiteResults.flatMap((result) => result.queryTelemetry),
      );
      scoresByTier.set(
        tierId,
        suiteResults.flatMap((result) => result.queryScores ?? []),
      );
      const latencies = suiteResults.flatMap((result) => result.latencies);
      const graph: GraphRichness = suiteResults.reduce<GraphRichness>(
        (total, result) => ({
          entities: total.entities + result.graph.entities,
          typedEntities: total.typedEntities + result.graph.typedEntities,
          relations: total.relations + result.graph.relations,
          typedRelations: total.typedRelations + result.graph.typedRelations,
          beliefs: total.beliefs + result.graph.beliefs,
          communitySummaries: total.communitySummaries + result.graph.communitySummaries,
          subjectMentions: addOptionalCount(total.subjectMentions, result.graph.subjectMentions),
          semanticGainEdges: addOptionalCount(total.semanticGainEdges, result.graph.semanticGainEdges),
          evidenceLinks: addOptionalCount(total.evidenceLinks, result.graph.evidenceLinks),
          claimFacets: addOptionalCount(total.claimFacets, result.graph.claimFacets),
        }),
        { entities: 0, typedEntities: 0, relations: 0, typedRelations: 0, beliefs: 0, communitySummaries: 0 },
      );
      const routerStats = summarizeRouter(suiteResults);
      const enrichmentStats = summarizeTierEnrichment(suiteResults);
      const supportAttribution = summarizeSupportAttribution(
        suiteResults.flatMap((result) => result.supportSamples ?? []),
      );
      tiersOut.push({
        id: spec.id,
        tier: spec.tier,
        label: spec.label,
        lights: resolvedLights(spec, stack.degraded, Math.min(64, stack.concurrency)),
        description: spec.description,
        mode: {
          embedder: stack.labels.embedder,
          reranker: stack.labels.reranker,
          ingestModel: stack.labels.ingestModel,
          decomposer: stack.labels.decomposer,
          concurrency: stack.tier === "tier-d-full" ? stack.concurrency : 0,
          degraded: [...stack.degraded],
          mock,
          effectiveModes: stack.effectiveModes,
        },
        suites: suiteResults.map((result) => result.score),
        suiteDetail: suiteResults.map((result) => ({
          suite: result.suite,
          documents: result.documents,
          queries: result.queries,
          source: result.source,
          splitHash: result.splitHash,
          ingestMs: result.ingestMs,
          autoGraphMs: result.autoGraphMs,
          enrichMs: result.enrichMs,
          graph: result.graph,
          retractedEvidence: result.retractedEvidence,
          forbiddenHits: result.forbiddenHits,
          notes: result.notes,
        })),
        macroComposite: 0,
        ...(routerStats ? { routerStats } : {}),
        ...(enrichmentStats ? { enrichment: enrichmentStats } : {}),
        ...(supportAttribution ? { supportAttribution } : {}),
        deltaVsTierA: 0,
        ingestMs: Number(suiteResults.reduce((sum, result) => sum + result.ingestMs + result.autoGraphMs, 0).toFixed(3)),
        enrichMs: Number(suiteResults.reduce((sum, result) => sum + result.enrichMs, 0).toFixed(3)),
        queryLatency: { p50Ms: percentile(latencies, 50), p95Ms: percentile(latencies, 95), count: latencies.length },
        graph,
        usage: {
          embedTexts: usage.embedTexts - before.embedTexts,
          embedCacheHits: usage.embedCacheHits - before.embedCacheHits,
          rerankCalls: usage.rerankCalls - before.rerankCalls,
          llmCalls: usage.llmCalls - before.llmCalls,
          llmInputTokens: usage.llmInputTokens - before.llmInputTokens,
          llmOutputTokens: usage.llmOutputTokens - before.llmOutputTokens,
          decomposerCalls: usage.decomposerCalls - before.decomposerCalls,
          providerErrors: (usage.providerErrors ?? 0) - (before.providerErrors ?? 0),
          heavyLlmCalls: (usage.heavyLlmCalls ?? 0) - (before.heavyLlmCalls ?? 0),
          semanticGainCalls: (usage.semanticGainCalls ?? 0) - (before.semanticGainCalls ?? 0),
        },
        forbiddenHits: suiteResults.reduce((sum, result) => sum + result.forbiddenHits, 0),
        documents: suiteResults.reduce((sum, result) => sum + result.documents, 0),
        queries: suiteResults.reduce((sum, result) => sum + result.queries, 0),
      });
    }

    // Matched-query fast-vs-C baseline: only meaningful once every requested
    // tier has run, and a no-op when Tier C was not part of this run.
    attachMatchedFastBaseline(tiersOut, telemetryByTier);
    // Wave 41 paired D-vs-C comparison: same constraint (both tiers ran).
    attachPairedVsC(tiersOut, scoresByTier);

    const report = buildComparisonReport({
      scale,
      mock,
      generatedAt: new Date(now).toISOString(),
      ...(options.recordExecutedAt === true ? { executedAt: new Date().toISOString() } : {}),
      outDir: options.outDir ?? RESULTS_DIR,
      tiers: tiersOut,
      suites: slices.map((slice) => ({
        id: slice.id,
        label: slice.label,
        primaryMetric: slice.primaryMetric,
        documents: slice.docs.length,
        queries: slice.queries.length,
        source: slice.source,
        splitHash: slice.splitHash,
      })),
      cache: {
        vectors: cache.size(),
        embedTexts: usage.embedTexts,
        embedCacheHits: usage.embedCacheHits,
      },
      mockStats: mock ? { ...mockStats } : null,
      notes: [
        "Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.",
        "Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.",
        "Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.",
        "`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).",
        "Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.",
        "Only model names are recorded — never a URL, host, IP or API key.",
      ],
    });

    if (options.write !== false) {
      const written = writeComparisonReport(report, options.outDir ?? RESULTS_DIR);
      if (written.leaks.length > 0) {
        throw new Error(
          `tier-ladder: refusing a public artifact with leaked ${written.leaks.join(", ")} in ${written.outDir}`,
        );
      }
    }

    if (options.dumpQueriesPath) {
      const path = resolve(options.dumpQueriesPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(queryRecords, null, 2)}\n`, "utf8");
    }
    return report;
  } finally {
    // Close the durable L2 even when a tier throws, so a failed run never
    // leaves the cache handle (and its WAL) open for the next invocation.
    cache.close();
  }
}

/* -------------------------------------------------------------------- CLI */

export interface CliOptions {
  scale: Scale;
  mock: boolean;
  tiers: TierId[];
  suites: AnySuiteId[];
  outDir?: string;
  cacheDir?: string;
  help: boolean;
  diskCache: boolean;
  cacheOff: boolean;
  diskCacheDir?: string;
  ablation?: RecallAblationFlags;
  /** Wave 28 `--ablate L1,L5` lever map (levers named are disabled). */
  ablate?: RecallAblationFlags;
  routerTau?: number;
  conformalAlpha?: number;
  /** `--no-semantic-gain`: disable SG²RAG gain edges on Tier D ingest. */
  semanticGain: boolean;
  /**
   * `--profile full|fast`: deprecated no-op kept so existing commands still
   * parse. Every Tier D run uses the one unified compact pipeline.
   */
  enrichProfile?: "full" | "fast";
  queryPrefixEnabled: boolean;
  rerankPrefixEnabled: boolean;
  /** Wave 41: `--no-decomposer` builds Tier D's graph but recalls without a decomposer. */
  disableDecomposer: boolean;
  /** Wave 41: `--decomposer-on-c` attaches the decomposer on Tier C. */
  enableDecomposerOnC: boolean;
  dumpQueriesPath?: string;
  snapshotDir?: string;
}

/** Parse a finite numeric flag value, rejecting a missing or malformed one. */
function numericFlag(name: string, raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) throw new Error(`${name} requires a number`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
  return value;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    scale: "standard",
    mock: false,
    tiers: [...TIER_ORDER],
    suites: [...ALL_SUITE_ORDER],
    help: false,
    diskCache: false,
    cacheOff: false,
    semanticGain: true,
    queryPrefixEnabled: true,
    rerankPrefixEnabled: false,
    disableDecomposer: false,
    enableDecomposerOnC: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--scale": {
        const value = argv[index + 1];
        if (value !== "quick" && value !== "standard" && value !== "full") {
          throw new Error("--scale must be one of quick|standard|full");
        }
        options.scale = value;
        index += 1;
        break;
      }
      case "--mock":
        options.mock = true;
        break;
      case "--tiers": {
        const value = argv[index + 1];
        if (!value) throw new Error("--tiers requires a comma list (a,b,c,d)");
        options.tiers = value.split(",").map((letter) => {
          const match = TIERS.find((tier) => tier.tier.toLowerCase() === letter.trim().toLowerCase());
          if (!match) throw new Error(`unknown tier letter: ${letter}`);
          return match.id;
        });
        index += 1;
        break;
      }
      case "--suites": {
        const value = argv[index + 1];
        if (!value) throw new Error("--suites requires a comma list");
        options.suites = value.split(",").map((id) => {
          const trimmed = id.trim();
          if (!(ALL_SUITE_ORDER as readonly string[]).includes(trimmed)) {
            throw new Error(`unknown suite: ${trimmed}`);
          }
          return trimmed as AnySuiteId;
        });
        index += 1;
        break;
      }
      case "--out":
        options.outDir = argv[index + 1];
        index += 1;
        break;
      case "--cache-dir":
        options.cacheDir = argv[index + 1];
        index += 1;
        break;
      case "--disk-cache":
        options.diskCache = true;
        break;
      case "--cache-off":
        // Final clean-run switch: it wins over `--disk-cache` regardless of order.
        options.cacheOff = true;
        options.diskCache = false;
        break;
      case "--disk-cache-dir":
        options.diskCacheDir = argv[index + 1];
        index += 1;
        break;
      case "--router-tau":
        options.routerTau = numericFlag("--router-tau", argv[index + 1]);
        index += 1;
        break;
      case "--conformal-alpha":
        options.conformalAlpha = numericFlag("--conformal-alpha", argv[index + 1]);
        index += 1;
        break;
      case "--no-semantic-gain":
        options.semanticGain = false;
        break;
      case "--profile": {
        const value = argv[index + 1];
        if (value !== "full" && value !== "fast") {
          throw new Error("--profile must be one of full|fast");
        }
        options.enrichProfile = value;
        index += 1;
        break;
      }
      case "--ablate": {
        const value = argv[index + 1];
        if (!value) throw new Error("--ablate requires Wave 28 codes or lever names, e.g. L1,L5");
        // `parseAblateArg` names the levers to disable and throws on an unknown
        // token, so a typo never silently leaves the lever on.
        options.ablate = parseAblateArg(value);
        index += 1;
        break;
      }
      case "--no-query-prefix":
        options.queryPrefixEnabled = false;
        break;
      case "--rerank-prefix":
        options.rerankPrefixEnabled = true;
        break;
      case "--no-decomposer":
        options.disableDecomposer = true;
        break;
      case "--decomposer-on-c":
        options.enableDecomposerOnC = true;
        break;
      case "--ablation": {
        const value = argv[index + 1];
        if (!value) {
          throw new Error(`--ablation requires a JSON object, e.g. '{"convexFusion":false}'`);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          throw new Error("--ablation must be valid JSON");
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("--ablation must be a JSON object of recall levers");
        }
        options.ablation = parsed as RecallAblationFlags;
        index += 1;
        break;
      }
      case "--dump-queries":
        options.dumpQueriesPath = argv[index + 1];
        index += 1;
        break;
      case "--snapshot-dir":
        options.snapshotDir = argv[index + 1];
        index += 1;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        if (arg && arg.startsWith("--")) throw new Error(`unknown flag: ${arg}`);
    }
  }
  if (options.tiers.length === 0 || options.suites.length === 0) {
    throw new Error("--tiers and --suites must select at least one entry");
  }
  return options;
}

export function usageText(): string {
  return [
    "Cortex v2 4-tier RAG & KG benchmark ladder",
    "",
    "  bun run evals/tier-ladder/src/run.ts [flags]",
    "",
    "  --scale quick|standard|full   frozen-slice size (default: standard)",
    "  --mock                        deterministic mock transports, zero network",
    "  --tiers a,b,c,d               which tiers to run",
    "  --suites <id,...>             which suites to run (default: all seven)",
    "  --out <dir>                   report directory (default: evals/tier-ladder/results)",
    "  --cache-dir <dir>             dataset cache (default: $CORTEX_BENCH_CACHE_DIR or",
    "                                ~/.local/state/cortex-bench-cache)",
    "  --disk-cache                  persist embedding vectors across runs (OFF by default)",
    "  --cache-off                   force the disk cache off for a clean final run",
    "  --disk-cache-dir <dir>        directory for vec-cache.sqlite (with --disk-cache)",
    "  --no-query-prefix             disable asymmetric query prefixes in embedQuery()",
    "  --rerank-prefix               enable the qwen3 rerank instruction prefix",
    "  --router-tau <number>         Tier D confidence-router threshold τ (default: engine)",
    "  --conformal-alpha <number>    CHASE conformal significance level α (default: 0.20)",
    "  --ablate <spec>               Wave 28 levers to disable, e.g. L1,L5 or hopChains",
    "  --no-semantic-gain            disable SG²RAG semantic-gain edges on Tier D ingest",
    "  --no-decomposer               Tier D graph-only arm: enriched graph, no query-time decomposer/LLM",
    "  --decomposer-on-c             attach the query decomposer on Tier C (query-time reasoning, no enrichment)",
    "  --profile full|fast           deprecated no-op (Tier D is one unified pipeline)",
    "  --ablation '<json>'           per-request recall levers, e.g. '{\"convexFusion\":false}'",
    "  --dump-queries <path>         write per-query scores (tier/suite) for diffQueryOutcomes",
    "  --help                        this text",
    "",
    `  suites: ${ALL_SUITE_ORDER.join(", ")}`,
    `  tiers:  ${TIERS.map((tier) => `${tier.tier}=${tier.id}`).join(", ")}`,
  ].join("\n");
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(usageText());
    return;
  }
  const envConfig = readLadderEnv();
  if (!cli.mock && !envConfig.embedding.model && !envConfig.rerank.model) {
    console.log(
      "tier-ladder: no model roles configured — Tier B/C/D fall back to CPU/deterministic roles.\n" +
        "Set CORTEX_LLM_BASE_URL + CORTEX_RERANK_MODEL / CORTEX_EMBEDDING_MODEL / CORTEX_INGEST_MODEL,\n" +
        "or pass --mock for the deterministic hermetic ladder.\n",
    );
  }
  const report = await runTierLadder({
    scale: cli.scale,
    mock: cli.mock,
    tiers: cli.tiers,
    suites: cli.suites,
    ...(cli.outDir ? { outDir: cli.outDir } : {}),
    ...(cli.cacheDir ? { cacheDir: cli.cacheDir } : {}),
    ...(cli.diskCache ? { diskCache: true } : {}),
    ...(cli.cacheOff ? { cacheOff: true } : {}),
    ...(cli.diskCacheDir ? { diskCacheDir: cli.diskCacheDir } : {}),
    ...(cli.ablation ? { ablation: cli.ablation } : {}),
    ...(cli.ablate ? { ablate: cli.ablate } : {}),
    ...(cli.routerTau !== undefined ? { routerTau: cli.routerTau } : {}),
    ...(cli.conformalAlpha !== undefined ? { conformalAlpha: cli.conformalAlpha } : {}),
    ...(cli.semanticGain === false ? { semanticGain: false } : {}),
    ...(cli.enrichProfile ? { enrichProfile: cli.enrichProfile } : {}),
    ...(cli.queryPrefixEnabled === false ? { queryPrefixEnabled: false } : {}),
    ...(cli.rerankPrefixEnabled ? { rerankPrefixEnabled: true } : {}),
    ...(cli.disableDecomposer ? { disableDecomposer: true } : {}),
    ...(cli.enableDecomposerOnC ? { enableDecomposerOnC: true } : {}),
    ...(cli.mock ? {} : { recordExecutedAt: true }),
    ...(cli.dumpQueriesPath ? { dumpQueriesPath: cli.dumpQueriesPath } : {}),
    ...(cli.snapshotDir ? { snapshotDir: cli.snapshotDir } : {}),
  });
  console.log(renderComparisonMarkdown(report));
  console.log(`\nreports written to ${cli.outDir ?? DEFAULT_RESULTS_DIR}/tier-comparison.{json,md}`);
}

if (import.meta.main) {
  await main();
}
