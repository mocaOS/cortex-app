/**
 * Multi-scope read projections: one graph core, one document list, one entity
 * lookup and one community search merged over an ordered set of scopes.
 *
 * Contract: `docs/v2/20-MULTI-SCOPE-SEARCH.md` §4. Every function here is a
 * **pure read**: the per-scope work is delegated to the existing single-scope
 * readers (`queryGraphCore`, `listScopeDocuments`, `engine.lookupEntity`,
 * `engine.searchCommunities`), then the rows are stamped with their owning
 * `scopeId` and merged deterministically in JS.
 *
 * Two invariants ride on the merge:
 *
 * 1. **Zero synthetic cross-scope edges.** A graph core keeps an edge only when
 *    both endpoints were selected *from the same scope*, so two scopes that
 *    happen to share an entity name (`"AuthService"` in `scope:repo-a` and
 *    `scope:repo-b`) never become connected by the merge.
 * 2. **Deterministic order.** Every merged list sorts on `scopeId`/`id`
 *    tie-breakers, so identical inputs produce byte-identical output.
 *
 * The merged envelopes always report `scopeId: "*"` plus the ordered
 * `scopesQueried` list — including when exactly one scope was requested, so a
 * caller can tell the multi-scope projection from the single-scope reader.
 */

import {
  listScopeDocuments,
  queryGraphCore,
  type GraphCoreEdge,
  type GraphCoreNode,
  type GraphCoreOptions,
  type GraphCoreResult,
  type GraphCoreStats,
  type ScopeDocumentSummary,
  type ScopeDocumentsCoverage,
  type ScopeDocumentsOptions,
  type ScopeDocumentsResult,
} from "./graph-queries.ts";
import type { DatabaseHandle } from "./sqlite.ts";
import type {
  CommunitySearchHit,
  CommunitySearchResult,
  EntityLookupMatch,
  EntityLookupResult,
} from "./types.ts";

/** Envelope marker shared with the multi-scope recall contract. */
export const MULTI_SCOPE_WILDCARD = "*" as const;

/** Mirrors `queryGraphCore` bounds so the merge can never widen them. */
const CORE_DEFAULT_LIMIT = 120;
const CORE_MAX_LIMIT = 500;
/** Edge budget of the merged core: `limit * 4` with a 600 floor. */
const CORE_EDGE_MULTIPLIER = 4;
const CORE_EDGE_FLOOR = 600;

/** Bounds of the merged document page. */
const DOCUMENTS_DEFAULT_LIMIT = 50;
const DOCUMENTS_MAX_LIMIT = 500;
/**
 * Per-scope over-fetch bound for a paginated merge. A scope is asked for
 * `offset + limit` rows so the merged slice starts at the right global offset;
 * the window is capped so a deep page never scans an unbounded page per scope.
 */
const DOCUMENTS_WINDOW_MAX = 2_000;
const DOCUMENTS_OFFSET_MAX = 1_000_000_000;

/** Bounds of the merged lookup lists. */
const ENTITY_DEFAULT_LIMIT = 10;
const ENTITY_MAX_LIMIT = 100;
const COMMUNITY_DEFAULT_LIMIT = 8;
const COMMUNITY_MAX_LIMIT = 100;

/** A `ScopeDocumentSummary` that carries its owning scope. */
export type ScopedScopeDocumentSummary = ScopeDocumentSummary & { scopeId: string };
/** An `EntityLookupMatch` that carries its owning scope. */
export type ScopedEntityLookupMatch = EntityLookupMatch & { scopeId: string };
/** A `CommunitySearchHit` that carries its owning scope. */
export type ScopedCommunitySearchHit = CommunitySearchHit & { scopeId: string };

/** One scope's single-scope lookup result, as produced by `engine.lookupEntity`. */
export interface PerScopeEntityLookup {
  scopeId: string;
  result: EntityLookupResult;
}

/** One scope's single-scope search result, as produced by `engine.searchCommunities`. */
export interface PerScopeCommunitySearch {
  scopeId: string;
  result: CommunitySearchResult;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value);
  return Math.max(min, Math.min(raw, max));
}

/** Deduplicates scope ids while preserving the caller's order. */
function dedupeScopes(scopeIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const scopeId of scopeIds) {
    if (seen.has(scopeId)) continue;
    seen.add(scopeId);
    out.push(scopeId);
  }
  return out;
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  const raw = limit === undefined || !Number.isFinite(limit) ? fallback : Math.trunc(limit);
  return Math.max(1, Math.min(max, raw));
}

