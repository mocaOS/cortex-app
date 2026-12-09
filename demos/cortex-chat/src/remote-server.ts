/**
 * Remote Cortex Chat server: the same chat UI and SSE contract, backed by a
 * running Cortex daemon instead of an in-memory demo seed.
 *
 *   CORTEX_CHAT_CORTEX_URL=http://127.0.0.1:8787 bun run src/server.ts
 *
 * Read paths (`/api/scopes`, `/api/graph`, `/api/evidence`, `/api/ask`) call the
 * daemon's `/v1/*` API. Mutations are forwarded to the daemon when the route
 * exists; remote `reset` is disabled so a chat click can never wipe a real
 * institution. When `CORTEX_CHAT_BASE_URL` / `CORTEX_CHAT_API_KEY` /
 * `CORTEX_CHAT_MODEL` are also set, the model writes the prose from the
 * recalled evidence; without them the handler composes an extractive answer.
 */

import { randomBytes } from "node:crypto";

import {
  chatContentSecurityPolicy,
  createChatNonce,
  renderChatHtml,
} from "./ui/html.ts";
import {
  selectGrounded,
  type ChatFrame,
  type SourceRef,
} from "./pi-bridge.ts";
import type { RecallItem, RecallResponse } from "@mocaos/cortex-core";
import type { Preset, SuggestedQuestion } from "./ui/presets.ts";

export const REMOTE_CHAT_VERSION = "2.0.0-alpha.1";

const REMOTE_PRESETS: Preset[] = [
  {
    id: "cortex",
    name: "Cortex",
    description:
      "Answers from the institution's signed graph, with citations and an honest abstention when the evidence is thin.",
    starters: [
      "What are the main themes in this corpus?",
      "Summarize the most recent document in this scope.",
    ],
  },
  {
    id: "research-analyst",
    name: "Research Analyst",
    description:
      "Multi-pass synthesis across documents and communities, with explicit gaps and dissent.",
    starters: [
      "Trace how the main topics connect across documents.",
      "Which claims are supported by more than one source?",
    ],
  },
  {
    id: "corpus-explorer",
    name: "Corpus Explorer",
    description: "Themes, entities, coverage and the shape of the graph rather than one answer.",
    starters: [
      "Which people and organizations appear most often?",
      "What topics does this corpus cover best, and what is missing?",
    ],
  },
  {
    id: "fact-checker",
    name: "Fact Checker",
    description: "Checks one claim against the signed evidence and cites the verbatim passage.",
    starters: [
      "Check this claim against the corpus: ",
      "What evidence supports the most frequently repeated statement?",
    ],
  },
];

const REMOTE_SUGGESTIONS: SuggestedQuestion[] = [
  {
    id: "themes",
    eyebrow: "CORPUS",
    label: "Map the main themes",
    question: "What are the main themes in this corpus, and which documents support each?",
  },
  {
    id: "entities",
    eyebrow: "ENTITIES",
    label: "People and organizations",
    question: "Which people and organizations appear most often, and in what context?",
  },
  {
    id: "deep-trace",
    eyebrow: "DEEP RESEARCH",
    label: "Trace a topic across documents",
    question: "Trace how NFT art is discussed across the corpus, citing the strongest passages.",
  },
  {
    id: "fact-check",
    eyebrow: "FACT CHECK",
    label: "Verify one claim",
    question: "Which statement in the corpus has the strongest evidence, and what exactly does it say?",
  },
];

type Json = Record<string, unknown>;

interface RemoteOptions {
  cortexUrl: string;
  cortexApiKey?: string;
  defaultScopeId: string;
  env: Record<string, string | undefined>;
}

