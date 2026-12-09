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
 * Every tier runs the identical frozen slices from `suites.ts`, so a delta is a
 * model-role delta, never a data delta. `--mock` swaps every network role for a
 * deterministic mock transport (real `HttpReranker` / `HttpOpenAIEmbedder` /
 * `HttpQueryDecomposer` / `OpenAICompatibleCompilerClient` code paths, zero
 * sockets), which keeps the hermetic test under the 5 s budget.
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

import { DiskEmbeddingCache, type EmbeddingKind, type QueryScoreRecord } from "./ablation.ts";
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
  buildComparisonReport,
  renderComparisonMarkdown,
  writeComparisonReport,
  type GraphRichness,
  type SuiteScore,
  type TierReport,
  type TierLadderReport,
  type UsageCounters,
} from "./report.ts";

export type { TierLadderReport, TierReport, SuiteScore, GraphRichness, UsageCounters } from "./report.ts";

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
  return {
    embedding: role("EMBEDDING", env.CORTEX_EMBEDDING_MODEL),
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

  constructor(inner: Embedder, cache: RunEmbeddingCache, queryCacheTag = "default") {
    this.inner = inner;
    this.cache = cache;
    this.queryCacheKeyPrefix = queryCacheTag === "default" ? "" : `${queryCacheTag}\u0000`;
  }

  get id(): string {
    return this.inner.id;
  }

  get dim(): number {
    return this.inner.dim;
  }

  get minCosine(): number | undefined {
    return this.inner.minCosine;
  }

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    if (!vector) return new Float32Array(this.inner.dim);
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
      return hit;
    }
    const vector = this.inner.embedQuery
      ? await this.inner.embedQuery(query)
      : await this.inner.embed(query);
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
  readonly dim = MOCK_EMBED_DIM;
  readonly minCosine = 0.5;
  private readonly stats: MockStats;

  constructor(stats: MockStats) {
    this.stats = stats;
  }

  async embed(text: string): Promise<Float32Array> {
    this.stats.embeddings += 1;
    return Float32Array.from(mockEmbedding(text));
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.stats.embeddings += texts.length;
    return texts.map((text) => Float32Array.from(mockEmbedding(text)));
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
    const completion = await this.inner.completeJson(systemPrompt, userPrompt, maxTokens);
    this.counters.llmInputTokens += completion.usage.inputTokens;
    this.counters.llmOutputTokens += completion.usage.outputTokens;
    return completion;
  }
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
}