function emptyCoreStats(): GraphCoreStats {
  return {
    documents: 0,
    evidence: 0,
    beliefs: 0,
    entities: 0,
    relations: 0,
    connectedEntities: 0,
    embeddedEvidence: 0,
    enrichedEvidence: 0,
    skippedLowSignalEvidence: 0,
    unenrichedEvidence: 0,
    enrichedDocuments: 0,
    unenrichedDocuments: 0,
    graphComplete: false,
  };
}

function addCoreStats(total: GraphCoreStats, stats: GraphCoreStats): void {
  total.documents += stats.documents;
  total.evidence += stats.evidence;
  total.beliefs += stats.beliefs;
  total.entities += stats.entities;
  total.relations += stats.relations;
  total.connectedEntities += stats.connectedEntities;
  total.embeddedEvidence += stats.embeddedEvidence;
  total.enrichedEvidence += stats.enrichedEvidence;
  total.skippedLowSignalEvidence += stats.skippedLowSignalEvidence;
  total.unenrichedEvidence += stats.unenrichedEvidence;
  total.enrichedDocuments += stats.enrichedDocuments;
  total.unenrichedDocuments += stats.unenrichedDocuments;
}

function emptyCoverage(): ScopeDocumentsCoverage {
  return {
    totalDocuments: 0,
    tierDDocuments: 0,
    partialDocuments: 0,
    embeddedDocuments: 0,
    basicDocuments: 0,
    skippedLowSignalDocuments: 0,
    unenrichedDocuments: 0,
    totalChunks: 0,
    embeddedChunks: 0,
    enrichedChunks: 0,
    skippedLowSignalChunks: 0,
    unenrichedChunks: 0,
    graphComplete: false,
  };
}

function addCoverage(total: ScopeDocumentsCoverage, coverage: ScopeDocumentsCoverage): void {
  total.totalDocuments += coverage.totalDocuments;
  total.tierDDocuments += coverage.tierDDocuments;
  total.partialDocuments += coverage.partialDocuments;
  total.embeddedDocuments += coverage.embeddedDocuments;
  total.basicDocuments += coverage.basicDocuments;
  total.skippedLowSignalDocuments += coverage.skippedLowSignalDocuments;
  total.unenrichedDocuments += coverage.unenrichedDocuments;
  total.totalChunks += coverage.totalChunks;
  total.embeddedChunks += coverage.embeddedChunks;
  total.enrichedChunks += coverage.enrichedChunks;
  total.skippedLowSignalChunks += coverage.skippedLowSignalChunks;
  total.unenrichedChunks += coverage.unenrichedChunks;
}

function stampNode(scopeId: string, node: GraphCoreNode): GraphCoreNode {
  return { ...node, scopeId };
}

function stampEdge(scopeId: string, edge: GraphCoreEdge): GraphCoreEdge {
  return { ...edge, scopeId };
}

/**
 * Global core graph over an ordered scope set.
 *
 * Each scope is read with the unchanged single-scope `queryGraphCore`; the
 * per-scope node pages are then re-ranked globally by
 * `(degree DESC, docFreq DESC, scopeId ASC, id ASC)` and truncated to `limit`.
 * Edges are kept **only** when both endpoints were selected from the same
 * scope — the merge never invents a cross-scope relation, even when two scopes
 * share an entity name.
 *
 * `stats` sums every per-scope counter; `graphComplete` is recomputed from the
 * merged totals (`evidence > 0 && unenrichedEvidence === 0`), never trusted
 * from a single scope.
 *
 * The merge re-ranks only the rows each single-scope reader already selected
 * (its typed-first page of `limit` nodes) — the global sort never widens a
 * per-scope scan. Edges keep each scope's own deterministic single-scope order,
 * concatenated in `scopesQueried` order.
 */