interface RemoteScope {
  id: string;
  name: string;
  kind: string;
  minDistinctPrincipals: number;
  minDistinctEvidenceRoots: number;
  requireHumanApproval: boolean;
  counts: {
    evidence: number;
    beliefs: number;
    contested: number;
    retractedEvidence: number;
    entities: number;
    relations: number;
  };
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function errorJson(code: string, message: string, status = 400): Response {
  return json({ error: { code, message } }, status);
}

async function readJson(req: Request): Promise<Json> {
  const text = await req.text();
  if (!text.trim()) return {};
  if (text.length > 2_000_000) throw new Error("request body too large");
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Json;
}

function stringField(body: Json, key: string, fallback = ""): string {
  const value = body[key];
  return typeof value === "string" ? value : fallback;
}

function timestampField(body: Json, key: string): number | undefined {
  const value = body[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function optionsFromEnv(): RemoteOptions {
  const cortexUrl = (process.env.CORTEX_CHAT_CORTEX_URL ?? "").trim().replace(/\/+$/u, "");
  if (!cortexUrl) throw new Error("CORTEX_CHAT_CORTEX_URL is required");
  return {
    cortexUrl,
    ...(process.env.CORTEX_CHAT_CORTEX_API_KEY
      ? { cortexApiKey: process.env.CORTEX_CHAT_CORTEX_API_KEY }
      : {}),
    defaultScopeId: process.env.CORTEX_CHAT_DEFAULT_SCOPE?.trim() || "scope:private",
    env: process.env,
  };
}

async function cortexFetch(
  options: RemoteOptions,
  path: string,
  init: RequestInit = {},
): Promise<Json> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(init.body ? { "content-type": "application/json" } : {}),
    ...(options.cortexApiKey ? { "x-api-key": options.cortexApiKey } : {}),
  };
  const response = await fetch(`${options.cortexUrl}${path}`, {
    ...init,
    headers: { ...headers, ...((init.headers as Record<string, string>) ?? {}) },
  });
  const text = await response.text();
  let data: Json = {};
  if (text) {
    try {
      data = JSON.parse(text) as Json;
    } catch {
      data = { raw: text };
    }
  }
  if (!response.ok) {
    const message =
      typeof data.error === "string"
        ? data.error
        : typeof data.message === "string"
          ? data.message
          : `cortex HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
}

async function loadScopes(options: RemoteOptions): Promise<RemoteScope[]> {
  const data = await cortexFetch(options, "/v1/scopes/stats");
  const rows = Array.isArray(data.scopes) ? (data.scopes as Json[]) : [];
  return rows.map((row) => {
    const counts = (row.counts as Json) ?? {};
    return {
      id: String(row.id ?? ""),
      name: String(row.name ?? row.id ?? "Scope"),
      kind: String(row.kind ?? "team"),
      minDistinctPrincipals: Number(row.minDistinctPrincipals ?? 2),
      minDistinctEvidenceRoots: Number(row.minDistinctEvidenceRoots ?? 2),
      requireHumanApproval: Boolean(row.requireHumanApproval),
      counts: {
        evidence: Number(counts.evidence ?? 0),
        beliefs: Number(counts.beliefs ?? 0),
        contested: Number(counts.contested ?? 0),
        retractedEvidence: Number(counts.retractedEvidence ?? 0),
        entities: Number(counts.entities ?? 0),
        relations: Number(counts.relations ?? 0),
      },
    };
  });
}

function scopeViews(scopes: RemoteScope[]): Array<{
  id: string;
  name: string;
  kind: string;
  policy: {
    minDistinctPrincipals: number;
    minDistinctEvidenceRoots: number;
    requireHumanApproval: boolean;
  };
  counts: RemoteScope["counts"];
  policyHint: string;
}> {
  return scopes.map((scope) => ({
    id: scope.id,
    name: scope.name,
    kind: scope.kind,
    policy: {
      minDistinctPrincipals: scope.minDistinctPrincipals,
      minDistinctEvidenceRoots: scope.minDistinctEvidenceRoots,
      requireHumanApproval: scope.requireHumanApproval,
    },
    counts: scope.counts,
    policyHint: `${scope.kind} scope · ${scope.counts.evidence.toLocaleString("en-US")} active evidence · ${scope.counts.entities.toLocaleString("en-US")} entities`,
  }));
}

function titleOf(item: RecallItem): string {
  for (const line of (item.content ?? "").split("\n")) {
    const cleaned = line.replace(/^#+\s*/u, "").replace(/[*_`]/gu, "").trim();
    if (cleaned.length >= 3) return cleaned.slice(0, 96);
  }
  return item.sourceUri?.replace(/^upload:\/\//u, "").slice(0, 96) ?? item.id;
}

/**
 * Chunked evidence carries its heading path as a breadcrumb before the body
 * (`H1 > H2 > H3\n\nbody`). Breadcrumbs repeat the query terms and otherwise
 * dominate ranking and prose, so the chat grounds on the body when one exists.
 */