const CHUNK_PATTERN = /<<<CORTEX_CHUNK_(\d+)>>>\n([\s\S]*?)\n<<<END_CHUNK_\1>>>/g;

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

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function createMockFetch(stats: MockStats): FetchLike {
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
      const queryVector = mockEmbedding(query);
      const scored = documents.map((document, index) => ({
        index,
        relevance_score: Number(
          (
            0.7 * cosine(queryVector, mockEmbedding(document)) +
            0.3 * lexicalOverlap(query, document)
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

export function createTierStack(tier: TierId, options: StackOptions): TierStack {
  const env = options.envConfig;
  const degraded: string[] = [];
  const mockFetch = options.mockFetch;
  const spec = TIERS.find((entry) => entry.id === tier);
  if (!spec) throw new Error(`unknown tier ${tier}`);

  const deterministic = new DeterministicMultilingualEmbedder(256);
  let rawEmbedder: Embedder = deterministic;
  let embedderLabel = "cortex-ngram-hash-v2@256";

  if (tier === "tier-c-embeddings" || tier === "tier-d-full") {
    const baseUrl = options.mock ? "mock://embeddings" : env.embedding.baseUrl;
    const model = options.mock ? "mock-embed-concept-v1" : env.embedding.model;
    if (options.mock) {
      rawEmbedder = new MockHttpEmbedder(options.mockStats ?? freshMockStats());
      embedderLabel = "mock-embed-concept-v1";
    } else if (baseUrl && model) {
      rawEmbedder = new HttpOpenAIEmbedder({
        baseUrl,
        model,
        ...(env.embeddingDim > 0 ? { dim: env.embeddingDim } : {}),
        ...(env.embedding.apiKey ? { apiKey: env.embedding.apiKey } : {}),
        queryPrefixEnabled: options.queryPrefixEnabled ?? true,
      });
      embedderLabel = sanitizeModelName(model);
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
    if (baseUrl && model) {
      reranker = new HttpReranker({
        baseUrl,
        model,
        ...(!options.mock && env.rerank.apiKey ? { apiKey: env.rerank.apiKey } : {}),
        ...(mockFetch ? { fetch: mockFetch as unknown as typeof fetch } : {}),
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

  let llm: CompilerLlmClient | undefined;
  let decomposer: QueryDecomposer | undefined;
  let recognitionFilter: RecognitionFilter | undefined;
  let ingestModel: string | null = null;
  let decomposerLabel: string | null = null;
  if (tier === "tier-d-full") {
    const baseUrl = options.mock ? "mock://llm" : env.ingest.baseUrl;
    const model = options.mock ? "mock-ingest-v1" : env.ingest.model;
    if (baseUrl && model) {
      const client = new OpenAICompatibleCompilerClient({
        baseUrl,
        model,
        ...(!options.mock && env.ingest.apiKey ? { apiKey: env.ingest.apiKey } : {}),
        ...(mockFetch ? { fetch: mockFetch as unknown as typeof fetch } : {}),
      });
      llm = new CountingLlm(client, options.usage);
      ingestModel = sanitizeModelName(model);
      decomposer = new CountingDecomposer(
        new HttpQueryDecomposer({
          baseUrl,
          model,
          ...(!options.mock && env.ingest.apiKey ? { apiKey: env.ingest.apiKey } : {}),
          ...(mockFetch ? { fetch: mockFetch as unknown as typeof fetch } : {}),
        }),
        options.usage,
      );
      decomposerLabel = sanitizeModelName(model);
      // Tier D is the only tier with an LLM role, so it is also the only tier
      // that can screen retrieved triple facts (HippoRAG-2 recognition memory).
      // The engine consults this filter on every recall where `tripleIndex`
      // yields candidates; it always fails open.
      recognitionFilter = new CountingRecognitionFilter(
        new HttpRecognitionFilter({
          baseUrl,
          model,
          ...(!options.mock && env.ingest.apiKey ? { apiKey: env.ingest.apiKey } : {}),
          ...(mockFetch ? { fetch: mockFetch as unknown as typeof fetch } : {}),
        }),
      );
    } else {
      degraded.push("ingest_endpoint_missing");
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
    concurrency: options.ingestConcurrency ?? env.ingestConcurrency,
    embedConcurrency: env.embedConcurrency,
    degraded,
    cache: options.cache,
    usage: options.usage,
  };
}

/* ------------------------------------------------------------- graph metrics */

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
  return {
    entities: Number(row?.entities ?? 0),
    typedEntities: Number(row?.typed_entities ?? 0),
    relations: Number(row?.relations ?? 0),
    typedRelations: Number(row?.typed_relations ?? 0),
    beliefs,
    communitySummaries: Number(row?.community_summaries ?? 0),
  };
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
}

export interface SuiteRunResult {
  suite: SuiteId;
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
  /** Per-query scores, populated only when `--dump-queries` was requested. */
  queryRecords?: QueryScoreRecord[];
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
  slice: SuiteSlice,
  query: SuiteQuery,
  outcome: QueryOutcome | undefined,
): QueryScoreRecord {
  const ranked = outcome?.ranked ?? [];
  const relevant = new Map(Object.entries(query.relevance));
  let score = ndcgAtK(ranked, relevant, 10);
  if (slice.id === "musique_2wiki") {
    const required = query.required ?? [...relevant.keys()];
    score = 0.5 * recallAtK(ranked, new Set(required), 5) + 0.5 * score;
  }
  return {
    queryId: query.id,
    suite: `${stack.tier}/${slice.id}`,
    score: round(score),
    topIds: [...ranked],
    goldIds: [...relevant.keys()],
  };
}

/* ------------------------------------------------------------------ runner */

export interface RunOptions {
  scale?: Scale;
  mock?: boolean;
  tiers?: readonly TierId[];
  suites?: readonly SuiteId[];
  cacheDir?: string;
  outDir?: string;
  env?: Record<string, string | undefined>;
  /** Deterministic clock for the benchmark engine (default: fixed 2026-01-01Z). */
  now?: number;
  /** Write `tier-comparison.{json,md}` into `outDir`. Default true. */
  write?: boolean;
  /** Back the per-run vector cache with a durable disk L2. Default FALSE. */
  diskCache?: boolean;
  /** Directory holding `vec-cache.sqlite` when `diskCache` is on. */
  diskCacheDir?: string;
  /** Per-request recall ablations forwarded verbatim to `engine.recall()`. */
  ablation?: RecallAblationFlags;
  /** Asymmetric query prefixing for an instruction-aware embedder (default true). */
  queryPrefixEnabled?: boolean;
  /** Opt-in qwen3 rerank instruction prefix (default false). */
  rerankPrefixEnabled?: boolean;
  /** Write per-query `QueryScoreRecord[]` JSON for `diffQueryOutcomes`. */
  dumpQueriesPath?: string;
  /** Optional directory for reusable post-enrich SQLite snapshots during ablations (OFF by default). */
  snapshotDir?: string;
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
  suite: SuiteId,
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
): Promise<QueryOutcome> {
  const started = performance.now();
  const response = await session.engine.recall({
    scopeId: session.scopeId,
    query: query.query,
    k: 10,
    rerank: true,
    ...(useDecomposer ? { useDecomposer: true } : {}),
    ...(ablation ? { ablation } : {}),
  });
  const latencyMs = Math.max(0, performance.now() - started);
  return {
    id: query.id,
    latencyMs: Number(latencyMs.toFixed(3)),
    ranked: response.items.map((item) => item.id),
    status: response.status,
    contents: response.items.map((item) => item.content ?? ""),
  };
}

async function runSuiteOnTier(
  stack: TierStack,
  slice: SuiteSlice,
  options: Required<Pick<RunOptions, "now">> & {
    cacheDir?: string;
    ablation?: RecallAblationFlags;
    dumpQueries?: boolean;
    snapshotDir?: string;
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
  const useDecomposer = stack.tier === "tier-d-full" && Boolean(stack.decomposer);

  try {
    // Learn a remote embedder's width before ingest/recall uses `dim`.
    if (stack.embedder instanceof CachedEmbedder && stack.embedder.dim === 0) {
      await stack.embedder.warm(slice.docs.slice(0, 3).map((doc) => `${doc.title}. ${doc.text}`));
    }

    let ingestMs = 0;
    let autoGraphMs = 0;
    let enrichMs = 0;
    let enrichment: GraphEnrichmentResult | undefined;
    let retractedEvidence = 0;
    let batch = { records: [] as unknown[], blocked: [] as unknown[], duplicates: [] as unknown[] };

    if (!reuseSnapshot) {
      const ingestStarted = performance.now();
      batch = await engine.recordEvidenceBatch(
        slice.docs.map((doc) => ({
          scopeId,
          evidenceId: doc.id,
          content: `${doc.title}. ${doc.text}`,
          sourceUri: documentSourceUri(slice.id, doc.id),
          sourceClass: "benchmark_document",
          metadata: { suite: slice.id, ...(doc.theme ? { theme: doc.theme } : {}) },
        })),
        human,
      );
      ingestMs = Number((performance.now() - ingestStarted).toFixed(3));

      const autoStarted = performance.now();
      engine.promoteAutoGraph(scopeId, { maxEntities: 800, maxRelations: 4_000, minCooccurrence: 2 });
      autoGraphMs = Number((performance.now() - autoStarted).toFixed(3));

      if (stack.tier === "tier-d-full" && stack.llm) {
        const enrichStarted = performance.now();
        const workerOptions: GraphEnrichmentOptions & { embedConcurrency?: number } = {
          engine,
          signer: agent,
          llm: stack.llm,
          scopeId,
          concurrency: stack.concurrency,
          chunksPerCall: 4,
          extractBeliefs: true,
          minCommunitySize: 4,
          // Enrichment embeds triples/context headers at the same bounded width
          // ingest uses, so a Tier D run never nests unbounded embedding waves.
          embedConcurrency: stack.embedConcurrency,
        };
        const result = await new GraphEnrichmentWorker(workerOptions).run();
        enrichment = result;
        enrichMs = Number((performance.now() - enrichStarted).toFixed(3));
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
    for (const query of slice.queries) {
      outcomes.push(await recallFor(session, query, stack, useDecomposer, options.ablation));
    }

    const themeByDoc = new Map(slice.docs.map((doc) => [doc.id, doc.theme ?? ""]));

    const score = scoreSuite(slice, engine, scopeId, outcomes, themeByDoc);

    const beliefs = engine.listBeliefs(scopeId).length;
    const graph = graphRichness(engine, scopeId, beliefs);
    const latencies = outcomes.map((outcome) => outcome.latencyMs);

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
      notes: [
        ...slice.notes,
        ...(enrichment
          ? [
              `enrichment: ${enrichment.processedChunks}/${enrichment.totalChunks} chunks, ${enrichment.beliefsAsserted} quote-verified beliefs, ${enrichment.communitiesSummarized} community summaries`,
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
      const perQuery: Array<{ supportRecall5: number; ndcg10: number; allSupport5: number }> = [];
      for (const [index, outcome] of outcomes.entries()) {
        const query = slice.queries[index];
        if (!query) continue;
        const relevant = new Map(Object.entries(query.relevance));
        const required = query.required ?? [...relevant.keys()];
        const supportRecall5 = recallAtK(outcome.ranked, new Set(required), 5);
        const ndcg10 = ndcg(outcome.ranked, relevant, 10);
        const top5 = new Set(outcome.ranked.slice(0, 5));
        const allSupport5 = required.length > 0 && required.every((id) => top5.has(id)) ? 1 : 0;
        perQuery.push({ supportRecall5, ndcg10, allSupport5 });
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
  const rerank = degraded.includes("rerank_endpoint_missing") ? "🟠 Rerank (degraded)" : "🟢 Rerank (GPU)";
  const embeddings =
    spec.tier === "B"
      ? "⚪ Embeddings"
      : degraded.includes("embedding_endpoint_missing")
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

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[index] ?? 0).toFixed(3));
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
  // the embedding role. When on, it is a durable L2 behind this run's L1.
  const diskCache =
    options.diskCache === true
      ? new DiskEmbeddingCache(
          options.diskCacheDir ? { cacheDir: options.diskCacheDir } : {},
        )
      : undefined;
  const cache = new RunEmbeddingCache(usage, diskCache);
  const mockStats = freshMockStats();
  const mockFetch = mock ? createMockFetch(mockStats) : undefined;

  try {
    const slices = (await loadSuites(scale, { cacheDir: options.cacheDir })).filter((slice) =>
      (options.suites ?? SUITE_ORDER).includes(slice.id),
    );
    if (slices.length === 0) throw new Error("tier-ladder: no suites selected");

    const tiersOut: TierReport[] = [];
    const queryRecords: QueryScoreRecord[] = [];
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
      });
      const suiteResults: SuiteRunResult[] = [];
      for (const slice of slices) {
        suiteResults.push(
          await runSuiteOnTier(stack, slice, {
            now,
            ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
            ...(options.ablation ? { ablation: options.ablation } : {}),
            ...(options.dumpQueriesPath ? { dumpQueries: true } : {}),
            ...(options.snapshotDir ? { snapshotDir: options.snapshotDir } : {}),
          }),
        );
      }
      for (const result of suiteResults) {
        if (result.queryRecords) queryRecords.push(...result.queryRecords);
      }
      const latencies = suiteResults.flatMap((result) => result.latencies);
      const graph: GraphRichness = suiteResults.reduce<GraphRichness>(
        (total, result) => ({
          entities: total.entities + result.graph.entities,
          typedEntities: total.typedEntities + result.graph.typedEntities,
          relations: total.relations + result.graph.relations,
          typedRelations: total.typedRelations + result.graph.typedRelations,
          beliefs: total.beliefs + result.graph.beliefs,
          communitySummaries: total.communitySummaries + result.graph.communitySummaries,
        }),
        { entities: 0, typedEntities: 0, relations: 0, typedRelations: 0, beliefs: 0, communitySummaries: 0 },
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
        },
        forbiddenHits: suiteResults.reduce((sum, result) => sum + result.forbiddenHits, 0),
        documents: suiteResults.reduce((sum, result) => sum + result.documents, 0),
        queries: suiteResults.reduce((sum, result) => sum + result.queries, 0),
      });
    }

    const report = buildComparisonReport({
      scale,
      mock,
      generatedAt: new Date(now).toISOString(),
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
        "Composite = 100 × mean(per-suite primary score); delta is percentage points versus Tier A.",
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
  suites: SuiteId[];
  outDir?: string;
  cacheDir?: string;
  help: boolean;
  diskCache: boolean;
  diskCacheDir?: string;
  ablation?: RecallAblationFlags;
  queryPrefixEnabled: boolean;
  rerankPrefixEnabled: boolean;
  dumpQueriesPath?: string;
  snapshotDir?: string;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    scale: "standard",
    mock: false,
    tiers: [...TIER_ORDER],
    suites: [...SUITE_ORDER],
    help: false,
    diskCache: false,
    queryPrefixEnabled: true,
    rerankPrefixEnabled: false,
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
          if (!SUITE_ORDER.includes(trimmed as SuiteId)) throw new Error(`unknown suite: ${trimmed}`);
          return trimmed as SuiteId;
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
      case "--disk-cache-dir":
        options.diskCacheDir = argv[index + 1];
        index += 1;
        break;
      case "--no-query-prefix":
        options.queryPrefixEnabled = false;
        break;
      case "--rerank-prefix":
        options.rerankPrefixEnabled = true;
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
    "  --suites <id,...>             which suites to run",
    "  --out <dir>                   report directory (default: evals/tier-ladder/results)",
    "  --cache-dir <dir>             dataset cache (default: $CORTEX_BENCH_CACHE_DIR or",
    "                                ~/.local/state/cortex-bench-cache)",
    "  --disk-cache                  persist embedding vectors across runs (OFF by default)",
    "  --disk-cache-dir <dir>        directory for vec-cache.sqlite (with --disk-cache)",
    "  --no-query-prefix             disable asymmetric query prefixes in embedQuery()",
    "  --rerank-prefix               enable the qwen3 rerank instruction prefix",
    "  --ablation '<json>'           per-request recall levers, e.g. '{\"convexFusion\":false}'",
    "  --dump-queries <path>         write per-query scores (tier/suite) for diffQueryOutcomes",
    "  --help                        this text",
    "",
    `  suites: ${SUITE_ORDER.join(", ")}`,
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
    ...(cli.diskCacheDir ? { diskCacheDir: cli.diskCacheDir } : {}),
    ...(cli.ablation ? { ablation: cli.ablation } : {}),
    ...(cli.queryPrefixEnabled === false ? { queryPrefixEnabled: false } : {}),
    ...(cli.rerankPrefixEnabled ? { rerankPrefixEnabled: true } : {}),
    ...(cli.dumpQueriesPath ? { dumpQueriesPath: cli.dumpQueriesPath } : {}),
    ...(cli.snapshotDir ? { snapshotDir: cli.snapshotDir } : {}),
  });
  console.log(renderComparisonMarkdown(report));
  console.log(`\nreports written to ${cli.outDir ?? DEFAULT_RESULTS_DIR}/tier-comparison.{json,md}`);
}

if (import.meta.main) {
  await main();
}
