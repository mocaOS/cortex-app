/**
 * Pluggable cross-encoder rerankers.
 *
 * Recall fuses FTS + binary-vector + PPR hits. When a caller asked for
 * `rerank: true` and a reranker is configured, the top fused candidates are
 * reordered by a cross-encoder. Everything else (scope filtering, evidence
 * first, `k`, `maxTokens`, fencing, abstention) stays owned by the engine.
 *
 * `HttpReranker` speaks the common `POST /rerank` shape:
 *
 *   request  -> { model, query, documents, top_n }
 *   response <- { results: [{ index, relevance_score }] }
 *
 * Bearer auth, configurable timeout, injectable `fetch`, config/env-driven
 * endpoint. Reranking is explicitly off unless a caller opts in.
 */

import { extractMultiWindowExcerpt } from "./excerpt.ts";
import type { LexicalFieldCounts } from "./lexical-bm25.ts";
import { formatQueryForReranker } from "./query-prefix.ts";

export interface RerankResult {
  /** Index into the `documents` array passed to the reranker. */
  index: number;
  /** Relevance score; larger is better, no fixed scale. */
  score: number;
}

/**
 * Optional per-call knobs. Every field is additive: callers that only pass
 * `query`, `documents` and `topN` keep the exact previous behaviour.
 */
export interface RerankCallOptions {
  /** Optional per-document verbatim quotes (aligned with `documents` indices) to anchor long-doc excerpts. */
  quotes?: ReadonlyArray<readonly string[] | undefined>;
  /**
   * Wave 59 structured lexical feature scoring (default twice: omitted/`true`
   * runs it, `false` disables it for per-request ablations).
   */
  structuredLexical?: boolean;
  /**
   * Pre-tokenized structured query tokens shared from one recall pass, so a
   * reranker never re-tokenizes the query for every batch.
   */
  structuredTokens?: readonly import("./p59-lexical.ts").StructuredLexicalToken[];
  /**
   * General EN<->DE cognate bridge participation for the CPU reranker
   * (default `true`; `false` for non-hashed embedders / bilingual ablated
   * passes keeps the base lexical ranking byte-identical).
   */
  bilingualCognate?: boolean;
  /**
   * Corpus-level fielded BM25+ model shared from the engine's lexical rescore
   * (Porter-stemmed query weights, corpus IDF and average weighted length).
   * When present the CPU reranker blends the fielded BM25+ relevance scale with
   * its surface coverage/phrase/proximity features so the reranker stays
   * aligned with the full stem-union lexical head.
   */
  lexicalModel?: {
    stemWeights: ReadonlyMap<string, number>;
    idf: ReadonlyMap<string, number>;
    averageWeightedLength: number;
    /** Optional BM25+ lower-bound delta override (defaults to the lexical constant). */
    delta?: number;
    /** Optional document-side expansion extras aligned with `documents`. */
    documentExtraTf?: ReadonlyArray<ReadonlyMap<string, number> | undefined>;
    /** Optional pre-analysed document stem counts aligned with `documents`. */
    documentCounts?: ReadonlyArray<LexicalFieldCounts | undefined>;
  };
  /** Scope-level raw-token document frequencies shared with conversation scoring. */
  conversationFormStats?: import("./conversation.ts").ConversationFormStats;
}

export interface Reranker {
  id: string;
  /** Execution mode used to calibrate post-rerank fusion trust (`gpu`/`onnx` neural vs `cpu` lexical). */
  readonly mode?: "cpu" | "gpu" | "onnx";
  rerank(
    query: string,
    documents: string[],
    topN?: number,
    options?: RerankCallOptions,
  ): Promise<RerankResult[]>;
}

export interface HttpRerankerOptions {
  /** Base URL; `POST ${baseUrl}/rerank` is called (trailing slashes trimmed). */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Defaults to `rerank:${model}`. */
  id?: string;
  timeoutMs?: number;
  /**
   * Maximum characters sent per document (default 3200). Longer documents are
   * reduced to their header plus the densest query-matched excerpt so cross-
   * encoders stay well inside 2048-token slots, with a single half-cap retry
   * (1600 chars) for smaller 512–1024 token endpoints.
   */
  maxDocChars?: number;
  headers?: Record<string, string>;
  /** Injectable fetch for hermetic tests. */
  fetch?: typeof fetch;
  /**
   * Execution mode advertised to post-rerank fusion trust (default `"gpu"`).
   * `cpu` marks a lexical/local reranker, `gpu`/`onnx` mark a neural one.
   */
  mode?: "gpu" | "onnx" | "cpu";
  /**
   * Opt-in qwen3 reranker instruction prefix (default `false`). Some
   * `/v1/rerank` servers already template the instruction server-side; only
   * enable this after verifying the server does not.
   */
  queryPrefixEnabled?: boolean;
  /** Force instruction prefixing even when an endpoint aliases the model name. */
  forceQueryPrefix?: boolean;
  /** Overrides the default qwen3 rerank instruction when the prefix is enabled. */
  queryInstruction?: string;
}