function bodyOf(content: string): string {
  const marker = content.indexOf("\n\n");
  if (marker < 0) return content;
  const head = content.slice(0, marker);
  const body = content.slice(marker + 2).trim();
  if (body.length >= 40 && (head.includes(" > ") || /^URL:/mu.test(body))) return body;
  return content;
}

function toSource(item: RecallItem, index: number): SourceRef {
  const content = item.content ?? "";
  return {
    index,
    id: item.id,
    type: item.type === "belief" ? "belief" : "evidence",
    title: titleOf(item),
    scopeId: item.scopeId,
    integrity: item.integrity ?? "verified_internal",
    score: item.score ?? 0,
    contentHash: item.contentHash ?? "",
    recordedAt: item.recordedAt ?? Date.now(),
    content,
    snippet: content.replace(/\s+/gu, " ").slice(0, 260),
    ...(item.sourceUri ? { sourceUri: item.sourceUri } : {}),
    ...(item.standing ? { standing: item.standing } : {}),
    ...(item.claimKey ? { claimKey: item.claimKey } : {}),
  };
}

function citation(index: number): string {
  return ` [${index}]`;
}

function extractiveAnswer(
  query: string,
  scopeName: string,
  sources: SourceRef[],
  deep: boolean,
): string {
  if (sources.length === 0) {
    return `**Nothing known.** The scope **${scopeName}** has no passage that grounds this question. Cortex abstains instead of inventing an answer.`;
  }
  const lead = sources[0] as SourceRef;
  const lines: string[] = [];
  lines.push(
    `**Short answer.** The strongest grounded passage for “${query}” is from ${lead.sourceUri ? `\`${lead.sourceUri}\`` : "the corpus"}: ${lead.snippet}${citation(1)}`,
  );
  if (deep) {
    lines.push("");
    lines.push(
      `**Deep pass.** Two retrieval passes (question + distilled question) were merged before grounding, so lower-ranked but relevant passages are included below.`,
    );
  }
  lines.push("");
  lines.push("**Evidence.**");
  sources.slice(0, 6).forEach((source, index) => {
    const label = source.sourceUri ? `\`${source.sourceUri}\`` : source.title;
    lines.push(`${index + 1}. ${label} — ${source.snippet}${citation(index + 1)}`);
  });
  lines.push("");
  lines.push(
    `_${sources.length} cited passage${sources.length === 1 ? "" : "s"} · scope \`${sources[0]?.scopeId ?? ""}\` · no claim outside the evidence._`,
  );
  return lines.join("\n");
}

