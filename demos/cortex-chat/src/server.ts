/**
 * Zero-build Cortex Chat server (Web Standards `Request`/`Response`).
 *
 * `createChatApp()` returns a portable fetch handler with the seeded graph
 * already installed; `bun run src/server.ts` mounts it on `PORT || 3030`.
 *
 * Routes
 *  GET  /                     OKLCh SPA (dark-first, light fallback)
 *  GET  /api/scopes           scopes + live counts + model mode
 *  GET  /api/evidence/:id     full evidence, quotes, citing beliefs, media
 *  GET  /api/why/:beliefId    recursive why() tree + contested alternatives
 *  GET  /api/graph?scope=…    entities, communities, contested, audit chain
 *  POST /api/ask              SSE answer stream
 *  POST /api/record           record signed evidence (EvidenceDrawer)
 *  POST /api/assert           assert a quote-verified belief
 *  POST /api/forget           cascade + crypto-shred (ForgetButton)
 *  POST /api/reset            reseed the demo graph
 *  POST /mcp                  Cortex MCP server on the same origin
 */

import { createHash, randomBytes } from "node:crypto";

import {
  CortexEngine,
  CortexError,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  type RecallResponse,
  type WhyNode,
} from "@mocaos/cortex-core";
import {
  askStream,
  resolveChatMode,
  type ChatMode,
  type SourceRef,
} from "./pi-bridge.ts";
import {
  seedInstitutionalGraph,
  EXEC_SCOPE,
  TEAM_SCOPE,
  type ChatSeed,
} from "./seed.ts";
import { renderChatHtml, chatContentSecurityPolicy, createChatNonce } from "./ui/html.ts";
import { parseChatResolution } from "./resolution.ts";
import { assembleSourceDoc, verbatimSlice } from "./source-doc.ts";
import type { SourceDocChunk } from "./source-doc.ts";
import {
  ALL_SCOPES,
  ScopeSelectionError,
  isMultiScope,
  parseScopeSelection,
  type ScopeSelection,
} from "./scope-selection.ts";

export type { SourceDocAssembly, SourceDocChunk } from "./source-doc.ts";
// Preserve the helpers' original import surface for downstream demo consumers.
export { assembleSourceDoc, chunkOrdinal, verbatimSlice } from "./source-doc.ts";

export const CHAT_VERSION = "2.3.0";
export const DEFAULT_PORT = 3030;

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  });
}

function errorJson(code: string, message: string, status = 400, details?: unknown): Response {
  return json({ error: { code, message, ...(details !== undefined ? { details } : {}) } }, status);
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  if (text.length > 2_000_000) throw new Error("request body too large");
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, key: string, fallback = ""): string {
  const value = body[key];
  return typeof value === "string" ? value : fallback;
}

/**
 * R5: mutations stay strictly single-scope. A wildcard `"*"` or any plural
 * `scopeIds` on a write is `400 invalid_request`, never a guess.
 */
function singleScopeWrite(
  body: Record<string, unknown>,
  fallback: string,
): { scopeId: string } | { error: Response } {
  const plural = body["scopeIds"] ?? body["scope_ids"] ?? body["scopes"];
  if (plural !== undefined && plural !== null) {
    return {
      error: errorJson(
        "invalid_request",
        "writes must target exactly one concrete scope; scopeIds is read-only",
        400,
      ),
    };
  }
  const scopeId = stringField(body, "scopeId", stringField(body, "scope_id", fallback));
  if (scopeId === ALL_SCOPES) {
    return {
      error: errorJson(
        "invalid_request",
        'scopeId "*" is read-only; writes must target one concrete scope',
        400,
      ),
    };
  }
  return { scopeId };
}

/** Accept either an ISO date string or epoch milliseconds for bi-temporal asks. */
function timestampField(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function positiveIntField(body: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = body[key];
    const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(1, Math.trunc(parsed));
  }
  return undefined;
}

const MEDIA_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_MEDIA_BASE64 = 1_800_000;

export interface RecordedMedia {
  mimeType: string;
  dataBase64: string;
  caption?: string;
  sha256: string;
}