export function queryGraphCoreAcrossScopes(
  db: DatabaseHandle,
  scopeIds: readonly string[],
  options: GraphCoreOptions = {},
): GraphCoreResult {
  const scopes = dedupeScopes(scopeIds);
  const limit = clampInt(options.limit, CORE_DEFAULT_LIMIT, 1, CORE_MAX_LIMIT);
  const connectedOnly = options.connectedOnly ?? true;
  const maxEdges = Math.max(
    0,
    Math.trunc(options.maxEdges ?? Math.max(limit * CORE_EDGE_MULTIPLIER, CORE_EDGE_FLOOR)),
  );

  if (scopes.length === 0) {
    return {
      scopeId: MULTI_SCOPE_WILDCARD,
      scopesQueried: [],
      connectedOnly,
      limit,
      nodes: [],
      edges: [],
      stats: emptyCoreStats(),
    };
  }

  const perScope = scopes.map((scopeId) => {
    const result = queryGraphCore(db, scopeId, { ...options, limit });
    return {
      scopeId,
      nodes: result.nodes.map((node) => stampNode(scopeId, node)),
      edges: result.edges.map((edge) => stampEdge(scopeId, edge)),
      stats: result.stats,
    };
  });

  // Global top-K selection. Every node carries its owning scope, so the sort
  // key is fully determined even when two scopes host the same entity name.
  const candidates: GraphCoreNode[] = [];
  for (const entry of perScope) candidates.push(...entry.nodes);
  candidates.sort((a, b) => {
    if (a.degree !== b.degree) return b.degree - a.degree;
    if (a.docFreq !== b.docFreq) return b.docFreq - a.docFreq;
    const scopeOrder = (a.scopeId ?? "").localeCompare(b.scopeId ?? "");
    if (scopeOrder !== 0) return scopeOrder;
    return a.id.localeCompare(b.id);
  });
  const nodes = candidates.slice(0, limit);

  const selectedByScope = new Map<string, Set<string>>();
  for (const node of nodes) {
    const scopeId = node.scopeId ?? "";
    let selected = selectedByScope.get(scopeId);
    if (!selected) {
      selected = new Set<string>();
      selectedByScope.set(scopeId, selected);
    }
    selected.add(node.id);
  }

  // Intra-scope edges only. Dedupe on `(scopeId, edgeId)` so two scopes that
  // derive the same deterministic edge id keep their own edge.
  const edges: GraphCoreEdge[] = [];
  const seenEdges = new Set<string>();
  for (const entry of perScope) {
    const selected = selectedByScope.get(entry.scopeId);
    if (!selected || selected.size === 0) continue;
    for (const edge of entry.edges) {
      if (edges.length >= maxEdges) break;
      if (!selected.has(edge.source) || !selected.has(edge.target)) continue;
      const key = `${entry.scopeId}\u0000${edge.id}`;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      edges.push(edge);
    }
    if (edges.length >= maxEdges) break;
  }

  const stats = emptyCoreStats();
  for (const entry of perScope) addCoreStats(stats, entry.stats);
  stats.graphComplete = stats.evidence > 0 && stats.unenrichedEvidence === 0;

  return {
    scopeId: MULTI_SCOPE_WILDCARD,
    scopesQueried: [...scopes],
    connectedOnly,
    limit,
    nodes,
    edges,
    stats,
  };
}

/**
 * Document list over an ordered scope set.
 *
 * Each scope is queried with the unchanged single-scope `listScopeDocuments`,
 * over-fetching `offset + limit` rows at offset 0 so the merged slice can start
 * at the caller's global offset. The merged rows sort by
 * `(recordedAt DESC, scopeId ASC, sourceUri ASC)`, `total` sums each scope's
 * filtered total, and `coverage` sums the scope-wide counters of every queried
 * scope (then recomputes `graphComplete` from the merged totals).
 *
 * The over-fetch window is bounded (`offset + limit`, capped at 2000) *and*
 * each scope keeps its own documented page cap, so a merged page is honest
 * about the rows it could see instead of silently widening a per-scope scan.
 */
export function listScopeDocumentsAcrossScopes(
  db: DatabaseHandle,
  scopeIds: readonly string[],
  options: ScopeDocumentsOptions = {},
): ScopeDocumentsResult {
  const scopes = dedupeScopes(scopeIds);
  const limit = clampInt(options.limit, DOCUMENTS_DEFAULT_LIMIT, 1, DOCUMENTS_MAX_LIMIT);
  const offset = clampInt(options.offset, 0, 0, DOCUMENTS_OFFSET_MAX);

  if (scopes.length === 0) {
    return {
      scopeId: MULTI_SCOPE_WILDCARD,
      scopesQueried: [],
      total: 0,
      limit,
      offset,
      documents: [],
      coverage: emptyCoverage(),
    };
  }

  const window = Math.min(DOCUMENTS_WINDOW_MAX, offset + limit);
  const merged: ScopedScopeDocumentSummary[] = [];
  const coverage = emptyCoverage();
  let total = 0;
  for (const scopeId of scopes) {
    const result = listScopeDocuments(db, scopeId, { ...options, limit: window, offset: 0 });
    total += result.total;
    addCoverage(coverage, result.coverage);
    for (const document of result.documents) merged.push({ ...document, scopeId });
  }
  coverage.graphComplete = coverage.totalChunks > 0 && coverage.unenrichedChunks === 0;

  merged.sort((a, b) => {
    if (a.recordedAt !== b.recordedAt) return b.recordedAt - a.recordedAt;
    const scopeOrder = (a.scopeId ?? "").localeCompare(b.scopeId ?? "");
    if (scopeOrder !== 0) return scopeOrder;
    return (a.sourceUri ?? "").localeCompare(b.sourceUri ?? "");
  });

  const documents = merged.slice(offset, offset + limit);
  return {
    scopeId: MULTI_SCOPE_WILDCARD,
    scopesQueried: [...scopes],
    total,
    limit,
    offset,
    documents,
    coverage,
  };
}