async function modelAnswer(
  options: RemoteOptions,
  query: string,
  scopeName: string,
  sources: SourceRef[],
): Promise<string | null> {
  const baseUrl = (options.env.CORTEX_CHAT_BASE_URL ?? "").trim().replace(/\/+$/u, "");
  const apiKey = (options.env.CORTEX_CHAT_API_KEY ?? "").trim();
  const model = (options.env.CORTEX_CHAT_MODEL ?? "").trim();
  if (!baseUrl || !apiKey || !model || sources.length === 0) return null;
  const context = sources
    .slice(0, 10)
    .map((source, index) => `[${index + 1}] ${source.title}\n${source.content.slice(0, 2000)}`)
    .join("\n\n");
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content:
              "You answer only from the supplied Cortex evidence. Cite every factual sentence with [n]. If the evidence cannot answer the question, start with **Nothing known.** and explain what is missing. Never use outside knowledge.",
          },
          {
            role: "user",
            content: `Question: ${query}\n\nScope: ${scopeName}\n\nEvidence:\n${context}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Json;
    const choices = Array.isArray(data.choices) ? (data.choices as Json[]) : [];
    const message = choices[0]?.message as Json | undefined;
    const content = typeof message?.content === "string" ? message.content.trim() : "";
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

function queryTerms(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9äöüß]+/u)
        .filter((term) => term.length >= 3),
    ),
  ];
}

/**
 * Deep research reads the documents the first pass pointed at. Recall often
 * ranks breadcrumb-only chunks above body text; fetching every active chunk of
 * the top sources and keeping the substantive ones that match the question
 * turns "a document exists" into "here is what it says".
 */
async function expandDeepSources(
  options: RemoteOptions,
  recall: RecallResponse,
  query: string,
  scopeId: string,
): Promise<RecallItem[]> {
  const counts = new Map<string, number>();
  for (const item of recall.items) {
    if (item.sourceUri) counts.set(item.sourceUri, (counts.get(item.sourceUri) ?? 0) + 1);
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 2)
    .map(([uri]) => uri);
  const terms = queryTerms(query);
  const seen = new Set(recall.items.map((item) => item.id));
  const added: RecallItem[] = [];
  for (const sourceUri of top) {
    try {
      const data = await cortexFetch(
        options,
        `/v1/evidence/by-source?scope=${encodeURIComponent(scopeId)}&sourceUri=${encodeURIComponent(sourceUri)}&limit=200`,
      );
      const rows = Array.isArray(data.items) ? (data.items as Json[]) : [];
      const candidates = rows
        .map((row) => {
          const content = bodyOf(String(row.content ?? ""));
          const lower = content.toLowerCase();
          const hits = terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
          return { row, content, hits };
        })
        .filter((candidate) => candidate.hits > 0 && candidate.content.length >= 200)
        .sort((a, b) => b.hits - a.hits || b.content.length - a.content.length)
        .slice(0, 4);
      for (const candidate of candidates) {
        const id = String(candidate.row.id ?? "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const item: RecallItem = {
          id,
          type: "evidence",
          scopeId,
          score: 0.01,
          content: candidate.content,
          instruction: false,
          contentHash: String(candidate.row.contentHash ?? ""),
          integrity: String(candidate.row.integrity ?? "verified_internal"),
          recordedAt: Number(candidate.row.recordedAt ?? Date.now()),
          ...(candidate.row.sourceUri
            ? { sourceUri: String(candidate.row.sourceUri) }
            : {}),
        } as RecallItem;
        recall.items.push(item);
        added.push(item);
      }
    } catch {
      // Deep expansion is a best-effort second read; recall still answers.
    }
  }
  return added;
}

function chunkText(markdown: string): string[] {
  const chunks: string[] = [];
  const parts = markdown.split(/(\s+)/u);
  let buffer = "";
  for (const part of parts) {
    buffer += part;
    if (buffer.length >= 28) {
      chunks.push(buffer);
      buffer = "";
    }
  }
  if (buffer.length > 0) chunks.push(buffer);
  return chunks;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function* askRemote(
  options: RemoteOptions,
  input: { query: string; scopeId: string; scopeName: string; deep: boolean; asOfValid?: number },
): AsyncGenerator<ChatFrame> {
  const started = performance.now();
  const requestId = `req_${randomBytes(8).toString("hex")}`;
  const k = input.deep ? 14 : 8;
  yield { status: { stage: "connecting", message: "Connecting to the Cortex daemon…" } };
  await tick();
  yield { status: { stage: "searching", message: "Searching memory (5-arm recall + HippoRAG-2 PPR)…" } };
  await tick();
  yield {
    thinking: `Scope locked to ${input.scopeName} (${input.scopeId}); recall blast radius cannot leak across scopes.`,
  };

  const start = performance.now();
  let recall: RecallResponse;
  try {
    recall = (await cortexFetch(options, "/v1/recall", {
      method: "POST",
      body: JSON.stringify({
        scopeId: input.scopeId,
        query: input.query,
        k,
        minRelevance: 0.02,
        ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
      }),
    })) as unknown as RecallResponse;
  } catch (error) {
    yield {
      error: {
        code: "remote_recall_failed",
        message: error instanceof Error ? error.message : String(error),
      },
    };
    yield {
      done: {
        requestId,
        mode: "remote",
        refused: true,
        elapsedMs: Number((performance.now() - started).toFixed(1)),
      },
    };
    return;
  }
  const recallMs = performance.now() - start;
  yield {
    tool_call: {
      tool: "cortex_recall",
      args: { scope_id: input.scopeId, query: input.query, k, min_relevance: 0.02 },
      summary: `${recall.items.length} active item(s)`,
    },
  };
  await tick();
  yield {
    thinking: `cortex_recall returned ${recall.items.length} active item(s) in ${recallMs.toFixed(1)} ms.`,
  };

  let deepItems: RecallItem[] = [];
  if (input.deep) {
    yield {
      status: {
        stage: "searching",
        message: "Deep research: re-querying the graph with the distilled question…",
      },
    };
    const distilled = input.query
      .replace(/^(what|which|who|how|why|when|where|is|are|does|do|did)\b/iu, "")
      .trim();
    if (distilled.length > 0 && distilled !== input.query) {
      try {
        const second = (await cortexFetch(options, "/v1/recall", {
          method: "POST",
          body: JSON.stringify({
            scopeId: input.scopeId,
            query: distilled,
            k: 10,
            minRelevance: 0.02,
            ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
          }),
        })) as unknown as RecallResponse;
        const seen = new Set(recall.items.map((item) => item.id));
        let added = 0;
        for (const item of second.items) {
          if (!seen.has(item.id)) {
            recall.items.push(item);
            seen.add(item.id);
            added += 1;
          }
        }
        yield {
          thinking: `Deep pass added ${added} unique candidate(s); merged before grounding.`,
        };
      } catch (error) {
        yield {
          thinking: `Deep pass failed (${error instanceof Error ? error.message : String(error)}); continuing with the first pass.`,
        };
      }
    }
    deepItems = await expandDeepSources(options, recall, input.query, input.scopeId);
    if (deepItems.length > 0) {
      yield {
        thinking: `Deep pass read ${deepItems.length} substantive body chunk(s) from the top source documents.`,
      };
    }
  }

  const groundedItems = recall.items.map((item) => ({
    ...item,
    content: bodyOf(item.content ?? ""),
  }));
  const { selected } = selectGrounded(groundedItems, input.query, {
    corpus: groundedItems,
    maxItems: 6,
  });
  const sources = selected.map(({ item }, index) => toSource(item, index + 1));
  for (const item of deepItems) {
    if (sources.length >= 10) break;
    if (sources.some((source) => source.id === item.id)) continue;
    sources.push(toSource(item, sources.length + 1));
  }
  const composed =
    sources.length > 0
      ? ((await modelAnswer(options, input.query, input.scopeName, sources)) ??
        extractiveAnswer(input.query, input.scopeName, sources, input.deep))
      : extractiveAnswer(input.query, input.scopeName, sources, input.deep);

  yield {
    cortex_trace: {
      verb: "cortex_recall",
      ms: Number(recallMs.toFixed(1)),
      evidenceCount: recall.items.filter((item) => item.type === "evidence").length,
      beliefCount: recall.items.filter((item) => item.type === "belief").length,
      contestedCount: recall.items.filter((item) => item.standing === "contested").length,
      scopeId: input.scopeId,
    },
  };
  await tick();

  if (sources.length > 0) {
    yield { sources };
    yield {
      evidence: {
        items: sources
          .filter((source) => source.type === "evidence")
          .map((source) => ({
            id: source.id,
            title: source.title,
            integrity: source.integrity,
            contentHash: source.contentHash,
            quoteVerified: false,
            ...(source.sourceUri ? { sourceUri: source.sourceUri } : {}),
          })),
      },
    };
  }

  yield {
    status: {
      stage: "composing",
      message:
        sources.length === 0
          ? "Nothing matched — composing an honest abstention…"
          : "Composing a grounded answer…",
    },
  };
  await tick();

  for (const chunk of chunkText(composed)) {
    yield { content: chunk };
    await tick();
  }

  yield {
    done: {
      requestId,
      mode: "remote",
      ...(sources.length === 0 ? { nothingKnown: true, refused: true } : {}),
      elapsedMs: Number((performance.now() - started).toFixed(1)),
    },
  };
}

function sse(frames: AsyncGenerator<ChatFrame>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const frame of frames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        }
      } catch (error) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              error: {
                code: "stream_failed",
                message: error instanceof Error ? error.message : String(error),
              },
            })}\n\n`,
          ),
        );
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