/** Parse and validate an `image/png|jpeg|webp` evidence payload. */
function parseMedia(body: Record<string, unknown>): RecordedMedia | undefined {
  const raw = body.media;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("media must be an object");
  }
  const media = raw as Record<string, unknown>;
  const mimeType = stringField(media, "mimeType").trim().toLowerCase();
  if (!MEDIA_MIME_TYPES.has(mimeType)) {
    throw new Error("media.mimeType must be image/png, image/jpeg or image/webp");
  }
  const dataBase64 = stringField(media, "dataBase64").trim();
  if (dataBase64.length === 0 || dataBase64.length > MAX_MEDIA_BASE64) {
    throw new Error("media.dataBase64 is missing or too large");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(dataBase64)) {
    throw new Error("media.dataBase64 is not valid base64");
  }
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length === 0) throw new Error("media.dataBase64 decodes to zero bytes");
  const caption = stringField(media, "caption").trim().slice(0, 500);
  return {
    mimeType,
    dataBase64,
    ...(caption ? { caption } : {}),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function scopeCounts(engine: CortexEngine, scopeId: string) {
  const evidence = engine.listEvidence(scopeId);
  const beliefs = engine.listBeliefs(scopeId);
  const contested = beliefs.filter((belief) => belief.standing === "contested");
  return {
    evidence: evidence.length,
    beliefs: beliefs.length,
    contested: contested.length,
    retractedEvidence: engine.listEvidence(scopeId, true).length - evidence.length,
  };
}

export interface ScopesPayload {
  mode: ChatMode;
  defaultScopeId: string;
  generatedAt: number;
  sessionPrincipalId: string;
  /** The selector offers `All scopes` (`*`) as its first option. */
  allScopesSupported: boolean;
  /**
   * Aggregate summary behind the `All scopes` option. Kept OUT of `scopes` so
   * existing scope-list expectations stay byte-identical.
   */
  allScopes: {
    id: typeof ALL_SCOPES;
    name: string;
    kind: "all";
    policy: {
      minDistinctPrincipals: number;
      minDistinctEvidenceRoots: number;
      requireHumanApproval: boolean;
    };
    counts: ReturnType<typeof scopeCounts>;
    policyHint: string;
    scopeCount: number;
  };
  scopes: Array<{
    id: string;
    name: string;
    kind: string;
    policy: {
      minDistinctPrincipals: number;
      minDistinctEvidenceRoots: number;
      requireHumanApproval: boolean;
    };
    counts: ReturnType<typeof scopeCounts>;
    policyHint: string;
  }>;
  demo: ChatSeed["handles"];
}

/** Aggregate counts behind the `All scopes` selector option. */
export function allScopesSummary(
  engine: CortexEngine,
  scopes: ReadonlyArray<{ id: string; name?: string }> = engine.listScopes(),
) {
  const counts = {
    evidence: 0,
    beliefs: 0,
    contested: 0,
    retractedEvidence: 0,
  };
  for (const scope of scopes) {
    const next = scopeCounts(engine, scope.id);
    counts.evidence += next.evidence;
    counts.beliefs += next.beliefs;
    counts.contested += next.contested;
    counts.retractedEvidence += next.retractedEvidence;
  }
  const scopeCount = scopes.length;
  return {
    id: ALL_SCOPES as typeof ALL_SCOPES,
    name: "All scopes",
    kind: "all" as const,
    policy: {
      minDistinctPrincipals: 1,
      minDistinctEvidenceRoots: 1,
      requireHumanApproval: false,
    },
    counts,
    policyHint: `All ${scopeCount} scope${scopeCount === 1 ? "" : "s"} · ${counts.evidence.toLocaleString("en-US")} active evidence · ${counts.beliefs.toLocaleString("en-US")} beliefs · ${counts.contested.toLocaleString("en-US")} contested`,
    scopeCount,
  };
}

function scopeHint(scope: { kind: string; id: string }): string {
  if (scope.kind === "org") {
    return "Org scope · human approval required · beliefs surface corroborated at most";
  }
  if (scope.kind === "team") {
    return "Team scope · 3 distinct principals or 2 evidence roots to accept";
  }
  return "Private scope · single principal";
}

export function buildScopesPayload(
  engine: CortexEngine,
  seed: ChatSeed,
  mode: ChatMode,
): ScopesPayload {
  const order = [TEAM_SCOPE, EXEC_SCOPE];
  const scopes = [...engine.listScopes()].sort((a, b) => {
    const ai = order.indexOf(a.id);
    const bi = order.indexOf(b.id);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.name.localeCompare(b.name);
  });
  return {
    mode,
    // Reads default to All scopes (`*`); writes still name one concrete scope.
    defaultScopeId: ALL_SCOPES,
    generatedAt: Date.now(),
    sessionPrincipalId: seed.sessionPrincipalId,
    allScopesSupported: true,
    allScopes: allScopesSummary(engine, scopes),
    scopes: scopes.map((scope) => ({
      id: scope.id,
      name: scope.name,
      kind: scope.kind,
      policy: {
        minDistinctPrincipals: scope.minDistinctPrincipals,
        minDistinctEvidenceRoots: scope.minDistinctEvidenceRoots,
        requireHumanApproval: scope.requireHumanApproval,
      },
      counts: scopeCounts(engine, scope.id),
      policyHint: scopeHint(scope),
    })),
    demo: seed.handles,
  };
}

// ---------------------------------------------------------------------------
// Evidence / why inspection
// ---------------------------------------------------------------------------

function collectParentIds(node: WhyNode | undefined, out = new Set<string>()): Set<string> {
  if (!node) return out;
  for (const edge of node.derivedFrom) {
    out.add(edge.parentId);
    if (edge.node) collectParentIds(edge.node, out);
  }
  return out;
}

function beliefsCitingEvidence(engine: CortexEngine, evidenceId: string): BeliefRecord[] {
  const record = engine.getEvidence(evidenceId);
  if (!record) return [];
  const scope = engine.getScope(record.scopeId);
  if (!scope) return [];
  const citing: BeliefRecord[] = [];
  for (const belief of engine.listBeliefs(scope.id)) {
    const inspection = engine.graphInspect(scope.id, { beliefId: belief.id, depth: 4 });
    if (collectParentIds(inspection.why).has(evidenceId)) citing.push(belief);
  }
  return citing;
}

const STANDING_RANK: Record<string, number> = {
  retracted: 0,
  proposed: 1,
  corroborated: 2,
  contested: 2,
  accepted: 3,
  superseded: 0,
};

function strongestStanding(beliefs: BeliefRecord[]): string | undefined {
  let best: string | undefined;
  let rank = -1;
  for (const belief of beliefs) {
    const value = STANDING_RANK[belief.standing] ?? 0;
    if (value > rank) {
      rank = value;
      best = belief.standing;
    }
  }
  return best;
}

function titleOfEvidence(record: EvidenceRecord): string {
  const title = record.metadata?.title;
  if (typeof title === "string" && title.trim()) return title;
  return (record.content ?? "").split("\n")[0]?.slice(0, 90) ?? "Evidence";
}

function matchesQuote(content: string, quote: string): boolean {
  return content.includes(quote.trim());
}

export interface EvidenceDetail {
  kind: "evidence";
  id: string;
  scopeId: string;
  title: string;
  content: string;
  contentHash: string;
  sourceUri?: string;
  sourceClass: string;
  integrity: string;
  status: string;
  recordedAt: number;
  validAt?: number;
  quoteVerified: boolean;
  media?: {
    mimeType: string;
    dataBase64: string;
    caption?: string;
    sha256: string;
  };
  /** True when the record once carried an image that was crypto-shredded. */
  mediaShredded?: boolean;
  quotes: Array<{ beliefId: string; claimKey: string; quote: string; verified: boolean }>;
  standing?: string;
  citingBeliefs: Array<{ id: string; claimKey: string; standing: string; content: string; authorPrincipalId: string }>;
  contestedAlternatives: Array<{ beliefId: string; content: string; standing: string; authorPrincipalId: string }>;
  matchedQuote?: string;
  /** Full source document behind the cited chunk, in reading order. */
  chunks: SourceDocChunk[];
  fullContent: string;
  matchedChunkId: string;
  matchedChunkIndex: number;
  chunkCount: number;
  matchedContent: string;
}

export function inspectEvidence(
  engine: CortexEngine,
  evidenceId: string,
  query = "",
): EvidenceDetail | undefined {
  const record = engine.getEvidence(evidenceId);
  if (!record) return undefined;
  const content = record.content ?? "";
  const citing = beliefsCitingEvidence(engine, evidenceId);
  const quotes: EvidenceDetail["quotes"] = [];
  for (const belief of citing) {
    const declared = belief.metadata?.quotes;
    if (!Array.isArray(declared)) continue;
    for (const quote of declared) {
      if (typeof quote !== "string") continue;
      quotes.push({
        beliefId: belief.id,
        claimKey: belief.claimKey,
        quote,
        verified: matchesQuote(content, quote),
      });
    }
  }
  const alternatives = new Map<string, EvidenceDetail["contestedAlternatives"][number]>();
  const scopeBeliefs = engine.listBeliefs(record.scopeId);
  for (const belief of citing) {
    for (const other of scopeBeliefs) {
      if (other.claimKey !== belief.claimKey) continue;
      if (other.normalizedContent === belief.normalizedContent) continue;
      alternatives.set(other.id, {
        beliefId: other.id,
        content: other.content,
        standing: other.standing,
        authorPrincipalId: other.authorPrincipalId,
      });
    }
  }
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/u)
    .filter((token) => token.length >= 4);
  const verbatim = verbatimSlice(content, query);
  const matched =
    verbatim ??
    content
      .split(/(?<=[.!?])\s+|\n{2,}/u)
      .map((sentence) => sentence.replace(/\s+/gu, " ").trim())
      .filter((sentence) => sentence.length > 20)
      .find((sentence) =>
        tokens.some((token) => sentence.toLowerCase().includes(token)),
      );

  // Reassemble the whole source document so the inspector can render the full
  // text and highlight the cited chunk — never a single ±260-char excerpt.
  let sourceChunks: EvidenceRecord[] = [];
  if (record.sourceUri) {
    try {
      sourceChunks = engine.listEvidenceBySource(record.scopeId, record.sourceUri, 500);
    } catch {
      sourceChunks = [];
    }
  }
  const doc = assembleSourceDoc(
    sourceChunks.length > 0 ? sourceChunks : [record],
    record,
  );
  const hadMedia = record.metadata?.media === true;

  return {
    kind: "evidence",
    id: record.id,
    scopeId: record.scopeId,
    title: titleOfEvidence(record),
    content,
    contentHash: record.contentHash,
    ...(record.sourceUri ? { sourceUri: record.sourceUri } : {}),
    sourceClass: record.sourceClass,
    integrity: record.integrity,
    status: record.status,
    recordedAt: record.recordedAt,
    ...(record.validAt !== undefined ? { validAt: record.validAt } : {}),
    quoteVerified: quotes.some((quote) => quote.verified),
    ...(record.media
      ? {
          media: {
            mimeType: record.media.mimeType,
            dataBase64: record.media.dataBase64 ?? "",
            ...(record.media.caption ? { caption: record.media.caption } : {}),
            sha256:
              record.media.sha256 ??
              createHash("sha256")
                .update(Buffer.from(record.media.dataBase64 ?? "", "base64"))
                .digest("hex"),
          },
        }
      : {}),
    ...(!record.media && record.status !== "active" && hadMedia ? { mediaShredded: true } : {}),
    quotes,
    ...(strongestStanding(citing) ? { standing: strongestStanding(citing) } : {}),
    citingBeliefs: citing.map((belief) => ({
      id: belief.id,
      claimKey: belief.claimKey,
      standing: belief.standing,
      content: belief.content,
      authorPrincipalId: belief.authorPrincipalId,
    })),
    contestedAlternatives: [...alternatives.values()],
    ...(matched ? { matchedQuote: matched } : {}),
    chunks: doc.chunks,
    fullContent: doc.fullContent,
    matchedChunkId: doc.matchedChunkId,
    matchedChunkIndex: doc.matchedChunkIndex,
    chunkCount: doc.chunkCount,
    matchedContent: doc.matchedContent,
  };
}