function compareEntityMatches(
  a: { scopeId: string; exact: number; match: EntityLookupMatch },
  b: { scopeId: string; exact: number; match: EntityLookupMatch },
): number {
  if (a.exact !== b.exact) return b.exact - a.exact;
  if (a.match.relationCount !== b.match.relationCount) {
    return b.match.relationCount - a.match.relationCount;
  }
  if (a.match.docFreq !== b.match.docFreq) return b.match.docFreq - a.match.docFreq;
  const scopeOrder = a.scopeId.localeCompare(b.scopeId);
  if (scopeOrder !== 0) return scopeOrder;
  return a.match.id.localeCompare(b.match.id);
}

/**
 * Merge of per-scope `lookupEntity` results.
 *
 * Exact normalized-name matches rank above substring matches, then
 * `relationCount DESC`, `docFreq DESC`, `scopeId ASC`, `id ASC`. Every match is
 * stamped with its owning scope and the list is capped at `limit`
 * (default 10, bounded to `1..100`).
 */
export function mergeEntityLookupsAcrossScopes(
  perScopeResults: ReadonlyArray<PerScopeEntityLookup>,
  query: string,
  limit?: number,
): EntityLookupResult & { scopesQueried: string[] } {
  const qNorm = query.trim().toLowerCase();
  const cap = clampLimit(limit, ENTITY_DEFAULT_LIMIT, ENTITY_MAX_LIMIT);
  const ranked: Array<{ scopeId: string; exact: number; match: ScopedEntityLookupMatch }> = [];
  for (const entry of perScopeResults) {
    for (const match of entry.result.matches) {
      ranked.push({
        scopeId: entry.scopeId,
        exact: match.normalizedName === qNorm ? 1 : 0,
        match: { ...match, scopeId: entry.scopeId },
      });
    }
  }
  ranked.sort(compareEntityMatches);
  const matches: EntityLookupMatch[] = ranked.slice(0, cap).map((entry) => entry.match);
  return {
    scopeId: MULTI_SCOPE_WILDCARD,
    scopesQueried: perScopeResults.map((entry) => entry.scopeId),
    query,
    matches,
  };
}

function compareCommunityHits(
  a: { scopeId: string; match: CommunitySearchHit },
  b: { scopeId: string; match: CommunitySearchHit },
): number {
  if (a.match.score !== b.match.score) return b.match.score - a.match.score;
  if (a.match.size !== b.match.size) return b.match.size - a.match.size;
  const scopeOrder = a.scopeId.localeCompare(b.scopeId);
  if (scopeOrder !== 0) return scopeOrder;
  return a.match.id.localeCompare(b.match.id);
}

/**
 * Merge of per-scope `searchCommunities` results.
 *
 * Hits sort by `(score DESC, size DESC, scopeId ASC, id ASC)`, every hit is
 * stamped with its owning scope, `totalCommunities` sums the detected cluster
 * count of every queried scope, and the list is capped at `limit`
 * (default 8, bounded to `1..100`).
 */
export function mergeCommunitySearchesAcrossScopes(
  perScopeResults: ReadonlyArray<PerScopeCommunitySearch>,
  query: string,
  limit?: number,
): CommunitySearchResult & { scopesQueried: string[] } {
  const cap = clampLimit(limit, COMMUNITY_DEFAULT_LIMIT, COMMUNITY_MAX_LIMIT);
  const ranked: Array<{ scopeId: string; match: ScopedCommunitySearchHit }> = [];
  let totalCommunities = 0;
  for (const entry of perScopeResults) {
    totalCommunities += entry.result.totalCommunities;
    for (const match of entry.result.matches) {
      ranked.push({ scopeId: entry.scopeId, match: { ...match, scopeId: entry.scopeId } });
    }
  }
  ranked.sort(compareCommunityHits);
  const matches: CommunitySearchHit[] = ranked.slice(0, cap).map((entry) => entry.match);
  return {
    scopeId: MULTI_SCOPE_WILDCARD,
    scopesQueried: perScopeResults.map((entry) => entry.scopeId),
    query,
    totalCommunities,
    matches,
  };
}
