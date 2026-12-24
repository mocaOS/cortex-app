/**
 * Multi-turn agentic Researcher + Streaming Writer for the remote chat.
 *
 * Stage 1 (Researcher): an OpenAI-compatible tool-calling loop over the
 * conversation history. The model chooses which Cortex tools to run
 * (`knowledge_search`, `entity_lookup`, `read_document`,
 * `community_search`) and calls `done` when the evidence bank is rich enough.
 * Stage 2 (Writer): a dedicated grounded synthesis pass that streams markdown
 * tokens from a numbered, filename-labelled, diversity-capped evidence bank.
 *
 * Both stages speak the daemon's `/v1/*` JSON API over `fetch`. Every frame is
 * a field-presence `ChatFrame`, so the existing SSE UI keeps working.
 */

import { randomBytes } from "node:crypto";

import type { ChatFrame, SourceRef } from "./pi-bridge.ts";
import { ALL_SCOPES } from "./scope-selection.ts";
import type { Resolution, ResolutionRequest } from "@mocaos/cortex-core";
import {
  buildResolutionChatView,
  withheldResolution,
} from "./resolution.ts";

type Json = Record<string, unknown>;

export interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ResearchInput {
  cortexUrl: string;
  cortexApiKey?: string;
  /** Concrete scope id, or `"*"` when the research federates across scopes. */
  scopeId: string;
  /** Explicit multi-scope subset; takes precedence over a concrete `scopeId`. */
  scopeIds?: string[];
  scopeName: string;
  query: string;
  mode: "chat" | "deep";
  history: HistoryMessage[];
  asOfValid?: number;
  asOfRecorded?: number;
  /** Opt-in `cortex/resolution@1` applicability resolution request. */
  resolution?: ResolutionRequest;
  k?: number;
  maxTokens?: number;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
}

export interface EvidenceEntry {
  id: string;
  title: string;
  content: string;
  score: number;
  boost: number;
  order: number;
  via: string;
  integrity: string;
  contentHash: string;
  recordedAt: number;
  /** Scope that owns this passage; citations carry it so the right record opens. */
  scopeId?: string;
  sourceUri?: string;
  /** Recall can return LLM-enriched beliefs next to evidence. */
  type?: "evidence" | "belief";
  standing?: string;
  claimKey?: string;
}

// ---------------------------------------------------------------------------
// Source titles and passage quality
// ---------------------------------------------------------------------------

const URI_PREFIXES = ["upload://", "github://", "file://"] as const;
const SEPARATOR_LINE = /^(?:-{3,}|={3,}|\*{3,}|\|?[\s:|-]*)$/u;
const BARE_IMAGE_LINE = /^!\[[^\]]*\]\([^)]*\)$/u;

/**
 * Clean document filename for the UI chips and the writer context.
 *
 * `upload://documents (1)/fortune.com (7).md` → `fortune.com (7).md`. Leading
 * folder noise (`documents (1)/`, `nested/`, …) never reaches the citation.
 */