export interface WhyDetail {
  kind: "belief";
  belief: {
    id: string;
    scopeId: string;
    claimKey: string;
    content: string;
    standing: string;
    integrity: string;
    kind_: string;
    authorPrincipalId: string;
    recordedAt: number;
    validAt?: number;
    invalidAt?: number;
    citations: Array<{ evidenceId: string; quote?: string; quoteVerified: boolean; content: string; title: string }>;
  };
  why: WhyNode;
  depth: number;
  contested: Array<{
    id: string;
    claimKey: string;
    content: string;
    standing: string;
    authorPrincipalId: string;
  }>;
  evidence: Record<string, { content: string; title: string; sourceUri?: string; contentHash: string }>;
}

function whyDepth(node: WhyNode | undefined, depth = 1): number {
  if (!node) return 0;
  let best = depth;
  for (const edge of node.derivedFrom) {
    if (edge.node) best = Math.max(best, whyDepth(edge.node, depth + 1));
  }
  return best;
}

function collectEvidenceNodes(
  node: WhyNode | undefined,
  engine: CortexEngine,
  out: Map<string, { content: string; title: string; sourceUri?: string; contentHash: string }>,
): void {
  if (!node) return;
  for (const edge of node.derivedFrom) {
    if (edge.parentType === "evidence" && !out.has(edge.parentId)) {
      const record = engine.getEvidence(edge.parentId);
      if (record) {
        out.set(edge.parentId, {
          content: record.content ?? "",
          title: titleOfEvidence(record),
          contentHash: record.contentHash,
          ...(record.sourceUri ? { sourceUri: record.sourceUri } : {}),
        });
      }
    }
    if (edge.node) collectEvidenceNodes(edge.node, engine, out);
  }
}

