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
}

const DEFAULT_MAX_RERANK_DOC_CHARS = 3_200;

const EXCERPT_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "have", "has", "had", "what", "which", "when", "where", "who", "how", "why",
  "did", "does", "can", "could", "would", "should", "about", "into", "your",
  "der", "die", "das", "und", "oder", "mit", "für", "von", "ist", "sind",
]);

/**
 * Extracts a query-focused excerpt bounded to `maxChars` characters.
 *
 * Documents already within the budget are returned verbatim. Long documents
 * keep their leading header/date context plus the window containing the
 * highest distinct query-term coverage, so a 20k-char transcript does not
 * overflow a cross-encoder context window or drop a late-session answer.
 */
export function extractQueryFocusedExcerpt(
  query: string,
  document: string,
  maxChars: number = DEFAULT_MAX_RERANK_DOC_CHARS,
): string {
  if (maxChars <= 0 || document.length <= maxChars) return document;
  const queryTerms = [
    ...new Set(
      (query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
        (term) => !EXCERPT_STOPWORDS.has(term),
      ),
    ),
  ].slice(0, 16);
  if (queryTerms.length === 0) return document.slice(0, maxChars);

  const headerBudget = Math.min(240, Math.floor(maxChars * 0.12));
  let headerEnd = headerBudget;
  const headerSlice = document.slice(0, headerBudget);
  const lastBreak = Math.max(headerSlice.lastIndexOf("\n"), headerSlice.lastIndexOf(" "));
  if (lastBreak >= 40) headerEnd = lastBreak;
  const header = document.slice(0, headerEnd).trimEnd();
  const separator = "\n...\n";
  const bodyBudget = maxChars - header.length - separator.length;
  if (bodyBudget < 200) return document.slice(0, maxChars);

  const lowered = document.toLowerCase();
  const stride = Math.max(128, Math.floor(bodyBudget / 6));
  const lastStart = Math.max(headerEnd, document.length - bodyBudget);
  let bestStart = 0;
  let bestScore = -1;

  for (let start = 0; start <= lastStart; start += stride) {
    const window = lowered.slice(start, start + bodyBudget);
    let distinct = 0;
    let total = 0;
    for (const term of queryTerms) {
      let index = window.indexOf(term);
      if (index !== -1) {
        distinct += 1;
        while (index !== -1) {
          total += 1;
          index = window.indexOf(term, index + term.length);
        }
      }
    }
    const score = distinct * 10 + Math.min(total, 20);
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
    if (start === lastStart) break;
  }

  // Also check the exact tail window so answers near the end are never missed.
  if (lastStart > 0) {
    const tail = lowered.slice(lastStart, document.length);
    let distinct = 0;
    let total = 0;
    for (const term of queryTerms) {
      let index = tail.indexOf(term);
      if (index !== -1) {
        distinct += 1;
        while (index !== -1) {
          total += 1;
          index = tail.indexOf(term, index + term.length);
        }
      }
    }
    const score = distinct * 10 + Math.min(total, 20);
    if (score > bestScore) {
      bestScore = score;
      bestStart = lastStart;
    }
  }

  if (bestScore <= 0 || bestStart <= headerEnd) {
    return document.slice(0, maxChars);
  }

  // Snap body start forward to a clean word boundary when close.
  let snappedStart = bestStart;
  const nextSpace = document.indexOf(" ", bestStart);
  if (nextSpace !== -1 && nextSpace - bestStart < 32) snappedStart = nextSpace + 1;
  const body = document.slice(snappedStart, snappedStart + bodyBudget).trim();
  const combined = `${header}${separator}${body}`;
  return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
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
  private readonly maxDocChars: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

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

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    const prepared = documents.map((doc) =>
      extractQueryFocusedExcerpt(query, doc, this.maxDocChars),
    );
    let response = await this.postRerank(query, prepared, topN);
    const fallbackCap = Math.min(1_600, Math.floor(this.maxDocChars / 2));
    if (
      !response.ok &&
      (response.status === 400 || response.status === 413 || response.status === 502) &&
      fallbackCap >= 400 &&
      prepared.some((doc) => doc.length > fallbackCap)
    ) {
      // One tighter retry for smaller-context rerankers (e.g. 512-token models).
      const tighter = documents.map((doc) =>
        extractQueryFocusedExcerpt(query, doc, fallbackCap),
      );
      response = await this.postRerank(query, tighter, topN);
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
