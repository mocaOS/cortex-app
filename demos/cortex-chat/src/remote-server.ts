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
import type { ChatFrame } from "./pi-bridge.ts";
import type { RecallItem } from "@mocaos/cortex-core";
import type { Preset, SuggestedQuestion } from "./ui/presets.ts";
import { runRemoteResearch, type HistoryMessage } from "./researcher.ts";
import { parseChatResolution } from "./resolution.ts";
import { assembleSourceDoc, verbatimSlice, type SourceDocRecord } from "./source-doc.ts";
import {
  ALL_SCOPES,
  ScopeSelectionError,
  isMultiScope,
  parseScopeSelection,
  type ScopeSelection,
} from "./scope-selection.ts";

export const REMOTE_CHAT_VERSION = "2.3.1";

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

export interface RemoteOptions {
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

/**
 * Remote chat options from the environment. `CORTEX_CHAT_DEFAULT_SCOPE` pins a
 * concrete scope; with no pin the chat answers across **all** readable scopes
 * (`"*"`), exactly like the other multi-scope read surfaces. No new env var.
 */
export function remoteOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): RemoteOptions {
  const cortexUrl = (env.CORTEX_CHAT_CORTEX_URL ?? "").trim().replace(/\/+$/u, "");
  if (!cortexUrl) throw new Error("CORTEX_CHAT_CORTEX_URL is required");
  return {
    cortexUrl,
    ...(env.CORTEX_CHAT_CORTEX_API_KEY
      ? { cortexApiKey: env.CORTEX_CHAT_CORTEX_API_KEY }
      : {}),
    defaultScopeId: env.CORTEX_CHAT_DEFAULT_SCOPE?.trim() || ALL_SCOPES,
    env,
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
    const error = new Error(message) as Error & { code?: string; status?: number };
    if (typeof data.code === "string" && data.code.length > 0) error.code = data.code;
    error.status = response.status;
    throw error;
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

/**
 * The `All scopes` (`*`) selector option: an aggregate summary of every scope
 * the chat can read. It stays out of `scopes[]` so a consumer that counts
 * concrete scopes keeps its exact expectations.
 */
function allScopesView(scopes: readonly RemoteScope[]) {
  const counts = {
    evidence: 0,
    beliefs: 0,
    contested: 0,
    retractedEvidence: 0,
    entities: 0,
    relations: 0,
  };
  for (const scope of scopes) {
    counts.evidence += scope.counts.evidence;
    counts.beliefs += scope.counts.beliefs;
    counts.contested += scope.counts.contested;
    counts.retractedEvidence += scope.counts.retractedEvidence;
    counts.entities += scope.counts.entities;
    counts.relations += scope.counts.relations;
  }
  return {
    id: ALL_SCOPES,
    name: "All scopes",
    kind: "all" as const,
    policy: {
      minDistinctPrincipals: 1,
      minDistinctEvidenceRoots: 1,
      requireHumanApproval: false,
    },
    counts,
    policyHint: `All ${scopes.length} scope${scopes.length === 1 ? "" : "s"} · ${counts.evidence.toLocaleString("en-US")} active evidence · ${counts.beliefs.toLocaleString("en-US")} beliefs · ${counts.contested.toLocaleString("en-US")} contested`,
    scopeCount: scopes.length,
  };
}

function titleOf(item: RecallItem): string {
  for (const line of (item.content ?? "").split("\n")) {
    const cleaned = line.replace(/^#+\s*/u, "").replace(/[*_`]/gu, "").trim();
    if (cleaned.length >= 3) return cleaned.slice(0, 96);
  }
  return item.sourceUri?.replace(/^upload:\/\//u, "").slice(0, 96) ?? item.id;
}

/** Project a daemon `/v1/evidence` row onto the shared document assembler. */
function toSourceDocRecord(record: Json): SourceDocRecord {
  const metadata = record.metadata;
  return {
    id: String(record.id ?? ""),
    content: String(record.content ?? ""),
    ...(typeof record.status === "string" ? { status: record.status } : {}),
    ...(typeof record.seq === "number" ? { seq: record.seq } : {}),
    ...(typeof record.recordedAt === "number" ? { recordedAt: record.recordedAt } : {}),
    ...(metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? { metadata: metadata as Record<string, unknown> }
      : {}),
  };
}

/**
 * Conversation history that `/api/ask` accepts. Entries are validated and the
 * list is capped at 12 messages so a stale browser cannot grow the prompt.
 */
function parseHistory(value: unknown): HistoryMessage[] {
  if (!Array.isArray(value)) return [];
  const history: HistoryMessage[] = [];
  for (const entry of value.slice(-12)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Json;
    const role = row.role === "user" || row.role === "assistant" ? row.role : null;
    const content = typeof row.content === "string" ? row.content.trim() : "";
    if (!role || !content) continue;
    history.push({ role, content: content.slice(0, 4_000) });
  }
  return history;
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

/**
 * Build the Web-Standards fetch handler for the remote chat. Exported so unit
 * tests can drive the real handler (including `/api/ask` history parsing)
 * without binding a socket.
 */
export function createRemoteChatHandler(
  options: RemoteOptions,
): (req: Request) => Promise<Response> {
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
      let allScopes: ReturnType<typeof allScopesView> | undefined;
      try {
        const current = await currentScopes();
        views = scopeViews(current);
        allScopes = allScopesView(current);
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
        allScopesSupported: true,
        ...(allScopes ? { allScopes } : {}),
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
          allScopesSupported: true,
          allScopes: allScopesView(current),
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
      const requested = url.searchParams.get("scope") ?? options.defaultScopeId;
      const multiScope = requested === ALL_SCOPES;
      try {
        if (multiScope) {
          // `All scopes`: prefer the daemon's fast multi-scope core subgraph.
          // A daemon without multi-scope graph reads still answers: aggregate
          // the per-scope graph here instead of failing the drawer.
          let graph: Json | undefined;
          try {
            graph = await cortexFetch(options, `/v1/graph/core?scope=${encodeURIComponent(ALL_SCOPES)}`);
          } catch {
            graph = undefined;
          }
          const current = await currentScopes();
          if (graph && (Array.isArray(graph.nodes) || Array.isArray(graph.entities))) {
            const nodes = Array.isArray(graph.nodes)
              ? (graph.nodes as Json[])
              : Array.isArray(graph.entities)
                ? (graph.entities as Json[])
                : [];
            return json({
              scope: { id: ALL_SCOPES, name: "All scopes", kind: "all" },
              generatedAt: Date.now(),
              stats: (graph.stats as Json) ?? {},
              entities: nodes.slice(0, 60).map((entity) => ({
                id: entity.id,
                name: entity.name,
                ...(entity.kind ? { kind: entity.kind } : {}),
                ...(entity.scopeId ? { scopeId: entity.scopeId } : {}),
              })),
              communities: Array.isArray(graph.communities)
                ? (graph.communities as Json[]).slice(0, 12)
                : [],
              contested: Array.isArray(graph.contested) ? (graph.contested as Json[]) : [],
              // No single chain was verified: `ok: null` + `skipped` keeps the
              // drawer honest instead of claiming CHAIN VERIFIED with 0 entries.
              audit: { ok: null, skipped: true, auditEntries: 0, failures: [], multiScope: true },
            });
          }
          const entityById = new Map<string, Json>();
          const communityById = new Map<string, Json>();
          const contested: Json[] = [];
          const stats: Record<string, number> = {};
          for (const scope of current) {
            let scoped: Json;
            try {
              scoped = await cortexFetch(
                options,
                `/v1/graph?scope=${encodeURIComponent(scope.id)}`,
              );
            } catch {
              continue;
            }
            const scopedStats = (scoped.stats as Json) ?? {};
            for (const [key, value] of Object.entries(scopedStats)) {
              if (typeof value === "number" && Number.isFinite(value)) {
                stats[key] = (stats[key] ?? 0) + value;
              }
            }
            for (const entity of Array.isArray(scoped.entities) ? (scoped.entities as Json[]) : []) {
              const id = String(entity.id ?? "");
              if (id && !entityById.has(id)) entityById.set(id, { ...entity, scopeId: scope.id });
            }
            for (const community of Array.isArray(scoped.communities)
              ? (scoped.communities as Json[])
              : []) {
              const id = String(community.id ?? "");
              if (id && !communityById.has(id)) {
                communityById.set(id, { ...community, scopeId: scope.id });
              }
            }
            for (const belief of Array.isArray(scoped.contested)
              ? (scoped.contested as Json[])
              : []) {
              contested.push({ ...belief, scopeId: scope.id });
            }
          }
          return json({
            scope: { id: ALL_SCOPES, name: "All scopes", kind: "all" },
            generatedAt: Date.now(),
            stats,
            entities: [...entityById.values()].slice(0, 60),
            communities: [...communityById.values()].slice(0, 12),
            contested,
            // No single chain was verified: `ok: null` + `skipped` keeps the
              // drawer honest instead of claiming CHAIN VERIFIED with 0 entries.
              audit: { ok: null, skipped: true, auditEntries: 0, failures: [], multiScope: true },
          });
        }
        const graph = await cortexFetch(options, `/v1/graph?scope=${encodeURIComponent(requested)}`);
        const stats = (graph.stats as Json) ?? {};
        const communities = Array.isArray(graph.communities) ? (graph.communities as Json[]) : [];
        const entities = Array.isArray(graph.entities) ? (graph.entities as Json[]) : [];
        let audit: Json = { ok: true, auditEntries: 0, failures: [] };
        try {
          const verified = await verify(requested);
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
          scope: { id: requested, name: requested, kind: "team" },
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
                scopeId: requested,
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
      const deep = stringField(body, "mode", "chat") === "deep";
      const asOfValid = timestampField(body, "asOfValid");
      const asOfRecorded = timestampField(body, "asOfRecorded");
      const rawK = body.k ?? body.limit;
      const kField =
        typeof rawK === "number" && Number.isFinite(rawK) && rawK > 0
          ? Math.trunc(rawK)
          : typeof rawK === "string" && Number(rawK) > 0
            ? Math.trunc(Number(rawK))
            : undefined;
      const rawMaxTokens = body.maxTokens ?? body.max_tokens;
      const maxTokensField =
        typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0
          ? Math.trunc(rawMaxTokens)
          : typeof rawMaxTokens === "string" && Number(rawMaxTokens) > 0
            ? Math.trunc(Number(rawMaxTokens))
            : undefined;
      let resolution;
      try {
        resolution = parseChatResolution(body["resolution"]);
      } catch (error) {
        return errorJson(
          "ask.invalid_resolution",
          error instanceof Error ? error.message : "invalid resolution",
          400,
        );
      }
      if (!query) return errorJson("ask.empty_query", "query is required", 400);
      let selection: ScopeSelection;
      try {
        selection = parseScopeSelection(body, options.defaultScopeId);
      } catch (error) {
        if (error instanceof ScopeSelectionError) {
          return errorJson(error.code, error.message, 400);
        }
        throw error;
      }
      let current: RemoteScope[] = [];
      try {
        current = await currentScopes();
      } catch {
        // Recall below reports the real connectivity error.
      }
      const scopeLabel = (scopeId: string): string =>
        current.find((scope) => scope.id === scopeId)?.name ?? scopeId;
      const federated = isMultiScope(selection);
      const scopeName = selection.scopeId === ALL_SCOPES
        ? "All scopes"
        : selection.scopeIds
          ? selection.scopeIds.map(scopeLabel).join(" · ") || "All scopes"
          : scopeLabel(selection.scopeId as string);
      const history = parseHistory(body.history);
      return sse(
        runRemoteResearch({
          cortexUrl: options.cortexUrl,
          ...(options.cortexApiKey ? { cortexApiKey: options.cortexApiKey } : {}),
          scopeId: federated ? ALL_SCOPES : (selection.scopeId as string),
          ...(selection.scopeIds ? { scopeIds: selection.scopeIds } : {}),
          scopeName,
          query,
          mode: deep ? "deep" : "chat",
          history,
          ...(asOfValid !== undefined ? { asOfValid } : {}),
          ...(asOfRecorded !== undefined ? { asOfRecorded } : {}),
          ...(resolution !== undefined ? { resolution } : {}),
          ...(kField !== undefined ? { k: kField } : {}),
          ...(maxTokensField !== undefined ? { maxTokens: maxTokensField } : {}),
          env: options.env,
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
        const matchedQuote = verbatimSlice(content, query);
        // The cited chunk is one row; the source document is all of its
        // siblings. Fetch them so the inspector can render the full text and
        // scroll to the referenced passage instead of showing one excerpt.
        // Reading order comes from `metadata.chunkIndex` (when the ingester
        // recorded it), falling back to `seq` / `recordedAt`.
        let records: Json[] = [record];
        const sourceUri = typeof record.sourceUri === "string" ? record.sourceUri : "";
        const scopeId = typeof record.scopeId === "string" ? record.scopeId : "";
        if (sourceUri && scopeId) {
          try {
            const bySource = await cortexFetch(
              options,
              `/v1/evidence/by-source?scope=${encodeURIComponent(scopeId)}&sourceUri=${encodeURIComponent(sourceUri)}&limit=500`,
            );
            const items = Array.isArray(bySource.items) ? (bySource.items as Json[]) : [];
            if (items.length > 0) records = [...items, record];
          } catch {
            // Graceful fallback: a single-chunk document still renders.
            records = [record];
          }
        }
        const doc = assembleSourceDoc(
          records.map(toSourceDocRecord).filter((item) => item.id.length > 0),
          toSourceDocRecord(record),
        );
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
          ...(!record.media && record.status !== "active" && metadata.media === true
            ? { mediaShredded: true }
            : {}),
          quotes: [],
          citingBeliefs: [],
          contestedAlternatives: [],
          ...(matchedQuote ? { matchedQuote } : {}),
          chunks: doc.chunks,
          fullContent: doc.fullContent,
          matchedChunkId: doc.matchedChunkId,
          matchedChunkIndex: doc.matchedChunkIndex,
          chunkCount: doc.chunkCount,
          matchedContent: doc.matchedContent,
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
        const requested = url.searchParams.get("scope");
        // A multi-scope answer cites beliefs from different scopes. The client
        // passes the source's own scopeId; a wildcard/omitted scope searches
        // every readable scope and resolves the belief's real owner.
        let candidates: string[];
        if (requested && requested !== ALL_SCOPES) {
          candidates = [requested];
        } else {
          let current: RemoteScope[] = [];
          try {
            current = await currentScopes();
          } catch {
            current = [];
          }
          candidates = current.map((scope) => scope.id);
          if (candidates.length === 0 && options.defaultScopeId !== ALL_SCOPES) {
            candidates = [options.defaultScopeId];
          }
        }
        let resolvedScopeId = candidates[0] ?? options.defaultScopeId;
        let graph: Json | undefined;
        for (const candidate of candidates) {
          const next = await cortexFetch(
            options,
            `/v1/graph?scope=${encodeURIComponent(candidate)}&belief_id=${encodeURIComponent(beliefId)}&depth=4`,
          );
          if (next.why) {
            graph = next;
            resolvedScopeId = candidate;
            break;
          }
        }
        if (!graph?.why) return errorJson("why.not_found", `no why() for ${beliefId}`, 404);
        const scopeId = resolvedScopeId;
        // Hydrate the evidence the why() tree points at, exactly like the local
        // server's collectEvidenceNodes: the client renders titles, source URIs
        // and quote text from this map. Bounded so a deep tree cannot fan out
        // into an unbounded number of daemon calls.
        const evidenceIds: string[] = [];
        const seenEvidence = new Set<string>();
        const collectEvidenceIds = (node: unknown): void => {
          if (!node || typeof node !== "object" || evidenceIds.length >= 16) return;
          const derived = (node as Json).derivedFrom;
          if (!Array.isArray(derived)) return;
          for (const edge of derived) {
            if (!edge || typeof edge !== "object") continue;
            const row = edge as Json;
            if (
              row.parentType === "evidence" &&
              typeof row.parentId === "string" &&
              row.parentId &&
              !seenEvidence.has(row.parentId)
            ) {
              seenEvidence.add(row.parentId);
              evidenceIds.push(row.parentId);
              if (evidenceIds.length >= 16) return;
            }
            if (row.node) collectEvidenceIds(row.node);
          }
        };
        collectEvidenceIds(graph.why);
        const settled = await Promise.allSettled(
          evidenceIds.map((id) => cortexFetch(options, `/v1/evidence?id=${encodeURIComponent(id)}`)),
        );
        const evidence: Record<
          string,
          { content: string; title: string; sourceUri?: string; contentHash: string }
        > = {};
        settled.forEach((result, position) => {
          if (result.status !== "fulfilled") return;
          const id = evidenceIds[position];
          if (!id) return;
          const record = (result.value.evidence as Json) ?? {};
          const metadata = (record.metadata as Json) ?? {};
          evidence[id] = {
            content: String(record.content ?? ""),
            title:
              typeof metadata.title === "string" && metadata.title.trim()
                ? metadata.title
                : titleOf(record as unknown as RecallItem),
            contentHash: String(record.contentHash ?? ""),
            ...(typeof record.sourceUri === "string" ? { sourceUri: record.sourceUri } : {}),
          };
        });
        return json({
          kind: "belief",
          belief: { id: beliefId, scopeId, claimKey: beliefId, content: "" },
          why: graph.why,
          depth: 0,
          contested: graph.contested ?? [],
          evidence,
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
      const writeScope = body.scopeId ?? body.scope_id;
      if (writeScope === ALL_SCOPES || body.scopeIds !== undefined || body.scope_ids !== undefined) {
        return errorJson(
          "invalid_request",
          'writes must target exactly one concrete scope; scopeId "*" is read-only',
          400,
        );
      }
      return json(
        await cortexFetch(options, "/v1/record", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    }

    if (path === "/api/assert" && req.method === "POST") {
      const body = await readJson(req);
      const writeScope = body.scopeId ?? body.scope_id;
      if (writeScope === ALL_SCOPES || body.scopeIds !== undefined || body.scope_ids !== undefined) {
        return errorJson(
          "invalid_request",
          'writes must target exactly one concrete scope; scopeId "*" is read-only',
          400,
        );
      }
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

  return handler;
}

export async function startRemoteChatServer(): Promise<void> {
  const options = remoteOptionsFromEnv();
  const port = Number(process.env.PORT ?? 3030);
  const handler = createRemoteChatHandler(options);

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