export function inspectWhy(engine: CortexEngine, beliefId: string): WhyDetail | undefined {
  const belief = engine.getBelief(beliefId);
  if (!belief) return undefined;
  const inspection = engine.graphInspect(belief.scopeId, { beliefId, depth: 4 });
  if (!inspection.why) return undefined;
  const evidence = new Map<string, WhyDetail["evidence"][string]>();
  collectEvidenceNodes(inspection.why, engine, evidence);
  const citations = inspection.why.derivedFrom
    .filter((edge) => edge.parentType === "evidence")
    .map((edge) => {
      const record = engine.getEvidence(edge.parentId);
      const quotes = Array.isArray(belief.metadata?.quotes)
        ? (belief.metadata?.quotes as unknown[]).filter((quote): quote is string => typeof quote === "string")
        : [];
      const verified =
        quotes.length > 0 && typeof record?.content === "string"
          ? quotes.every((quote) => record.content!.includes(quote.trim()))
          : false;
      return {
        evidenceId: edge.parentId,
        ...(typeof record?.content === "string"
          ? (() => {
              const match = quotes.find((quote) => record.content!.includes(quote.trim()));
              return match ? { quote: match } : {};
            })()
          : {}),
        quoteVerified: verified,
        content: record?.content ?? "",
        title: record ? titleOfEvidence(record) : "Evidence",
      };
    });
  return {
    kind: "belief",
    belief: {
      id: belief.id,
      scopeId: belief.scopeId,
      claimKey: belief.claimKey,
      content: belief.content,
      standing: belief.standing,
      integrity: belief.integrity,
      kind_: belief.kind,
      authorPrincipalId: belief.authorPrincipalId,
      recordedAt: belief.recordedAt,
      ...(belief.validAt !== undefined ? { validAt: belief.validAt } : {}),
      ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
      citations,
    },
    why: inspection.why,
    depth: whyDepth(inspection.why),
    contested: inspection.contested.map((candidate) => ({
      id: candidate.id,
      claimKey: candidate.claimKey,
      content: candidate.content,
      standing: candidate.standing,
      authorPrincipalId: candidate.authorPrincipalId,
    })),
    evidence: Object.fromEntries(evidence),
  };
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export interface ChatAppOptions {
  engine?: CortexEngine;
  now?: () => number;
  env?: Record<string, string | undefined>;
  seed?: boolean;
}

export interface ChatApp {
  handler: (req: Request) => Promise<Response>;
  engine: CortexEngine;
  seed: ChatSeed;
  ready: Promise<ChatSeed>;
  mode: ChatMode;
  sessionPrincipal: PrincipalKeypair;
  reset: () => Promise<ChatSeed>;
  close: () => void;
}

export async function createChatApp(options: ChatAppOptions = {}): Promise<ChatApp> {
  const env = options.env ?? process.env;
  const mode = resolveChatMode(env);
  let ownsEngine = !options.engine;
  const engine: CortexEngine =
    options.engine ??
    new CortexEngine({
      dbPath: ":memory:",
      ...(options.now ? { now: options.now } : {}),
    });

  let seed: ChatSeed | undefined;
  let sessionPrincipal: PrincipalKeypair | undefined;
  let activeReplacement: ChatApp | undefined;

  const resolveSession = (next: ChatSeed): PrincipalKeypair => {
    const principal = engine.getPrincipal(next.sessionPrincipalId);
    if (!principal) throw new Error(`chat: session principal ${next.sessionPrincipalId} missing`);
    return principal;
  };

  // Seed in the background so the HTTP port binds immediately; the first
  // request awaits `ready`, which is where the ~100 ms Ed25519+SQLite seeding
  // happens. No bundler, no migrations, no external service.
  let resolveReady: (value: ChatSeed) => void = () => {};
  let rejectReady: (reason: unknown) => void = () => {};
  let ready: Promise<ChatSeed> = new Promise<ChatSeed>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const startSeed = (target: CortexEngine): void => {
    seedInstitutionalGraph(target).then(
      (next) => {
        seed = next;
        sessionPrincipal = resolveSession(next);
        resolveReady(next);
      },
      (error) => rejectReady(error),
    );
  };
  startSeed(engine);

  const app: ChatApp = {
    get engine() {
      return activeReplacement ? activeReplacement.engine : engine;
    },
    get seed() {
      if (activeReplacement) return activeReplacement.seed;
      if (!seed) throw new Error("chat: seed is not ready yet — await app.ready");
      return seed;
    },
    get ready() {
      return ready;
    },
    get mode() {
      return mode;
    },
    get sessionPrincipal() {
      if (activeReplacement) return activeReplacement.sessionPrincipal;
      if (!sessionPrincipal) throw new Error("chat: session principal is not ready yet");
      return sessionPrincipal;
    },
    handler: async (req: Request): Promise<Response> => {
      try {
        return await route(req);
      } catch (error) {
        if (error instanceof CortexError) {
          return errorJson(error.code, error.message.replace(/^[a-z_.]+:\s*/u, ""), 400, error.details);
        }
        const message = error instanceof Error ? error.message : String(error);
        return errorJson("internal_error", message, 500);
      }
    },
    reset: async () => {
      // A tombstone blocks re-recording the same content, so a clean demo
      // reset always means a fresh in-memory engine behind a replacement app.
      const replacement = await createChatApp({ ...options, engine: undefined });
      const nextSeed = await replacement.ready;
      const previousReplacement = activeReplacement;
      activeReplacement = replacement;
      if (previousReplacement) {
        previousReplacement.close();
      } else if (ownsEngine) {
        try {
          engine.close();
        } catch {
          // The old engine is best-effort; the demo must reset regardless.
        }
      }
      seed = nextSeed;
      sessionPrincipal = replacement.sessionPrincipal;
      ready = Promise.resolve(nextSeed);
      return nextSeed;
    },
    close: () => {
      if (ownsEngine) engine.close();
      activeReplacement?.close();
    },
  };

  const route = async (req: Request): Promise<Response> => {
    if (activeReplacement) return activeReplacement.handler(req);
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          allow: "GET, HEAD, POST, OPTIONS",
          "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
          "access-control-allow-headers": "content-type, mcp-method, mcp-name, mcp-protocol-version",
        },
      });
    }

    // Health and the document shell do not need the graph: the port answers
    // immediately while the ~100 ms Ed25519+SQLite seed finishes in the
    // background, and the client fetches /api/scopes on load.
    if (path === "/api/health" && method === "GET") {
      return json({
        ok: true,
        ready: Boolean(seed),
        mode,
        version: CHAT_VERSION,
        scopes: seed ? seed.scopes.length : 0,
      });
    }

    if ((path === "/" || path === "/index.html") && (method === "GET" || method === "HEAD")) {
      const nonce = createChatNonce();
      const payload = seed ? buildScopesPayload(engine, seed, mode) : undefined;
      const scopeViews = payload
        ? payload.scopes
        : [
            {
              id: TEAM_SCOPE,
              name: "Acme Engineering",
              kind: "team",
              policy: {
                minDistinctPrincipals: 3,
                minDistinctEvidenceRoots: 2,
                requireHumanApproval: false,
              },
              counts: { evidence: 0, beliefs: 0, contested: 0 },
              policyHint: "Team scope · seeding…",
            },
          ];
      const html = renderChatHtml({
        nonce,
        version: CHAT_VERSION,
        mode,
        defaultScopeId: ALL_SCOPES,
        scopes: scopeViews,
        allScopesSupported: true,
        ...(payload ? { allScopes: payload.allScopes } : {}),
      });
      return new Response(method === "HEAD" ? null : html, {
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

    if (path === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }

    await ready;
    const currentSeed = seed as ChatSeed;
    const currentEngine = engine;
    const currentPrincipal = sessionPrincipal as PrincipalKeypair;

    if (path === "/api/scopes" && method === "GET") {
      return json(buildScopesPayload(currentEngine, currentSeed, mode));
    }

    if (path === "/api/graph" && method === "GET") {
      const requested = url.searchParams.get("scope") ?? TEAM_SCOPE;
      const audit = currentEngine.verifyAuditChain();
      const auditView = {
        ok: audit.ok,
        auditEntries: audit.auditEntries,
        evidenceChecked: audit.evidenceChecked,
        beliefChecked: audit.beliefChecked,
        tombstoneChecked: audit.tombstoneChecked,
        headHash: audit.headHash,
        failures: audit.failures.slice(0, 5),
      };
      if (requested === ALL_SCOPES) {
        // `All scopes`: merge every store scope's graph view. No cross-scope
        // edges are invented; each row keeps its owning scopeId.
        const allScopes = currentEngine.listScopes();
        const entityById = new Map<string, { id: string; name: string; kind?: string; scopeId: string }>();
        const communityById = new Map<string, Record<string, unknown>>();
        const contested: Array<Record<string, unknown>> = [];
        const stats: Record<string, number> = {};
        for (const scope of allScopes) {
          const inspection = currentEngine.graphInspect(scope.id);
          for (const [key, value] of Object.entries(inspection.stats)) {
            if (typeof value === "number" && Number.isFinite(value)) {
              stats[key] = (stats[key] ?? 0) + value;
            }
          }
          for (const entity of inspection.entities) {
            if (!entityById.has(entity.id)) {
              entityById.set(entity.id, {
                id: entity.id,
                name: entity.name,
                ...(entity.kind ? { kind: entity.kind } : {}),
                scopeId: scope.id,
              });
            }
          }
          for (const community of currentEngine.detectCommunities(scope.id)) {
            if (!communityById.has(community.id)) {
              communityById.set(community.id, {
                id: community.id,
                label: community.label,
                size: community.size,
                cohesion: community.cohesion,
                entityNames: community.entityNames.slice(0, 8),
                evidenceIds: community.evidenceIds.slice(0, 6),
                scopeId: scope.id,
              });
            }
          }
          for (const belief of inspection.contested) {
            contested.push({
              id: belief.id,
              claimKey: belief.claimKey,
              content: belief.content,
              standing: belief.standing,
              authorPrincipalId: belief.authorPrincipalId,
              scopeId: scope.id,
            });
          }
        }
        return json({
          scope: { id: ALL_SCOPES, name: "All scopes", kind: "all" },
          generatedAt: Date.now(),
          stats,
          entities: [...entityById.values()].slice(0, 60),
          communities: [...communityById.values()].slice(0, 12),
          contested,
          audit: auditView,
        });
      }
      const scope = currentEngine.getScope(requested);
      if (!scope) return errorJson("scope.not_found", `unknown scope ${requested}`, 404);
      const inspection = currentEngine.graphInspect(requested);
      const communities = currentEngine.detectCommunities(requested);
      return json({
        scope: { id: scope.id, name: scope.name, kind: scope.kind },
        generatedAt: Date.now(),
        stats: inspection.stats,
        entities: inspection.entities.slice(0, 60).map((entity) => ({
          id: entity.id,
          name: entity.name,
          ...(entity.kind ? { kind: entity.kind } : {}),
        })),
        communities: communities.slice(0, 12).map((community) => ({
          id: community.id,
          label: community.label,
          size: community.size,
          cohesion: community.cohesion,
          entityNames: community.entityNames.slice(0, 8),
          evidenceIds: community.evidenceIds.slice(0, 6),
        })),
        contested: inspection.contested.map((belief) => ({
          id: belief.id,
          claimKey: belief.claimKey,
          content: belief.content,
          standing: belief.standing,
          authorPrincipalId: belief.authorPrincipalId,
          scopeId: scope.id,
        })),
        audit: auditView,
      });
    }

    if (path === "/api/ask" && method === "POST") {
      const body = await readJson(req);
      const query = stringField(body, "query").trim();
      const askMode = stringField(body, "mode", "chat") === "deep" ? "deep" : "chat";
      const asOfValid = timestampField(body, "asOfValid");
      const asOfRecorded = timestampField(body, "asOfRecorded");
      const recallK = positiveIntField(body, "k");
      const recallMaxTokens = positiveIntField(body, "maxTokens", "max_tokens");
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
      if (query.length === 0) return errorJson("ask.empty_query", "query is required", 400);
      let selection: ScopeSelection;
      try {
        selection = parseScopeSelection(body, ALL_SCOPES);
      } catch (error) {
        if (error instanceof ScopeSelectionError) {
          return errorJson(error.code, error.message, 400);
        }
        throw error;
      }
      // Writes stay single-scope; reads validate every requested scope up front
      // so an unknown id is a clean 404 instead of a mid-stream surprise.
      const selectionScopeIds = selection.scopeIds;
      if (selectionScopeIds) {
        for (const scopeId of selectionScopeIds) {
          if (!engine.getScope(scopeId)) {
            return errorJson("scope.not_found", `unknown scope ${scopeId}`, 404);
          }
        }
      } else if (selection.scopeId !== ALL_SCOPES) {
        const scope = engine.getScope(selection.scopeId as string);
        if (!scope) {
          return errorJson("scope.not_found", `unknown scope ${selection.scopeId}`, 404);
        }
      }
      const scopeName = selection.scopeId === ALL_SCOPES
        ? "All scopes"
        : selectionScopeIds
          ? (selectionScopeIds
              .map((scopeId) => engine.getScope(scopeId)?.name ?? scopeId)
              .join(" · ") || "All scopes")
          : (engine.getScope(selection.scopeId as string)?.name ?? String(selection.scopeId));
      const requestId = stringField(body, "requestId", `req_${randomBytes(8).toString("hex")}`);
      const federated = isMultiScope(selection);
      const displayScopeId = federated ? ALL_SCOPES : (selection.scopeId as string);

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encoder = new TextEncoder();
          let closed = false;
          const abort = (): void => {
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                // Stream may already be closed by the client.
              }
            }
          };
          req.signal.addEventListener("abort", abort, { once: true });
          try {
            for await (const frame of askStream(
              {
                engine,
                scopeId: displayScopeId,
                ...(selectionScopeIds ? { scopeIds: selectionScopeIds } : {}),
                scopeName,
                requestId,
                mode,
                signal: req.signal,
                env,
                principal: currentPrincipal,
              },
              {
                query,
                mode: askMode,
                ...(asOfValid !== undefined ? { asOfValid } : {}),
                ...(asOfRecorded !== undefined ? { asOfRecorded } : {}),
                ...(resolution !== undefined ? { resolution } : {}),
                ...(recallK !== undefined ? { k: recallK } : {}),
                ...(recallMaxTokens !== undefined ? { maxTokens: recallMaxTokens } : {}),
              },
            )) {
              if (req.signal.aborted || closed) break;
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ error: { code: "stream_failed", message } })}\n\n`),
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ done: { requestId, mode, refused: true, elapsedMs: 0 } })}\n\n`,
              ),
            );
          } finally {
            abort();
            req.signal.removeEventListener("abort", abort);
          }
        },
        cancel() {
          // The client pressed Stop; `req.signal` aborts with the fetch.
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "x-request-id": requestId,
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (path.startsWith("/api/evidence/") && method === "GET") {
      const id = decodeURIComponent(path.slice("/api/evidence/".length));
      const detail = inspectEvidence(engine, id, url.searchParams.get("q") ?? "");
      if (!detail) return errorJson("evidence.not_found", `unknown evidence ${id}`, 404);
      return json(detail);
    }

    if (path.startsWith("/api/why/") && method === "GET") {
      const id = decodeURIComponent(path.slice("/api/why/".length));
      const detail = inspectWhy(engine, id);
      if (!detail) return errorJson("belief.not_found", `unknown belief ${id}`, 404);
      return json(detail);
    }

    if (path === "/api/record" && method === "POST") {
      const body = await readJson(req);
      const writeScope = singleScopeWrite(body, TEAM_SCOPE);
      if ("error" in writeScope) return writeScope.error;
      const scopeId = writeScope.scopeId;
      let content = stringField(body, "content");
      let media: RecordedMedia | undefined;
      try {
        media = parseMedia(body);
      } catch (error) {
        return errorJson(
          "record.invalid_media",
          error instanceof Error ? error.message : "invalid media",
          400,
        );
      }
      if (content.trim().length < 8 && media) {
        content = media.caption?.trim() || `Image evidence (${media.mimeType})`;
      }
      if (content.trim().length < 8) {
        return errorJson("record.empty_content", "content must be at least 8 characters", 400);
      }
      const scope = engine.getScope(scopeId);
      if (!scope) return errorJson("scope.not_found", `unknown scope ${scopeId}`, 404);
      const title = stringField(body, "title", "Pasted evidence").trim() || "Pasted evidence";
      const sourceUri = stringField(body, "sourceUri", `demo://evidence/${Date.now()}`).trim();
      const integrity = stringField(body, "integrity", "machine_captured");
      const integrityAliases: Record<string, EvidenceRecord["integrity"]> = {
        trusted_human: "trusted_human",
        verified_internal: "verified_internal",
        agent_derived: "agent_derived",
        untrusted_external: "untrusted_external",
        machine_captured: "agent_derived",
      };
      const record = await engine.recordEvidence(
        {
          scopeId,
          content,
          sourceUri,
          sourceClass: stringField(body, "sourceClass", "document"),
          integrity: integrityAliases[integrity] ?? "agent_derived",
          cryptoShred: true,
          metadata: { title, demo: "cortex-chat", ...(media ? { media: true } : {}) },
          ...(media ? { media } : {}),
        },
        currentPrincipal,
      );
      return json({
        evidence: {
          id: record.id,
          scopeId: record.scopeId,
          title,
          contentHash: record.contentHash,
          chars: content.length,
          recordedAt: record.recordedAt,
          sourceUri: record.sourceUri,
          integrity: record.integrity,
          ...(media
            ? {
                media: {
                  mimeType: media.mimeType,
                  sha256: media.sha256,
                  bytes: Buffer.from(media.dataBase64, "base64").length,
                  ...(media.caption ? { caption: media.caption } : {}),
                },
              }
            : {}),
        },
        counts: scopeCounts(engine, scopeId),
      });
    }

    if (path === "/api/assert" && method === "POST") {
      const body = await readJson(req);
      const writeScope = singleScopeWrite(body, TEAM_SCOPE);
      if ("error" in writeScope) return writeScope.error;
      const scopeId = writeScope.scopeId;
      const claimKey = stringField(body, "claimKey").trim();
      const content = stringField(body, "content").trim();
      const derivedFrom = Array.isArray(body.derivedFrom)
        ? body.derivedFrom.filter((id): id is string => typeof id === "string")
        : [];
      const quotes = Array.isArray(body.quotes)
        ? body.quotes.filter((quote): quote is string => typeof quote === "string")
        : [];
      if (!claimKey || !content) {
        return errorJson("assert.invalid_input", "claimKey and content are required", 400);
      }
      if (derivedFrom.length === 0) {
        return errorJson("assert.missing_derivation", "at least one derivedFrom parent is required", 400);
      }
      const operation = stringField(body, "operation", "add");
      const belief = await engine.assertBelief(
        {
          scopeId,
          kind: (stringField(body, "kind", "fact") as BeliefRecord["kind"]) ?? "fact",
          claimKey,
          content,
          derivedFrom,
          quotes,
          ...(operation === "add" ? {} : { operation: operation as "corroborate" | "contest" | "supersede" }),
          metadata: { title: stringField(body, "title", claimKey), demo: "cortex-chat" },
        },
        currentPrincipal,
      );
      return json({
        belief: {
          id: belief.id,
          scopeId: belief.scopeId,
          claimKey: belief.claimKey,
          content: belief.content,
          standing: belief.standing,
          integrity: belief.integrity,
          quoteVerified: quotes.length > 0,
        },
        counts: scopeCounts(engine, scopeId),
      });
    }

    if (path === "/api/forget" && method === "POST") {
      const body = await readJson(req);
      const evidenceId = stringField(body, "evidenceId");
      const beliefId = stringField(body, "beliefId");
      if (!evidenceId && !beliefId) {
        return errorJson("forget.no_target", "evidenceId or beliefId is required", 400);
      }
      const result = engine.forget(
        {
          ...(evidenceId ? { evidenceId } : {}),
          ...(beliefId ? { beliefId } : {}),
          ...(stringField(body, "scopeId") ? { scopeId: stringField(body, "scopeId") } : {}),
          reason: stringField(body, "reason", "demo: forget & crypto-shred"),
          cryptoShred: body.cryptoShred === false ? false : true,
        },
        currentPrincipal,
      );
      return json({
        receipt: result,
        counts: scopeCounts(engine, result.scopeId),
        auditHash: result.auditHash,
        cryptoShredded: result.cryptoShredded,
        tombstoneId: result.tombstoneId ?? result.tombstoneIds[0] ?? null,
      });
    }

    if (path === "/api/reset" && method === "POST") {
      const next = await app.reset();
      return json({
        ok: true,
        scopes: buildScopesPayload(app.engine, next, mode).scopes,
        demo: next.handles,
      });
    }

    if (path === "/mcp" && method === "POST") {
      const { createMcpHttpHandler } = await import("@mocaos/cortex-mcp");
      const handler = createMcpHttpHandler(engine, currentPrincipal, { defaultScopeId: TEAM_SCOPE });
      const response = await handler(req);
      const headers = new Headers(response.headers);
      headers.set("access-control-allow-origin", "*");
      return new Response(response.body, { status: response.status, headers });
    }

    return errorJson("route.not_found", `no route for ${method} ${path}`, 404);
  };

  return app;
}

/** Runtime entry point: `bun run src/server.ts`. */
if (import.meta.main) {
  if (process.env.CORTEX_CHAT_CORTEX_URL) {
    const { startRemoteChatServer } = await import("./remote-server.ts");
    await startRemoteChatServer();
  } else {
    const port = Number(process.env.PORT ?? DEFAULT_PORT);
    const app = await createChatApp();
    const server = Bun.serve({
      port,
      fetch: app.handler,
      // SSE + real Pi SDK calls can exceed the default 10s idle timeout.
      idleTimeout: 120,
    });
    const modeLabel = app.mode === "live-pi-sdk" ? "PI SDK LIVE" : "ZERO-KEY LOCAL";
    console.log(`cortex-chat v${CHAT_VERSION} · ${modeLabel} · http://localhost:${server.port}`);
    await app.ready;
    console.log(`scopes: ${app.engine.listScopes().map((scope) => scope.id).join(", ")}`);
    console.log(`mcp: POST http://localhost:${server.port}/mcp (Streamable HTTP, stateless)`);
    const shutdown = (): void => {
      server.stop(true);
      app.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
}

export type { RecallResponse, SourceRef };