const DEFAULT_MAX_RERANK_DOC_CHARS = 3_200;

/**
 * Extracts a query-focused excerpt bounded to `maxChars` characters.
 *
 * Kept as the public, backward-compatible name: it now delegates to
 * {@link extractMultiWindowExcerpt}, which returns an in-budget document
 * verbatim, keeps the leading header/date context, can place up to two
 * non-overlapping query-matched windows (so a decision and its late-session
 * correction both survive), and still falls back to the plain
 * `document.slice(0, maxChars)` prefix when nothing matches.
 */
export function extractQueryFocusedExcerpt(
  query: string,
  document: string,
  maxChars: number = DEFAULT_MAX_RERANK_DOC_CHARS,
): string {
  return extractMultiWindowExcerpt(query, document, maxChars);
}

interface RawRerankRow {
  index?: number;
  relevance_score?: number;
  score?: number;
}

/** HTTP client for the standard `/v1/rerank` endpoint shape. */
export class HttpReranker implements Reranker {
  readonly id: string;
  /** Execution mode advertised to fusion trust; defaults to `"gpu"`. */
  readonly mode: "cpu" | "gpu" | "onnx";
  private readonly endpoint: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxDocChars: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly queryPrefixEnabled: boolean;
  private readonly forceQueryPrefix: boolean;
  private readonly queryInstruction?: string;

  constructor(options: HttpRerankerOptions) {
    if (!options.baseUrl) throw new Error("HttpReranker: baseUrl required");
    if (!options.model) throw new Error("HttpReranker: model required");
    this.endpoint = options.baseUrl.replace(/\/+$/u, "") + "/rerank";
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxDocChars = options.maxDocChars ?? DEFAULT_MAX_RERANK_DOC_CHARS;
    this.extraHeaders = options.headers ?? {};
    this.id = options.id ?? `rerank:${options.model}`;
    this.mode = options.mode ?? "gpu";
    this.queryPrefixEnabled = options.queryPrefixEnabled === true;
    this.forceQueryPrefix = options.forceQueryPrefix === true;
    this.queryInstruction = options.queryInstruction;
    const injected = options.fetch ?? (globalThis.fetch as typeof fetch | undefined);
    if (!injected) throw new Error("HttpReranker: no fetch implementation available");
    this.fetchImpl = injected;
  }

  private async postRerank(
    query: string,
    documents: string[],
    topN?: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...this.extraHeaders,
      };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      return await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.model,
          query,
          documents,
          top_n: topN ?? documents.length,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    options?: RerankCallOptions,
  ): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    // Only the wire query is formatted; excerpt scoring always uses the raw
    // query so instruction words never pollute term matching.
    const requestQuery = formatQueryForReranker(query, this.model, {
      enabled: this.queryPrefixEnabled,
      force: this.forceQueryPrefix,
      instruction: this.queryInstruction,
    });
    const excerpt = (doc: string, index: number, cap: number): string =>
      extractMultiWindowExcerpt(query, doc, cap, { quotes: options?.quotes?.[index] });
    const prepared = documents.map((doc, index) =>
      excerpt(doc, index, this.maxDocChars),
    );
    let response = await this.postRerank(requestQuery, prepared, topN);
    const fallbackCap = Math.min(1_600, Math.floor(this.maxDocChars / 2));
    if (
      !response.ok &&
      (response.status === 400 || response.status === 413 || response.status === 502) &&
      fallbackCap >= 400 &&
      prepared.some((doc) => doc.length > fallbackCap)
    ) {
      // One tighter retry for smaller-context rerankers (e.g. 512-token models).
      const tighter = documents.map((doc, index) =>
        excerpt(doc, index, fallbackCap),
      );
      response = await this.postRerank(requestQuery, tighter, topN);
    }
    if (!response.ok) {
      throw new Error(`HttpReranker: HTTP ${response.status} ${await response.text()}`);
    }
    const payload = (await response.json()) as { results?: RawRerankRow[] };
    const rows = payload.results ?? [];
    const results: RerankResult[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      const index = row.index;
      if (typeof index !== "number" || index < 0 || index >= documents.length) continue;
      if (seen.has(index)) continue;
      seen.add(index);
      const score = row.relevance_score ?? row.score ?? 0;
      results.push({ index, score: Number.isFinite(score) ? score : 0 });
    }
    results.sort((a, b) => b.score - a.score || a.index - b.index);
    return typeof topN === "number" && topN > 0 ? results.slice(0, topN) : results;
  }
}