export function cleanSourceTitle(sourceUri: string | undefined, content = ""): string {
  const raw = (sourceUri ?? "").trim();
  if (raw) {
    let path = raw;
    const lower = path.toLowerCase();
    for (const prefix of URI_PREFIXES) {
      if (lower.startsWith(prefix)) {
        path = path.slice(prefix.length);
        break;
      }
    }
    path = path.replace(/[?#].*$/u, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      // Keep the undecoded path; it still carries the filename.
    }
    const segments = path.split(/[\\/]+/u).filter((segment) => segment.trim().length > 0);
    const base = (segments[segments.length - 1] ?? "").trim();
    if (base) return base.slice(0, 140);
  }
  for (const line of content.split(/\r?\n/u)) {
    if (line.includes(" > ")) continue;
    const cleaned = line
      .replace(/^#+\s*/u, "")
      .replace(/[*_`>]/gu, "")
      .trim();
    if (cleaned.length < 3 || SEPARATOR_LINE.test(cleaned)) continue;
    return cleaned.slice(0, 140);
  }
  return "untitled source";
}

/**
 * A passage is usable evidence only when it is real prose. Separator-only
 * chunks, bare markdown images and CID-garbled PDF soup (`len >= 40` with a
 * letter ratio below 0.30) are dropped before the writer ever sees them.
 */
export function isUsablePassage(content: string): boolean {
  const text = (content ?? "").trim();
  if (text.length < 20) return false;
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  const meaningful = lines.filter(
    (line) => !SEPARATOR_LINE.test(line) && !BARE_IMAGE_LINE.test(line),
  );
  if (meaningful.length === 0) return false;
  if (text.length >= 40) {
    const letters = (text.match(/\p{L}/gu) ?? []).length;
    if (letters / text.length < 0.3) return false;
  }
  return true;
}

/** Chunked evidence carries a `H1 > H2` breadcrumb before the body. */
function bodyOf(content: string): string {
  const marker = content.indexOf("\n\n");
  if (marker < 0) return content.trim();
  const head = content.slice(0, marker);
  const body = content.slice(marker + 2).trim();
  if (body.length >= 40 && head.includes(" > ")) return body;
  return content.trim();
}

function firstSentence(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const match = /^(.{20,260}?[.!?])(?:\s|$)/u.exec(flat);
  return (match?.[1] ?? flat.slice(0, 220)).trim();
}

function termsOf(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9äöüß]+/u)
        .filter((term) => term.length >= 4),
    ),
  ];
}

function overlap(terms: string[], content: string): number {
  const lower = content.toLowerCase();
  return terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
}

function chunkText(markdown: string): string[] {
  if (!markdown) return [];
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

// ---------------------------------------------------------------------------
// Evidence bank + per-source diversity
// ---------------------------------------------------------------------------

class EvidenceBank {
  private readonly entries = new Map<string, EvidenceEntry>();
  private seq = 0;

  add(input: {
    id?: string;
    sourceUri?: string;
    content: string;
    score?: number;
    boost?: number;
    via: string;
    integrity?: string;
    contentHash?: string;
    recordedAt?: number;
    scopeId?: string;
    type?: "evidence" | "belief";
    standing?: string;
    claimKey?: string;
  }): EvidenceEntry | null {
    const content = bodyOf(input.content ?? "");
    if (!isUsablePassage(content)) return null;
    const score = Number.isFinite(input.score) ? Number(input.score) : 0;
    const boost = Number.isFinite(input.boost) ? Number(input.boost) : 1;
    const existingKey = input.id && input.id.trim() ? input.id.trim() : undefined;
    if (existingKey) {
      const existing = this.entries.get(existingKey);
      if (existing) {
        existing.score = Math.max(existing.score, score);
        existing.boost = Math.max(existing.boost, boost);
        if (content.length > existing.content.length) existing.content = content;
        if (input.scopeId) existing.scopeId = input.scopeId;
        if (input.type === "belief") existing.type = "belief";
        if (input.standing) existing.standing = input.standing;
        if (input.claimKey) existing.claimKey = input.claimKey;
        return existing;
      }
    }
    this.seq += 1;
    const id = existingKey ?? `passage_${this.seq}`;
    const entry: EvidenceEntry = {
      id,
      title: cleanSourceTitle(input.sourceUri, content),
      content,
      score,
      boost,
      order: this.seq,
      via: input.via,
      integrity: input.integrity ?? "verified_internal",
      contentHash: input.contentHash ?? "",
      recordedAt: Number.isFinite(input.recordedAt) ? Number(input.recordedAt) : Date.now(),
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.sourceUri ? { sourceUri: input.sourceUri } : {}),
      ...(input.type === "belief" ? { type: "belief" as const } : {}),
      ...(input.standing ? { standing: input.standing } : {}),
      ...(input.claimKey ? { claimKey: input.claimKey } : {}),
    };
    this.entries.set(id, entry);
    return entry;
  }

  get size(): number {
    return this.entries.size;
  }

  list(): EvidenceEntry[] {
    return [...this.entries.values()];
  }
}

/**
 * Diversify the citation set: never let one transcript occupy 8 of 10 chips
 * while other matching documents exist. Chat mode keeps 10 sources with at
 * most 2 chunks per document; deep mode keeps 18 with at most 3.
 */
export function selectDiverseSources(
  entries: readonly EvidenceEntry[],
  mode: "chat" | "deep",
): EvidenceEntry[] {
  const maxPerSource = mode === "deep" ? 3 : 2;
  const maxSources = mode === "deep" ? 18 : 10;
  const sorted = [...entries].sort(
    (a, b) =>
      b.score * b.boost - a.score * a.boost ||
      a.order - b.order,
  );
  const perSource = new Map<string, number>();
  const selected: EvidenceEntry[] = [];
  for (const entry of sorted) {
    if (selected.length >= maxSources) break;
    const key = entry.scopeId
      ? `${entry.scopeId}\u0000${entry.sourceUri ?? entry.title ?? entry.id}`
      : (entry.sourceUri ?? entry.title ?? entry.id);
    const count = perSource.get(key) ?? 0;
    if (count >= maxPerSource) continue;
    perSource.set(key, count + 1);
    selected.push(entry);
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Cortex daemon access
// ---------------------------------------------------------------------------

interface CortexAccess {
  cortexUrl: string;
  cortexApiKey?: string;
  signal?: AbortSignal;
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

async function cortexJson(
  access: CortexAccess,
  path: string,
  init: RequestInit = {},
): Promise<Json> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.body) headers["content-type"] = "application/json";
  if (access.cortexApiKey) headers["x-api-key"] = access.cortexApiKey;
  const response = await fetch(`${access.cortexUrl}${path}`, {
    ...init,
    headers,
    ...(access.signal ? { signal: access.signal } : {}),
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

function addRecallRow(
  ctx: ToolContext,
  row: Json,
  boost: number,
  via: string,
): EvidenceEntry | null {
  const content = typeof row.content === "string" ? row.content : "";
  const id = typeof row.id === "string" && row.id.trim() ? row.id : undefined;
  const sourceUri = typeof row.sourceUri === "string" ? row.sourceUri : undefined;
  const scopeId = typeof row.scopeId === "string" && row.scopeId.trim() ? row.scopeId : undefined;
  if (scopeId) {
    ctx.knownScopeIds.add(scopeId);
    if (sourceUri) ctx.scopeBySourceUri.set(sourceUri, scopeId);
  }
  return ctx.bank.add({
    ...(id ? { id } : {}),
    ...(sourceUri ? { sourceUri } : {}),
    ...(scopeId ? { scopeId } : {}),
    content,
    score: numberOr(row.score, 0),
    boost,
    via,
    integrity: typeof row.integrity === "string" ? row.integrity : "verified_internal",
    contentHash: typeof row.contentHash === "string" ? row.contentHash : "",
    recordedAt: numberOr(row.recordedAt, Date.now()),
    ...(row.type === "belief" ? { type: "belief" as const } : {}),
    ...(typeof row.standing === "string" && row.standing.trim()
      ? { standing: row.standing.trim() }
      : {}),
    ...(typeof row.claimKey === "string" && row.claimKey.trim()
      ? { claimKey: row.claimKey.trim() }
      : {}),
  });
}

interface ToolContext {
  access: CortexAccess;
  /** Concrete scope id or `"*"`. */
  scopeId: string;
  /** Explicit multi-scope subset; takes precedence over `scopeId`. */
  scopeIds?: string[];
  query: string;
  asOfValid?: number;
  resolution?: ResolutionRequest;
  bank: EvidenceBank;
  graph: Map<string, number>;
  /** Enriched entity views keyed by lowercased name, for the writer. */
  knowledge: Map<string, EntityView>;
  /** Matching thematic community summaries, keyed by community id/label. */
  communities: Map<string, CommunityView>;
  /** Scopes observed on recalled rows; `read_document` narrows with them. */
  knownScopeIds: Set<string>;
  /** Source URI → owning scope, so a document read hits the right scope first. */
  scopeBySourceUri: Map<string, string>;
}

interface ToolOutcome {
  summary: string;
}

interface EntityNeighbor {
  name: string;
  weight: number;
  predicate?: string;
  description?: string;
}

interface EntityView {
  name: string;
  kind: string;
  description: string;
  aliases: string[];
  neighbors: EntityNeighbor[];
  documents: Array<{
    title: string;
    sourceUri: string;
    evidenceCount: number;
    snippet?: string;
    evidenceId?: string;
    scopeId?: string;
  }>;
  rows: Json[];
}

interface CommunityView {
  id: string;
  label: string;
  size: number;
  summary: string;
  entityNames: string[];
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

function capitalizeLabel(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Flatten prose to one line and clip it for tool output / writer blocks. */
function clipText(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

function aliasList(entity: Json): string[] {
  const raw = entity.aliases ?? entity.alias;
  const values = Array.isArray(raw)
    ? stringArray(raw)
    : typeof raw === "string"
      ? stringArray([raw])
      : [];
  return [...new Set(values)].slice(0, 8);
}

/**
 * Accept both the compact `{ entity, neighbors, documents, evidence }` shape
 * and the daemon's `GraphNeighborhoodResult`
 * (`{ center, nodes, edges, documents }`) so the researcher works against
 * either projection. Tier D responses additionally carry `kind`,
 * `description`, `aliases` and typed (`predicate` + `description`) neighbors.
 */
function parseEntity(data: Json): EntityView {
  const center =
    data.center && typeof data.center === "object" && !Array.isArray(data.center)
      ? (data.center as Json)
      : undefined;
  const rawEntity =
    (Array.isArray(data.matches) ? (data.matches[0] as Json | undefined) : undefined) ??
    (data.entity as Json | undefined) ??
    (Array.isArray(data.entities) ? (data.entities[0] as Json | undefined) : undefined) ??
    center ??
    {};
  const name = firstString(rawEntity.name, center?.name, data.name, data.q);
  const centerId = firstString(rawEntity.id, center?.id);
  const kind = capitalizeLabel(
    firstString(rawEntity.kind, rawEntity.entityType, rawEntity.category, center?.kind),
  );
  const description = clipText(
    firstString(rawEntity.description, rawEntity.summary, rawEntity.bio, center?.description),
    600,
  );
  const aliases = aliasList(rawEntity);
  const edgeRows = Array.isArray(data.edges) ? (data.edges as Json[]) : [];
  const weightFor = (id: string): number =>
    edgeRows.reduce((sum, edge) => {
      const source = String(edge.source ?? "");
      const target = String(edge.target ?? "");
      if (id.length === 0 || (source !== id && target !== id)) return sum;
      return sum + numberOr(edge.weight, 1);
    }, 0);
  // Index the center's edges by the neighbor on the other end, so the
  // GraphNeighborhoodResult projection keeps its typed relations.
  const edgeFor = new Map<string, Json>();
  for (const edge of edgeRows) {
    const source = String(edge.source ?? "");
    const target = String(edge.target ?? "");
    if (centerId.length === 0) break;
    if (source === centerId && target.length > 0) edgeFor.set(target, edge);
    else if (target === centerId && source.length > 0) edgeFor.set(source, edge);
  }
  const neighborRows = Array.isArray(data.neighbors)
    ? (data.neighbors as Json[])
    : Array.isArray(rawEntity.neighbors)
      ? (rawEntity.neighbors as Json[])
      : [];
  const nodeRows = Array.isArray(data.nodes) ? (data.nodes as Json[]) : [];
  const byName = new Map<string, EntityNeighbor>();
  const rememberNeighbor = (
    neighborName: string,
    weight: number,
    predicate = "",
    description = "",
  ): void => {
    if (neighborName.length === 0) return;
    const existing = byName.get(neighborName);
    if (existing) {
      existing.weight = Math.max(existing.weight, weight);
      if (!existing.predicate && predicate) existing.predicate = predicate;
      if (!existing.description && description) {
        existing.description = clipText(description, 240);
      }
      return;
    }
    byName.set(neighborName, {
      name: neighborName,
      weight,
      ...(predicate ? { predicate } : {}),
      ...(description ? { description: clipText(description, 240) } : {}),
    });
  };
  for (const row of neighborRows) {
    rememberNeighbor(
      firstString(row.name, row.label, row.id),
      numberOr(row.weight ?? row.score, 0),
      firstString(row.predicate, row.relation, row.rel, row.edgeType),
      firstString(row.description, row.snippet, row.context),
    );
  }
  for (const node of nodeRows) {
    const id = String(node.id ?? "");
    if (id.length === 0 || id === centerId) continue;
    const edge = edgeFor.get(id) ?? {};
    rememberNeighbor(
      firstString(node.name, node.id),
      weightFor(id) || numberOr(node.degree, 0),
      firstString(edge.predicate, edge.relation, edge.rel, edge.label),
      firstString(edge.description, edge.snippet, node.description),
    );
  }
  const neighbors = [...byName.values()];
  const documentRows = Array.isArray(data.documents)
    ? (data.documents as Json[])
    : Array.isArray(data.sources)
      ? (data.sources as Json[])
      : [];
  const documents = documentRows
    .map((row) => {
      const sourceUri = String(row.sourceUri ?? row.source_uri ?? "");
      const filename = firstString(row.filename);
      const title = filename
        ? cleanSourceTitle(`upload://${filename}`)
        : cleanSourceTitle(sourceUri, String(row.title ?? ""));
      return {
        title,
        sourceUri,
        evidenceCount: numberOr(row.evidenceCount ?? row.count ?? row.chunkCount, 0),
        ...(typeof row.scopeId === "string" && row.scopeId ? { scopeId: row.scopeId } : {}),
        ...(typeof row.snippet === "string" && row.snippet.trim()
          ? { snippet: row.snippet }
          : {}),
        ...(typeof row.evidenceId === "string" && row.evidenceId
          ? { evidenceId: row.evidenceId }
          : {}),
      };
    })
    .filter((document) => document.title.length > 0);
  const rowsRaw = Array.isArray(data.evidence)
    ? [...(data.evidence as Json[])]
    : Array.isArray(rawEntity.evidence)
      ? [...(rawEntity.evidence as Json[])]
      : Array.isArray(data.evidenceItems)
        ? [...(data.evidenceItems as Json[])]
        : Array.isArray(data.items)
          ? [...(data.items as Json[])]
          : [];
  for (const document of documents) {
    if (!document.snippet) continue;
    rowsRaw.push({
      ...(document.evidenceId ? { id: document.evidenceId } : {}),
      content: document.snippet,
      ...(document.sourceUri ? { sourceUri: document.sourceUri } : {}),
      ...(document.scopeId ? { scopeId: document.scopeId } : {}),
    });
  }
  return { name, kind, description, aliases, neighbors, documents, rows: rowsRaw };
}

/**
 * Scope parameters for `POST /v1/recall`: one concrete scope, the `"*"`
 * wildcard, or an explicit plural subset. Multi-scope is a read-only concept.
 */
function recallScopeBody(ctx: ToolContext): Json {
  if (ctx.scopeIds && ctx.scopeIds.length > 0) return { scopeIds: [...ctx.scopeIds] };
  if (ctx.scopeId === ALL_SCOPES) return { scopeId: ALL_SCOPES };
  return { scopeId: ctx.scopeId };
}

/** Scope parameters for graph read routes (`?scope=*` / `?scopes=a,b`). */
function scopeQueryString(ctx: ToolContext): string {
  if (ctx.scopeIds && ctx.scopeIds.length > 0) {
    return `scopes=${encodeURIComponent(ctx.scopeIds.join(","))}`;
  }
  return `scope=${encodeURIComponent(ctx.scopeId)}`;
}

function isFederated(ctx: ToolContext): boolean {
  return Boolean(ctx.scopeIds && ctx.scopeIds.length > 0) || ctx.scopeId === ALL_SCOPES;
}

async function knowledgeSearch(ctx: ToolContext, args: Json): Promise<ToolOutcome> {
  const queries = stringArray(args.queries).slice(0, 3);
  if (queries.length === 0) queries.push(ctx.query);
  const entityNames = stringArray(args.entities).slice(0, 3);
  const results = await Promise.allSettled(
    queries.map((query) =>
      cortexJson(ctx.access, "/v1/recall", {
        method: "POST",
        body: JSON.stringify({
          ...recallScopeBody(ctx),
          query,
          k: 12,
          minRelevance: 0.02,
          rerank: true,
          ...(ctx.asOfValid !== undefined ? { asOfValid: ctx.asOfValid } : {}),
        }),
      }),
    ),
  );
  let added = 0;
  const files = new Map<string, EvidenceEntry>();
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const items = Array.isArray(result.value.items) ? (result.value.items as Json[]) : [];
    for (const row of items) {
      const entry = addRecallRow(ctx, row, 1, "knowledge_search");
      if (!entry) continue;
      added += 1;
      const key = entry.scopeId ? `${entry.scopeId}\u0000${entry.title}` : entry.title;
      const current = files.get(key);
      if (!current || entry.score > current.score) files.set(key, entry);
    }
  }
  const lines = [
    `knowledge_search: ${added} usable passage(s) from ${files.size} document(s).`,
  ];
  for (const entry of [...files.values()].slice(0, 8)) {
    lines.push(
      `- ${entry.title}: ${entry.content.replace(/\s+/gu, " ").slice(0, 320)}`,
    );
  }
  if (entityNames.length > 0) {
    lines.push("", (await entityLookup(ctx, { names: entityNames })).summary);
  }
  return { summary: lines.join("\n") };
}

async function entityLookup(ctx: ToolContext, args: Json): Promise<ToolOutcome> {
  const names = stringArray(args.names).slice(0, 4);
  if (names.length === 0) names.push(ctx.query);
  const lines: string[] = [];
  for (const name of names) {
    try {
      const data = await cortexJson(
        ctx.access,
        `/v1/graph/entity?${scopeQueryString(ctx)}&q=${encodeURIComponent(name)}&neighborLimit=25&evidenceLimit=6`,
      );
      const view = parseEntity(data);
      const label = view.name || name;
      ctx.graph.set(label, Math.max(ctx.graph.get(label) ?? 0, 1));
      for (const neighbor of view.neighbors) {
        ctx.graph.set(
          neighbor.name,
          Math.max(ctx.graph.get(neighbor.name) ?? 0, neighbor.weight),
        );
      }
      if (
        view.kind ||
        view.description ||
        view.aliases.length > 0 ||
        view.neighbors.some((neighbor) => neighbor.predicate || neighbor.description)
      ) {
        ctx.knowledge.set(label.toLowerCase(), { ...view, name: label });
      }
      let added = 0;
      for (const row of view.rows) {
        const content = typeof row.content === "string" ? row.content : "";
        const boost = content.trim().length >= 220 ? 2.6 : 1.8;
        if (addRecallRow(ctx, row, boost, "entity_lookup")) added += 1;
      }
      const kindTag = view.kind ? ` [${view.kind}]` : "";
      const aliasTag =
        view.aliases.length > 0
          ? ` (aliases: ${view.aliases.slice(0, 6).join(", ")})`
          : "";
      const descriptionTag = view.description ? ` — ${view.description}` : "";
      lines.push(
        `Entity match: ${label}${kindTag}${aliasTag}${descriptionTag} (${added} passage(s)).`,
      );
      const typed = view.neighbors
        .filter((neighbor) => neighbor.predicate)
        .slice(0, 10);
      if (typed.length > 0) {
        lines.push(
          `Relationships: ${typed
            .map(
              (neighbor) =>
                `${label} --[${neighbor.predicate}]--> ${neighbor.name}${
                  neighbor.description ? ` (${neighbor.description})` : ""
                }`,
            )
            .join("; ")}.`,
        );
      }
      if (view.neighbors.length > 0) {
        lines.push(
          `Connected: ${view.neighbors
            .slice(0, 8)
            .map((neighbor) => `${neighbor.name} (${neighbor.weight.toFixed(2)})`)
            .join(", ")}`,
        );
      }
      if (view.documents.length > 0) {
        lines.push(
          `Documents: ${view.documents
            .slice(0, 6)
            .map((document) => document.title)
            .join(", ")}`,
        );
      }
    } catch (error) {
      lines.push(
        `Entity ${name}: lookup failed (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }
  return { summary: lines.join("\n") || "no entity matches" };
}

/**
 * Scopes a document read may hit, most specific first: the recalled row's own
 * scope, then the explicit subset, then the whole store for a wildcard. The
 * `/v1/evidence/by-source` route is strictly single-scope by contract.
 */
async function documentScopeCandidates(
  ctx: ToolContext,
  sourceUri: string,
): Promise<string[]> {
  const ordered: string[] = [];
  const push = (scopeId: string | undefined): void => {
    if (!scopeId || scopeId === ALL_SCOPES || ordered.includes(scopeId)) return;
    ordered.push(scopeId);
  };
  push(ctx.scopeBySourceUri.get(sourceUri));
  if (ctx.scopeIds && ctx.scopeIds.length > 0) {
    for (const scopeId of ctx.scopeIds) push(scopeId);
  } else if (ctx.scopeId !== ALL_SCOPES) {
    push(ctx.scopeId);
  } else {
    for (const scopeId of ctx.knownScopeIds) push(scopeId);
    if (ordered.length === 0) {
      try {
        const data = await cortexJson(ctx.access, "/v1/scopes/stats");
        const rows = Array.isArray(data.scopes) ? (data.scopes as Json[]) : [];
        for (const row of rows) {
          if (typeof row.id === "string") push(row.id);
        }
      } catch {
        // An unreachable scope list leaves the read honest: no candidates.
      }
    }
  }
  return ordered;
}

async function readDocument(ctx: ToolContext, args: Json): Promise<ToolOutcome> {
  const sourceUri = String(args.source_uri ?? args.sourceUri ?? "").trim();
  const focus = typeof args.focus === "string" && args.focus.trim() ? args.focus : ctx.query;
  if (!sourceUri) return { summary: "read_document requires source_uri" };
  const scopes = await documentScopeCandidates(ctx, sourceUri);
  let rows: Json[] = [];
  let lastError: unknown;
  for (const scopeId of scopes) {
    try {
      const data = await cortexJson(
        ctx.access,
        `/v1/evidence/by-source?scope=${encodeURIComponent(scopeId)}&sourceUri=${encodeURIComponent(sourceUri)}&limit=200`,
      );
      const items = Array.isArray(data.items) ? (data.items as Json[]) : [];
      if (items.length > 0 || scopes.length === 1) {
        rows = items;
        break;
      }
    } catch (error) {
      lastError = error;
      if (scopes.length === 1) throw error;
    }
  }
  if (rows.length === 0 && lastError !== undefined && scopes.length === 0) {
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  if (rows.length === 0 && scopes.length === 0) {
    return {
      summary: `read_document ${cleanSourceTitle(sourceUri)}: no readable scope resolved; recall the document first.`,
    };
  }
  const terms = termsOf(focus);
  const candidates = rows
    .map((row) => {
      const content = bodyOf(String(row.content ?? ""));
      return { row, content, hits: overlap(terms, content) };
    })
    .filter((candidate) => candidate.content.length >= 120 && isUsablePassage(candidate.content))
    .sort(
      (a, b) =>
        b.hits - a.hits ||
        b.content.length - a.content.length,
    )
    .slice(0, 4);
  const lines = [
    `read_document ${cleanSourceTitle(sourceUri)}: ${candidates.length} substantive passage(s).`,
  ];
  for (const candidate of candidates) {
    const boost = candidate.content.length >= 220 ? 3 : 1.6;
    addRecallRow(ctx, candidate.row, boost, "read_document");
    lines.push(`- ${candidate.content.replace(/\s+/gu, " ").slice(0, 300)}`);
  }
  return { summary: lines.join("\n") };
}

function parseCommunity(row: Json): CommunityView {
  const id = firstString(row.id, row.communityId, row.label);
  const label = firstString(row.label, row.title, row.name, row.id, "community");
  const size = numberOr(row.size ?? row.memberCount ?? row.entityCount, 0);
  const summary = clipText(firstString(row.summary, row.description, row.thesis), 900);
  const entityNames = stringArray(row.entityNames ?? row.entities ?? row.members).slice(0, 8);
  return { id: id || label, label, size, summary, entityNames };
}

async function communitySearch(ctx: ToolContext, args: Json): Promise<ToolOutcome> {
  const query = typeof args.query === "string" && args.query.trim() ? args.query : ctx.query;
  try {
    const data = await cortexJson(
      ctx.access,
      `/v1/graph/communities/search?${scopeQueryString(ctx)}&q=${encodeURIComponent(query)}&limit=6`,
    );
    const rows = Array.isArray(data.matches)
      ? (data.matches as Json[])
      : Array.isArray(data.communities)
        ? (data.communities as Json[])
        : Array.isArray(data.items)
          ? (data.items as Json[])
          : [];
    if (rows.length === 0) return { summary: `community_search: no thematic community for “${query}”.` };
    const lines = [`community_search: ${rows.length} matching thematic community(ies).`];
    for (const row of rows.slice(0, 6)) {
      const community = parseCommunity(row);
      if (community.summary || community.entityNames.length > 0) {
        ctx.communities.set(community.id.toLowerCase(), community);
      }
      lines.push(
        `- ${community.label} (size ${community.size})${
          community.entityNames.length > 0
            ? ` · ${community.entityNames.slice(0, 6).join(", ")}`
            : ""
        }`,
      );
      if (community.summary) lines.push(`  ${community.summary}`);
    }
    return { summary: lines.join("\n") };
  } catch (error) {
    return {
      summary: `community_search failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// LLM plumbing
// ---------------------------------------------------------------------------

interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

function llmConfig(env: Record<string, string | undefined>): LlmConfig | null {
  const baseUrl = (env.CORTEX_CHAT_BASE_URL ?? "").trim().replace(/\/+$/u, "");
  const apiKey = (env.CORTEX_CHAT_API_KEY ?? "").trim();
  const model = (env.CORTEX_CHAT_MODEL ?? "").trim();
  if (!baseUrl || !apiKey || !model) return null;
  return { baseUrl, apiKey, model };
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "knowledge_search",
      description:
        "Parallel Cortex recall over the scope. Use 1-3 distinct keyword or entity queries, and name entities when a person or organization is being researched.",
      parameters: {
        type: "object",
        properties: {
          queries: { type: "array", items: { type: "string" }, description: "1-3 search queries" },
          entities: { type: "array", items: { type: "string" }, description: "Optional entity names to expand" },
        },
        required: ["queries"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "entity_lookup",
      description:
        "Look up a person, organization or project in the knowledge graph. Returns connected neighbors, weights and documents.",
      parameters: {
        type: "object",
        properties: {
          names: { type: "array", items: { type: "string" }, description: "Up to 4 entity names" },
        },
        required: ["names"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_document",
      description:
        "Read the substantive body chunks of one document by source URI. Use when search snippets look truncated.",
      parameters: {
        type: "object",
        properties: {
          source_uri: { type: "string", description: "Exact source URI from a search result" },
          focus: { type: "string", description: "Optional focus for passage selection" },
        },
        required: ["source_uri"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "community_search",
      description: "Find thematic graph communities (topics, scenes, fields) around a query.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "done",
      description: "Stop researching. Call this once the evidence bank covers the question.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string", description: "One-line research summary" } },
      },
    },
  },
] as const;

function researcherSystemPrompt(mode: "chat" | "deep"): string {
  const base = [
    "You are Cortex's Research Agent. You answer over an institution's signed knowledge graph.",
    "Conversation history is authoritative context: FIRST resolve pronouns and references against it before searching.",
    "Example: if the prior turn discussed “Colborn Bell”, then “tell me everything you know about him” means Colborn Bell — search for Colborn Bell.",
    "Never invent facts. Citation markers assigned to the writer come from the evidence you gather.",
    "Use the tools. When the evidence suffices, call done.",
  ];
  if (mode === "deep") {
    base.push(
      "Deep research: be thorough. Cover every angle supported by the corpus: background/career, organizations/projects, interviews/podcasts/community, works/collecting, relationships.",
      "Call entity_lookup to uncover linked people, projects and documents, then follow up with targeted knowledge_search queries on distinct angles.",
      "Use read_document on key profile/interview files when snippets look truncated.",
      "Gather 10+ distinct sources before calling done.",
    );
  } else {
    base.push(
      "Chat mode: 1-2 fast rounds. Run 1-3 keyword/entity queries via knowledge_search (plus entity_lookup when a person or organization is asked about), then call done.",
    );
  }
  return base.join("\n");
}

function writerSystemPrompt(mode: "chat" | "deep"): string {
  const base = [
    "You are Cortex's Writer. You synthesize an answer ONLY from the supplied numbered evidence.",
    "Strict grounding: every factual claim must come from the evidence and carry inline [n] citations (e.g. [1][3]).",
    "Never use outside knowledge and never fabricate facts outside the evidence.",
    "Cite the evidence that actually supports each sentence; do not cite sources you did not use.",
  ];
  if (mode === "deep") {
    base.push(
      "Deep research: write a comprehensive, well-structured markdown report with clean ## headings covering every distinct theme supported by the evidence (Background & Career, Organizations & Projects, Community & Media, Collecting & Interests, etc.).",
      "Use bullet lists where helpful and include specific facts, quotes, dates and works. Keep inline [n] citations throughout.",
    );
  } else {
    base.push(
      "Chat mode: concise, dense, direct 1-2 paragraph synthesis. No fluff, no headings unless the evidence spans several themes.",
    );
  }
  base.push(
    "Only say **Nothing known.** when the evidence genuinely contains zero relevant facts about the subject.",
  );
  return base.join("\n");
}

function messageContent(data: Json, deltaOnly = false): string {
  const choices = Array.isArray(data.choices) ? (data.choices as Json[]) : [];
  const choice = choices[0] ?? {};
  if (deltaOnly) {
    const delta = choice.delta as Json | undefined;
    if (typeof delta?.content === "string") return delta.content;
  }
  const message = choice.message as Json | undefined;
  if (typeof message?.content === "string") return message.content;
  if (typeof choice.text === "string") return choice.text;
  const delta = choice.delta as Json | undefined;
  if (typeof delta?.content === "string") return delta.content;
  return "";
}

function parseToolArgs(raw: unknown): Json {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Json;
  if (typeof raw !== "string" || raw.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : {};
  } catch {
    return { query: raw };
  }
}

async function llmJson(
  config: LlmConfig,
  body: Json,
  signal?: AbortSignal,
): Promise<Json> {
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`LLM HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  return (await response.json()) as Json;
}

// ---------------------------------------------------------------------------
// Pronoun resolution + fallback retrieval
// ---------------------------------------------------------------------------

const PRONOUN_RE = /\b(him|her|hers|his|he|she|they|them|their|it|its|this|that|those|these)\b/iu;

/** Resolve a pronoun-only follow-up against the most recent user subject. */
export function resolveSubject(query: string, history: readonly HistoryMessage[]): string {
  if (!PRONOUN_RE.test(query)) return query;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (!message || message.role !== "user") continue;
    const cleaned = message.content.replace(/\s+/gu, " ").trim();
    if (cleaned.length < 3) continue;
    return `${cleaned} ${query.replace(PRONOUN_RE, "").trim()}`.trim();
  }
  return query;
}

function fallbackQueries(query: string, history: readonly HistoryMessage[]): string[] {
  const subject = resolveSubject(query, history);
  return [...new Set([subject, query].filter((entry) => entry.trim().length > 0))].slice(0, 3);
}

// ---------------------------------------------------------------------------
// Extractive answer (zero-key fallback + writer failure)
// ---------------------------------------------------------------------------

function extractiveAnswer(
  query: string,
  scopeName: string,
  sources: readonly SourceRef[],
  deep: boolean,
): string {
  if (sources.length === 0) {
    const where = scopeName && scopeName !== "All scopes" ? `The scope **${scopeName}**` : "No readable scope";
    return `**Nothing known.** ${where} has no passage that grounds “${query}”. Cortex abstains instead of inventing an answer.`;
  }
  const lead = sources[0] as SourceRef;
  const lines: string[] = [
    `**Short answer.** ${firstSentence(lead.content)} [1]`,
  ];
  if (deep) {
    lines.push("", "## Background & Career");
    for (const source of sources.slice(0, 6)) {
      lines.push(`- ${firstSentence(source.content)} [${source.index}]`);
    }
    lines.push("", "## Community & Media");
    for (const source of sources.slice(0, 4)) {
      lines.push(`- ${source.title}: ${source.snippet} [${source.index}]`);
    }
  }
  lines.push("", "## Evidence", "");
  for (const source of sources) {
    lines.push(`- **${source.title}** — ${source.snippet} [${source.index}]`);
  }
  const citedScopes = [...new Set(sources.map((source) => source.scopeId).filter(Boolean))];
  const scopeNote =
    citedScopes.length > 1
      ? `scopes \`${citedScopes.join("`, `")}\``
      : `scope \`${citedScopes[0] ?? ""}\``;
  lines.push(
    "",
    `_${sources.length} cited passage${sources.length === 1 ? "" : "s"} · ${scopeNote} · no claim outside the evidence._`,
  );
  return lines.join("\n");
}

const SOURCE_QUOTE_LIMIT = 600;

/**
 * The exact passage a citation points at, so the source inspector can open the
 * full document and highlight the referenced evidence instead of guessing.
 *
 * The chunk text itself is the most faithful quote; very long chunks are
 * clipped at a sentence boundary to stay a readable, copyable excerpt while
 * remaining a verbatim substring of the stored content.
 */
export function sourceQuote(entry: Pick<EvidenceEntry, "content">): string {
  const text = (entry.content ?? "").trim();
  if (text.length === 0) return "";
  if (text.length <= SOURCE_QUOTE_LIMIT) return text;
  const clipped = text.slice(0, SOURCE_QUOTE_LIMIT);
  const breakpoints = [clipped.lastIndexOf(". "), clipped.lastIndexOf("; "), clipped.lastIndexOf("\n")];
  const lastBreak = Math.max(...breakpoints);
  if (lastBreak > 40) return clipped.slice(0, lastBreak + 1).trim();
  return clipped.trim();
}

function sourceRef(entry: EvidenceEntry, index: number, fallbackScopeId: string): SourceRef {
  const type = entry.type === "belief" ? "belief" : "evidence";
  const quote = sourceQuote(entry);
  return {
    index,
    id: entry.id,
    type,
    title: entry.title,
    // Each citation carries the passage's OWN scope so the inspector opens the
    // exact record, even when one answer federates across several scopes.
    scopeId: entry.scopeId ?? fallbackScopeId,
    integrity: entry.integrity,
    score: Number((entry.score * entry.boost).toFixed(4)),
    contentHash: entry.contentHash,
    recordedAt: entry.recordedAt,
    content: entry.content,
    snippet: entry.content.replace(/\s+/gu, " ").slice(0, 260),
    ...(entry.sourceUri ? { sourceUri: entry.sourceUri } : {}),
    ...(entry.standing ? { standing: entry.standing } : {}),
    ...(entry.claimKey ? { claimKey: entry.claimKey } : {}),
    ...(quote ? { quote } : {}),
  };
}

const KNOWLEDGE_BLOCK_LIMIT = 2_400;
const COMMUNITY_BLOCK_LIMIT = 1_600;

/** Join block lines and truncate at a clean line boundary. */
function capBlock(lines: readonly string[], max: number): string {
  const text = lines.join("\n").trimEnd();
  if (text.length <= max) return text;
  const clipped = text.slice(0, max).trimEnd();
  const lastBreak = clipped.lastIndexOf("\n");
  return `${(lastBreak > 0 ? clipped.slice(0, lastBreak) : clipped).trimEnd()}…`;
}

/** Rich Tier-D entity descriptions, aliases and typed relationships. */
function buildKnowledgeBlock(knowledge: ReadonlyMap<string, EntityView>): string {
  if (knowledge.size === 0) return "";
  const lines: string[] = ["=== Knowledge Graph Context ==="];
  for (const entity of knowledge.values()) {
    const typed = entity.neighbors.filter((neighbor) => neighbor.predicate).slice(0, 8);
    if (!entity.kind && !entity.description && entity.aliases.length === 0 && typed.length === 0) {
      continue;
    }
    const kindTag = entity.kind ? ` [${entity.kind}]` : "";
    const aliasTag =
      entity.aliases.length > 0
        ? ` (aliases: ${entity.aliases.slice(0, 6).join(", ")})`
        : "";
    const descriptionTag = entity.description
      ? ` — ${clipText(entity.description, 400)}`
      : "";
    lines.push(`- ${entity.name}${kindTag}${aliasTag}${descriptionTag}`);
    if (typed.length > 0) {
      lines.push(
        `  Relationships: ${typed
          .map(
            (neighbor) =>
              `${entity.name} --[${neighbor.predicate}]--> ${neighbor.name}${
                neighbor.description ? ` (${neighbor.description})` : ""
              }`,
          )
          .join("; ")}`,
      );
    }
  }
  return lines.length > 1 ? capBlock(lines, KNOWLEDGE_BLOCK_LIMIT) : "";
}

/** Tier-D thematic community syntheses for broad / deep questions. */
function buildCommunityBlock(communities: ReadonlyMap<string, CommunityView>): string {
  if (communities.size === 0) return "";
  const lines: string[] = ["=== Thematic Communities ==="];
  for (const community of [...communities.values()].slice(0, 6)) {
    if (!community.summary && community.entityNames.length === 0) continue;
    const meta = [
      `size ${community.size}`,
      community.entityNames.length > 0
        ? `key entities: ${community.entityNames.slice(0, 8).join(", ")}`
        : "",
    ]
      .filter((part) => part.length > 0)
      .join("; ");
    lines.push(`- ${community.label} (${meta})${community.summary ? `: ${community.summary}` : ""}`);
  }
  return lines.length > 1 ? capBlock(lines, COMMUNITY_BLOCK_LIMIT) : "";
}

function buildWriterContext(
  selected: readonly EvidenceEntry[],
  graph: ReadonlyMap<string, number>,
  knowledge: ReadonlyMap<string, EntityView> = new Map(),
  communities: ReadonlyMap<string, CommunityView> = new Map(),
  scopeId = "",
): {
  context: string;
  sources: SourceRef[];
  graphBlock: string;
  knowledgeBlock: string;
  communitiesBlock: string;
} {
  const context = selected
    .map(
      (entry, index) =>
        `[${index + 1}] Source: ${entry.title}\n${entry.content.slice(0, 1800)}`,
    )
    .join("\n\n");
  const graphLines: string[] = [];
  const ranked = [...graph.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 12);
  if (ranked.length > 0) {
    graphLines.push("=== Entity Graph Context ===");
    for (const [name, weight] of ranked) {
      graphLines.push(`- ${name} (weight ${weight.toFixed(2)})`);
    }
  }
  return {
    context,
    sources: selected.map((entry, index) => sourceRef(entry, index + 1, scopeId)),
    graphBlock: graphLines.join("\n"),
    knowledgeBlock: buildKnowledgeBlock(knowledge),
    communitiesBlock: buildCommunityBlock(communities),
  };
}

// ---------------------------------------------------------------------------
// Streaming writer
// ---------------------------------------------------------------------------

async function* streamWriter(
  config: LlmConfig,
  body: Json,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    throw new Error(`Writer HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!response.body || !contentType.includes("text/event-stream")) {
    const data = (await response.json()) as Json;
    for (const chunk of chunkText(messageContent(data))) yield chunk;
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let closed = false;
  while (!closed) {
    const read = await reader.read();
    if (read.done) {
      buffer += decoder.decode();
      closed = true;
    } else {
      buffer += decoder.decode(read.value, { stream: true });
    }
    const lines = buffer.split(/\r?\n/u);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload) continue;
      if (payload === "[DONE]") {
        closed = true;
        break;
      }
      let parsed: Json;
      try {
        parsed = JSON.parse(payload) as Json;
      } catch {
        continue;
      }
      const delta = messageContent(parsed, true);
      if (delta.length > 0) yield delta;
    }
  }
  const rest = buffer.trim();
  if (rest.startsWith("data:")) {
    const payload = rest.slice(5).trim();
    if (payload && payload !== "[DONE]") {
      try {
        const delta = messageContent(JSON.parse(payload) as Json, true);
        if (delta.length > 0) yield delta;
      } catch {
        // Trailing partial line: ignore.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Researcher loop
// ---------------------------------------------------------------------------

interface LoopResult {
  summary: string;
  usedTool: boolean;
}

async function* researchLoop(
  ctx: ToolContext,
  config: LlmConfig,
  input: ResearchInput,
): AsyncGenerator<ChatFrame, LoopResult> {
  const maxIterations = input.mode === "deep" ? 6 : 2;
  let usedTool = false;
  let summary = "";
  const messages: Json[] = [
    { role: "system", content: researcherSystemPrompt(input.mode) },
    ...input.history.slice(-10).map((message) => ({
      role: message.role,
      content: message.content.slice(0, 1200),
    })),
    { role: "user", content: input.query },
  ];

  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    yield {
      status: {
        stage: "researching",
        message: `${input.mode === "deep" ? "Deep research" : "Research"} round ${iteration}/${maxIterations}…`,
      },
    };
    await tick();
    let data: Json;
    try {
      data = await llmJson(
        config,
        {
          model: config.model,
          temperature: 0.2,
          messages,
          tools: TOOL_DEFINITIONS,
          tool_choice: "auto",
        },
        input.signal,
      );
    } catch (error) {
      yield {
        thinking: `Researcher LLM unavailable (${error instanceof Error ? error.message : String(error)}); using direct Cortex retrieval.`,
      };
      break;
    }
    const choices = Array.isArray(data.choices) ? (data.choices as Json[]) : [];
    const message = (choices[0]?.message as Json | undefined) ?? {};
    const text = typeof message.content === "string" ? message.content.trim() : "";
    if (text.length > 0) {
      yield { thinking: text.slice(0, 400) };
    }
    const calls = Array.isArray(message.tool_calls) ? (message.tool_calls as Json[]) : [];
    if (calls.length === 0) break;
    messages.push(message);
    let finished = false;
    for (const call of calls) {
      const fn = (call.function as Json | undefined) ?? {};
      const name = typeof fn.name === "string" ? fn.name : "";
      if (!name) continue;
      const args = parseToolArgs(fn.arguments);
      usedTool = true;
      let outcome: ToolOutcome;
      try {
        if (name === "knowledge_search") outcome = await knowledgeSearch(ctx, args);
        else if (name === "entity_lookup") outcome = await entityLookup(ctx, args);
        else if (name === "read_document") outcome = await readDocument(ctx, args);
        else if (name === "community_search") outcome = await communitySearch(ctx, args);
        else if (name === "done") {
          summary = typeof args.summary === "string" ? args.summary : "";
          outcome = { summary: "research complete" };
          finished = true;
        } else outcome = { summary: `unknown tool ${name}` };
      } catch (error) {
        outcome = {
          summary: `${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      yield {
        tool_call: {
          tool: name,
          args,
          summary: outcome.summary.replace(/\s+/gu, " ").slice(0, 240),
        },
      };
      messages.push({
        role: "tool",
        tool_call_id: typeof call.id === "string" ? call.id : `call_${iteration}`,
        content: outcome.summary.slice(0, 6_000),
      });
      await tick();
      if (finished) break;
    }
    if (finished) break;
  }
  return { summary, usedTool };
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export async function* runRemoteResearch(
  input: ResearchInput,
): AsyncGenerator<ChatFrame> {
  const started = performance.now();
  const requestId = `req_${randomBytes(8).toString("hex")}`;
  const bank = new EvidenceBank();
  const graph = new Map<string, number>();
  const knowledge = new Map<string, EntityView>();
  const communities = new Map<string, CommunityView>();
  const access: CortexAccess = {
    cortexUrl: input.cortexUrl,
    ...(input.cortexApiKey ? { cortexApiKey: input.cortexApiKey } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  };
  const ctx: ToolContext = {
    access,
    scopeId: input.scopeIds && input.scopeIds.length > 0 ? ALL_SCOPES : input.scopeId,
    ...(input.scopeIds && input.scopeIds.length > 0 ? { scopeIds: [...input.scopeIds] } : {}),
    query: input.query,
    ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
    ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
    bank,
    graph,
    knowledge,
    communities,
    knownScopeIds: new Set<string>(),
    scopeBySourceUri: new Map<string, string>(),
  };

  yield {
    status: {
      stage: "connecting",
      message: `Connecting to the Cortex daemon (${input.mode} research)…`,
    },
  };
  await tick();
  yield {
    thinking: isFederated(ctx)
      ? `Scope set to ${input.scopeName}; recall federates across ${input.scopeIds ? input.scopeIds.length : "all"} scope(s).`
      : `Scope locked to ${input.scopeName} (${input.scopeId}); recall blast radius cannot leak across scopes.`,
  };

  if (input.resolution !== undefined) {
    yield {
      status: {
        stage: "searching",
        message: "Resolving opt-in applicability (cortex/resolution@1) over the authorized scopes…",
      },
    };
    await tick();
    let response: Json | undefined;
    try {
      response = await cortexJson(ctx.access, "/v1/recall", {
        method: "POST",
        body: JSON.stringify({
          ...recallScopeBody(ctx),
          query: input.query,
          k: input.k ?? 8,
          maxTokens: input.maxTokens ?? 2000,
          ...(input.asOfValid !== undefined ? { asOfValid: input.asOfValid } : {}),
          ...(input.asOfRecorded !== undefined ? { asOfRecorded: input.asOfRecorded } : {}),
          resolution: input.resolution,
        }),
      });
    } catch (error) {
      const code =
        typeof (error as { code?: unknown } | null)?.code === "string"
          ? (error as { code: string }).code
          : "stream_failed";
      yield {
        error: {
          code,
          message: error instanceof Error ? error.message : String(error),
        },
      };
      yield {
        done: {
          requestId,
          mode: "remote",
          nothingKnown: true,
          refused: true,
          elapsedMs: Number((performance.now() - started).toFixed(1)),
        },
      };
      return;
    }
    yield {
      tool_call: {
        tool: "cortex_recall",
        args: { ...recallScopeBody(ctx), query: input.query, resolution: input.resolution },
        summary: `resolution ${String(
          (response.resolution as Json | undefined)?.state ?? "unsupported",
        )}`,
      },
    };
    await tick();
    let view;
    if (response.resolution === undefined) {
      view = buildResolutionChatView({ resolution: undefined });
    } else {
      let resolution = response.resolution as Resolution;
      const allowedScopes =
        ctx.scopeIds && ctx.scopeIds.length > 0
          ? new Set(ctx.scopeIds)
          : ctx.scopeId !== ALL_SCOPES
            ? new Set([ctx.scopeId])
            : undefined;
      if (
        allowedScopes &&
        [...resolution.basis, ...resolution.alternatives].some(
          (ref) => !allowedScopes.has(ref.scopeId),
        )
      ) {
        resolution = withheldResolution(resolution);
      }
      const items = Array.isArray(response.items)
        ? (response.items as Array<Record<string, unknown>>)
        : [];
      view = buildResolutionChatView({
        resolution,
        items,
        ...(typeof response.status === "string" ? { status: response.status } : {}),
        ...(typeof response.abstentionReason === "string"
          ? { abstentionReason: response.abstentionReason }
          : {}),
      });
    }
    yield {
      thinking: `cortex_recall resolution=${view.state}${view.reason ? ` (${view.reason})` : ""}; instruction false.`,
    };
    yield {
      cortex_trace: {
        verb: "cortex_recall",
        ms: Number((performance.now() - started).toFixed(1)),
        evidenceCount: view.sources.filter((source) => source.type === "evidence").length,
        beliefCount: view.sources.filter((source) => source.type === "belief").length,
        contestedCount: view.state === "contested" ? 2 : 0,
        scopeId: input.scopeId,
      },
    };
    await tick();
    yield {
      resolution: view.resolution as unknown as Record<string, unknown>,
    };
    if (view.sources.length > 0) {
      yield { sources: view.sources };
      yield {
        evidence: {
          items: view.sources
            .filter((source) => source.type === "evidence")
            .map((source) => ({
              id: source.id,
              title: source.title,
              integrity: source.integrity,
              contentHash: source.contentHash,
              quoteVerified: Boolean(source.quote),
              ...(source.sourceUri ? { sourceUri: source.sourceUri } : {}),
            })),
        },
      };
    }
    yield {
      status: {
        stage: "composing",
        message: view.nothingKnown
          ? "Nothing known — withholding a resolution conclusion…"
          : `Rendering ${view.state} resolution…`,
      },
    };
    await tick();
    for (const chunk of chunkText(view.markdown)) {
      yield { content: chunk };
      await tick();
    }
    yield {
      done: {
        requestId,
        mode: "remote",
        ...(view.nothingKnown ? { nothingKnown: true, refused: true } : {}),
        elapsedMs: Number((performance.now() - started).toFixed(1)),
      },
    };
    return;
  }

  const config = llmConfig(input.env);
  let researcherSummary = "";
  let usedTool = false;
  if (config) {
    const loop = yield* researchLoop(ctx, config, input);
    researcherSummary = loop.summary;
    usedTool = loop.usedTool;
  }

  // Safety net: never hand the writer an empty bank because the model was
  // quiet. Fallback retrieval also resolves pronoun-only follow-ups.
  if (!usedTool || bank.size === 0) {
    yield {
      status: {
        stage: "searching",
        message: "Direct Cortex retrieval: recall + entity graph over the question…",
      },
    };
    const queries = fallbackQueries(input.query, input.history);
    const search = await knowledgeSearch(ctx, { queries });
    yield {
      tool_call: {
        tool: "knowledge_search",
        args: { queries },
        summary: search.summary.replace(/\s+/gu, " ").slice(0, 240),
      },
    };
    await tick();
    const subject = resolveSubject(input.query, input.history);
    const entity = await entityLookup(ctx, { names: [subject] });
    yield {
      tool_call: {
        tool: "entity_lookup",
        args: { names: [subject] },
        summary: entity.summary.replace(/\s+/gu, " ").slice(0, 240),
      },
    };
    if (researcherSummary.length === 0) {
      researcherSummary = `Fallback retrieval over ${queries.length} query(ies).`;
    }
  }

  yield {
    cortex_trace: {
      verb: "cortex_research",
      ms: Number((performance.now() - started).toFixed(1)),
      evidenceCount: bank.list().filter((entry) => entry.type !== "belief").length,
      beliefCount: bank.list().filter((entry) => entry.type === "belief").length,
      contestedCount: bank
        .list()
        .filter((entry) => entry.type === "belief" && entry.standing === "contested").length,
      scopeId: input.scopeId,
    },
  };
  await tick();

  const selected = selectDiverseSources(bank.list(), input.mode);
  const sources = selected.map((entry, index) => sourceRef(entry, index + 1, input.scopeId));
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
          : input.mode === "deep"
            ? `Writing the research report from ${sources.length} diverse source(s)…`
            : `Writing the grounded answer from ${sources.length} source(s)…`,
    },
  };
  await tick();

  let streamed = false;
  if (config && sources.length > 0) {
    if (researcherSummary.length > 0) {
      yield { thinking: `Researcher summary: ${researcherSummary.slice(0, 300)}` };
    }
    const selectedEntries = selectDiverseSources(bank.list(), input.mode);
    const { context, graphBlock, knowledgeBlock, communitiesBlock } = buildWriterContext(
      selectedEntries,
      graph,
      knowledge,
      communities,
      input.scopeId,
    );
    const userContent = [
      ...(knowledgeBlock ? [knowledgeBlock, ""] : []),
      ...(graphBlock ? [graphBlock, ""] : []),
      ...(communitiesBlock ? [communitiesBlock, ""] : []),
      "=== Evidence ===",
      context,
      "",
      `Scope: ${input.scopeName}`,
      `Question: ${input.query}`,
    ].join("\n");
    const writerMessages: Json[] = [
      { role: "system", content: writerSystemPrompt(input.mode) },
      ...input.history.slice(-6).map((message) => ({
        role: message.role,
        content: message.content.slice(0, 1200),
      })),
      { role: "user", content: userContent },
    ];
    try {
      const stream = streamWriter(
        config,
        {
          model: config.model,
          temperature: 0.2,
          stream: true,
          messages: writerMessages,
        },
        input.signal,
      );
      for await (const delta of stream) {
        streamed = true;
        yield { content: delta };
      }
    } catch (error) {
      yield {
        thinking: `Writer failed (${error instanceof Error ? error.message : String(error)}); falling back to an extractive cited answer.`,
      };
      streamed = false;
    }
  }

  if (!streamed) {
    const answer = extractiveAnswer(input.query, input.scopeName, sources, input.mode === "deep");
    for (const chunk of chunkText(answer)) {
      yield { content: chunk };
      await tick();
    }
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