export async function startRemoteChatServer(): Promise<void> {
  const options = optionsFromEnv();
  const port = Number(process.env.PORT ?? 3030);
  let scopes: RemoteScope[] = [];
  let scopesLoadedAt = 0;
  let verifyCache: { at: number; body: Json } | undefined;

  async function currentScopes(): Promise<RemoteScope[]> {
    if (Date.now() - scopesLoadedAt < 5_000 && scopes.length > 0) return scopes;
    scopes = await loadScopes(options);
    scopesLoadedAt = Date.now();
    return scopes;
  }

  async function verify(scopeId: string): Promise<Json> {
    if (verifyCache && Date.now() - verifyCache.at < 300_000) return verifyCache.body;
    const body = await cortexFetch(options, "/v1/verify", {
      method: "POST",
      body: JSON.stringify({ scopeId }),
    });
    verifyCache = { at: Date.now(), body };
    return body;
  }

  const handler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/health") {
      return json({ ok: true, mode: "remote", cortexUrl: options.cortexUrl, version: REMOTE_CHAT_VERSION });
    }

    if (path === "/" || path === "/index.html") {
      let views: ReturnType<typeof scopeViews> = [];
      try {
        views = scopeViews(await currentScopes());
      } catch {
        // The client retries /api/scopes and shows the connection error.
      }
      const nonce = createChatNonce();
      const html = renderChatHtml({
        nonce,
        version: REMOTE_CHAT_VERSION,
        mode: "remote",
        defaultScopeId: options.defaultScopeId,
        scopes: views,
        presets: REMOTE_PRESETS,
        suggestions: REMOTE_SUGGESTIONS,
      });
      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": chatContentSecurityPolicy(nonce),
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
        },
      });
    }

    if (path === "/favicon.ico") return new Response(null, { status: 204 });

    if (path === "/api/scopes" && req.method === "GET") {
      try {
        const current = await currentScopes();
        return json({
          mode: "remote",
          defaultScopeId: options.defaultScopeId,
          generatedAt: Date.now(),
          sessionPrincipalId: "human:remote-chat",
          scopes: scopeViews(current),
        });
      } catch (error) {
        return errorJson(
          "cortex.unreachable",
          error instanceof Error ? error.message : String(error),
          502,
        );
      }
    }

    if (path === "/api/graph" && req.method === "GET") {
      const scopeId = url.searchParams.get("scope") ?? options.defaultScopeId;
      try {
        const graph = await cortexFetch(options, `/v1/graph?scope=${encodeURIComponent(scopeId)}`);
        const stats = (graph.stats as Json) ?? {};
        const communities = Array.isArray(graph.communities) ? (graph.communities as Json[]) : [];
        const entities = Array.isArray(graph.entities) ? (graph.entities as Json[]) : [];
        let audit: Json = { ok: true, auditEntries: 0, failures: [] };
        try {
          const verified = await verify(scopeId);
          audit = {
            ok: Boolean(verified.ok),
            auditEntries: Number(verified.auditEntries ?? 0),
            evidenceChecked: Number(verified.evidenceChecked ?? 0),
            beliefChecked: Number(verified.beliefChecked ?? 0),
            tombstoneChecked: Number(verified.tombstoneChecked ?? 0),
            headHash: String(verified.headHash ?? ""),
            failures: Array.isArray(verified.failures) ? (verified.failures as unknown[]).slice(0, 5) : [],
          };
        } catch {
          audit = { ok: false, auditEntries: 0, failures: ["verify unavailable"] };
        }
        return json({
          scope: { id: scopeId, name: scopeId, kind: "team" },
          generatedAt: Date.now(),
          stats,
          entities: entities.slice(0, 60).map((entity) => ({
            id: entity.id,
            name: entity.name,
            ...(entity.kind ? { kind: entity.kind } : {}),
          })),
          communities: communities.slice(0, 12).map((community) => ({
            id: community.id,
            label: community.label,
            size: community.size,
            cohesion: community.cohesion,
            entityNames: (community.entityNames as string[] | undefined)?.slice(0, 8) ?? [],
            evidenceIds: (community.evidenceIds as string[] | undefined)?.slice(0, 6) ?? [],
          })),
          contested: Array.isArray(graph.contested)
            ? (graph.contested as Json[]).map((belief) => ({
                id: belief.id,
                claimKey: belief.claimKey,
                content: belief.content,
                standing: belief.standing,
                authorPrincipalId: belief.authorPrincipalId,
              }))
            : [],
          audit,
        });
      } catch (error) {
        return errorJson(
          "graph.unavailable",
          error instanceof Error ? error.message : String(error),
          502,
        );
      }
    }

    if (path === "/api/ask" && req.method === "POST") {
      const body = await readJson(req);
      const query = stringField(body, "query").trim();
      const scopeId = stringField(body, "scopeId", options.defaultScopeId);
      const deep = stringField(body, "mode", "chat") === "deep";
      const asOfValid = timestampField(body, "asOfValid");
      if (!query) return errorJson("ask.empty_query", "query is required", 400);
      let scopeName = scopeId;
      try {
        const current = await currentScopes();
        scopeName = current.find((scope) => scope.id === scopeId)?.name ?? scopeId;
      } catch {
        // Recall below reports the real connectivity error.
      }
      return sse(
        askRemote(options, {
          query,
          scopeId,
          scopeName,
          deep,
          ...(asOfValid !== undefined ? { asOfValid } : {}),
        }),
      );
    }

    if (path.startsWith("/api/evidence/") && req.method === "GET") {
      const evidenceId = decodeURIComponent(path.slice("/api/evidence/".length));
      try {
        const data = await cortexFetch(
          options,
          `/v1/evidence?id=${encodeURIComponent(evidenceId)}`,
        );
        const record = (data.evidence as Json) ?? {};
        const metadata = (record.metadata as Json) ?? {};
        const content = String(record.content ?? "");
        const query = url.searchParams.get("q")?.trim() ?? "";
        const matchedQuote =
          query && content.toLowerCase().includes(query.toLowerCase())
            ? query
            : undefined;
        return json({
          kind: "evidence",
          id: record.id,
          scopeId: record.scopeId,
          title:
            typeof metadata.title === "string" && metadata.title.trim()
              ? metadata.title
              : titleOf(record as unknown as RecallItem),
          content,
          contentHash: record.contentHash,
          ...(record.sourceUri ? { sourceUri: record.sourceUri } : {}),
          sourceClass: record.sourceClass,
          integrity: record.integrity,
          status: record.status,
          recordedAt: record.recordedAt,
          ...(record.validAt !== undefined ? { validAt: record.validAt } : {}),
          quoteVerified: Boolean(matchedQuote),
          ...(record.media ? { media: record.media } : {}),
          quotes: [],
          citingBeliefs: [],
          contestedAlternatives: [],
          ...(matchedQuote ? { matchedQuote } : {}),
        });
      } catch (error) {
        return errorJson(
          "evidence.unavailable",
          error instanceof Error ? error.message : String(error),
          404,
        );
      }
    }

    if (path.startsWith("/api/why/") && req.method === "GET") {
      const beliefId = decodeURIComponent(path.slice("/api/why/".length));
      try {
        const scopeId = url.searchParams.get("scope") ?? options.defaultScopeId;
        const graph = await cortexFetch(
          options,
          `/v1/graph?scope=${encodeURIComponent(scopeId)}&belief_id=${encodeURIComponent(beliefId)}&depth=4`,
        );
        if (!graph.why) return errorJson("why.not_found", `no why() for ${beliefId}`, 404);
        return json({
          kind: "belief",
          belief: { id: beliefId, scopeId, claimKey: beliefId, content: "" },
          why: graph.why,
          depth: 0,
          contested: graph.contested ?? [],
          evidence: {},
        });
      } catch (error) {
        return errorJson(
          "why.unavailable",
          error instanceof Error ? error.message : String(error),
          404,
        );
      }
    }

    if (path === "/api/record" && req.method === "POST") {
      const body = await readJson(req);
      return json(
        await cortexFetch(options, "/v1/record", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    }

    if (path === "/api/assert" && req.method === "POST") {
      const body = await readJson(req);
      return json(
        await cortexFetch(options, "/v1/assert", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    }

    if (path === "/api/forget" && req.method === "POST") {
      const body = await readJson(req);
      return json(
        await cortexFetch(options, "/v1/forget", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    }

    if (path === "/api/reset" && req.method === "POST") {
      return json({ success: true, mode: "remote", note: "remote scope reset disabled" });
    }

    if (path === "/mcp" && req.method === "POST") {
      const body = await req.arrayBuffer();
      const response = await fetch(`${options.cortexUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": req.headers.get("content-type") ?? "application/json",
          accept: req.headers.get("accept") ?? "application/json",
          ...(options.cortexApiKey ? { "x-api-key": options.cortexApiKey } : {}),
        },
        body,
      });
      const headers = new Headers(response.headers);
      headers.set("access-control-allow-origin", "*");
      return new Response(response.body, { status: response.status, headers });
    }

    return errorJson("route.not_found", `no route for ${req.method} ${path}`, 404);
  };

  const server = Bun.serve({
    port,
    fetch: handler,
    idleTimeout: 120,
  });
  console.log(
    `cortex-chat v${REMOTE_CHAT_VERSION} · REMOTE GRAPH · ${options.cortexUrl} · http://localhost:${server.port}`,
  );
  const shutdown = (): void => {
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
