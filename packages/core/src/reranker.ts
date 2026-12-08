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

export interface RerankResult {
  /** Index into the `documents` array passed to the reranker. */
  index: number;
  /** Relevance score; larger is better, no fixed scale. */
  score: number;
}

export interface Reranker {
  id: string;
  rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]>;
}

export interface HttpRerankerOptions {
  /** Base URL; `POST ${baseUrl}/rerank` is called (trailing slashes trimmed). */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Defaults to `rerank:${model}`. */
  id?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Injectable fetch for hermetic tests. */
  fetch?: typeof fetch;
}

interface RawRerankRow {
  index?: number;
  relevance_score?: number;
  score?: number;
}

/** HTTP client for the standard `/v1/rerank` endpoint shape. */
export class HttpReranker implements Reranker {
  readonly id: string;
  private readonly endpoint: string;
  private readonly model: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpRerankerOptions) {
    if (!options.baseUrl) throw new Error("HttpReranker: baseUrl required");
    if (!options.model) throw new Error("HttpReranker: model required");
    this.endpoint = options.baseUrl.replace(/\/+$/u, "") + "/rerank";
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.extraHeaders = options.headers ?? {};
    this.id = options.id ?? `rerank:${options.model}`;
    const injected = options.fetch ?? (globalThis.fetch as typeof fetch | undefined);
    if (!injected) throw new Error("HttpReranker: no fetch implementation available");
    this.fetchImpl = injected;
  }

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...this.extraHeaders,
      };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      const response = await this.fetchImpl(this.endpoint, {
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
    } finally {
      clearTimeout(timer);
    }
  }
}
