/**
 * Multi-scope read projections: one graph core, one document list, one entity
 * lookup and one community search merged over an ordered set of scopes.
 *
 * Contract: `docs/v2/20-MULTI-SCOPE-SEARCH.md` §4. Every function here is a
 * read projection: **no new mutations** are introduced. The per-scope work is
 * delegated to the existing single-scope readers (`queryGraphCore`,
 * `listScopeDocuments`, `engine.lookupEntity`, `engine.searchCommunities`),
 * then the rows are stamped with their owning `scopeId` and merged
 * deterministically in JS. `queryGraphCore` still lazily populates its derived
 * `entity_degrees` cache on a first call, exactly as the single-scope path does.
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
  listScopeDocumentsForMerge,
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
import { normalizeValueText } from "./crypto.ts";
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

/**
 * Bounds of the merged document page. `DOCUMENTS_MAX_LIMIT` mirrors
 * `graph-queries.ts`'s own page cap (`DOCUMENTS_MAX_LIMIT = 200`), so the
 * echoed `limit` is a page this projection can actually deliver.
 */
const DOCUMENTS_DEFAULT_LIMIT = 50;
const DOCUMENTS_MAX_LIMIT = 200;
/**
 * Rows per single-scope page while a multi-scope merge over-fetches. Each scope
 * is paged in this many rows until it has contributed the `offset + limit` rows
 * the merged slice needs (or the scope runs out), because `listScopeDocuments`
 * itself clamps `limit` to this same ceiling — a single call with
 * `limit: offset + limit` would silently drop every row past 200.
 */
const DOCUMENTS_PAGE_SIZE = 200;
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

/**
 * Deduplicates per-scope result entries by `scopeId`, preserving the first
 * occurrence, so a duplicated scope argument can never double-count a match, a
 * community total or a `scopesQueried` entry.
 */
function dedupePerScope<T extends { scopeId: string }>(entries: ReadonlyArray<T>): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of entries) {
    if (seen.has(entry.scopeId)) continue;
    seen.add(entry.scopeId);
    out.push(entry);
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
  if (coverage.vision) {
    if (!total.vision) {
      total.vision = {
        documentsWithImages: 0,
        imagesTotal: 0,
        imagesCaptioned: 0,
        imagesSkippedLowSignal: 0,
        imagesFailed: 0,
        imagesFailedRetryable: 0,
        imagesFailedPermanent: 0,
        imagesPending: 0,
        visionComplete: false,
        visionSettled: false,
      };
    }
    const vision = total.vision;
    const part = coverage.vision;
    vision.documentsWithImages += part.documentsWithImages;
    vision.imagesTotal += part.imagesTotal;
    vision.imagesCaptioned += part.imagesCaptioned;
    vision.imagesSkippedLowSignal += part.imagesSkippedLowSignal;
    vision.imagesFailed += part.imagesFailed;
    vision.imagesFailedRetryable =
      (vision.imagesFailedRetryable ?? 0) + (part.imagesFailedRetryable ?? 0);
    vision.imagesFailedPermanent =
      (vision.imagesFailedPermanent ?? 0) + (part.imagesFailedPermanent ?? 0);
    vision.imagesPending += part.imagesPending;
  }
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
 * per-scope scan. Without an explicit `maxEdges` every intra-scope edge with
 * both endpoints selected is kept (no arbitrary cap); with one, the kept edges
 * are ranked by `(weight DESC, scopeId ASC, id ASC)` across *all* scopes and
 * only then sliced, so a later scope is never dropped wholesale.
 */
export function queryGraphCoreAcrossScopes(
  db: DatabaseHandle,
  scopeIds: readonly string[],
  options: GraphCoreOptions = {},
): GraphCoreResult {
  const scopes = dedupeScopes(scopeIds);
  const limit = clampInt(options.limit, CORE_DEFAULT_LIMIT, 1, CORE_MAX_LIMIT);
  const connectedOnly = options.connectedOnly ?? true;
  // `undefined` means "no budget": every intra-scope edge is kept, matching the
  // single-scope `queryGraphCore` contract (its own 1500 default only bounds
  // the per-scope SQL page, never the merged projection).
  const edgeBudget =
    options.maxEdges === undefined || !Number.isFinite(options.maxEdges)
      ? undefined
      : Math.max(0, Math.trunc(options.maxEdges));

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
  const keptEdges: GraphCoreEdge[] = [];
  const seenEdges = new Set<string>();
  for (const entry of perScope) {
    const selected = selectedByScope.get(entry.scopeId);
    if (!selected || selected.size === 0) continue;
    for (const edge of entry.edges) {
      if (!selected.has(edge.source) || !selected.has(edge.target)) continue;
      const key = `${entry.scopeId}\u0000${edge.id}`;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      keptEdges.push(edge);
    }
  }

  // An explicit `maxEdges` is a *global* budget: rank by weight across every
  // scope first, so a heavy edge in the last scope is never starved by the page
  // order of the first one.
  let edges: GraphCoreEdge[] = keptEdges;
  if (edgeBudget !== undefined) {
    edges = [...keptEdges]
      .sort(
        (a, b) =>
          b.weight - a.weight ||
          (a.scopeId ?? "").localeCompare(b.scopeId ?? "") ||
          a.id.localeCompare(b.id),
      )
      .slice(0, edgeBudget);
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
 * `limit` is clamped to `1..200`, mirroring the single-scope reader's own page
 * cap (`listScopeDocuments` clamps `limit` to `DOCUMENTS_MAX_LIMIT = 200`).
 *
 * **One scope** delegates straight to `listScopeDocuments` with the caller's
 * own `offset` and `limit`, so single-scope pagination is exact at any depth
 * (a deep page is a SQL `OFFSET`, never a truncated in-memory window).
 *
 * **Several scopes** page each scope in `DOCUMENTS_PAGE_SIZE`-row chunks until
 * that scope has contributed `offset + limit` rows (bounded by its own filtered
 * `total`), merge, sort by `(recordedAt DESC, scopeId ASC, sourceUri ASC)` and
 * then slice `[offset, offset + limit)`. Paging — rather than one over-fetch —
 * is what keeps a page past row 200 exact, because a single
 * `listScopeDocuments({ limit: offset + limit })` call would be clamped to 200
 * and silently drop the middle of the merged list.
 *
 * `total` and `coverage` are summed exactly once per queried scope (from that
 * scope's first page); `coverage` stays scope-wide, so it describes the whole
 * merged corpus rather than the requested page or filter. `graphComplete` is
 * recomputed from the merged totals.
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

  const stampAll = (documents: readonly ScopeDocumentSummary[], scopeId: string) =>
    documents.map((document): ScopedScopeDocumentSummary => ({ ...document, scopeId }));

  // Single scope: the unchanged reader already pages exactly, so delegate.
  if (scopes.length === 1) {
    const scopeId = scopes[0]!;
    const result = listScopeDocuments(db, scopeId, { ...options, limit, offset });
    return {
      scopeId: MULTI_SCOPE_WILDCARD,
      scopesQueried: [scopeId],
      total: result.total,
      limit,
      offset,
      documents: stampAll(result.documents, scopeId),
      coverage: result.coverage,
    };
  }

  const needed = offset + limit;
  const merged: ScopedScopeDocumentSummary[] = [];
  const coverage = emptyCoverage();
  let total = 0;
  for (const scopeId of scopes) {
    let collected = 0;
    let pageOffset = 0;
    // Starts at `needed` and is lowered to the scope's own filtered total once
    // the first page reports it; a scope can never contribute more rows than
    // it matches.
    let scopeTarget = needed;
    let firstPage = true;
    while (collected < scopeTarget) {
      const pageSize = Math.min(DOCUMENTS_PAGE_SIZE, scopeTarget - collected);
      // Coverage is requested once per deduplicated scope (its first page); the
      // warm snapshot cache makes subsequent pages' coverage copy unnecessary.
      const page = listScopeDocumentsForMerge(
        db,
        scopeId,
        {
          ...options,
          limit: pageSize,
          offset: pageOffset,
        },
        firstPage,
      );
      if (firstPage) {
        total += page.total;
        addCoverage(coverage, page.coverage);
        scopeTarget = Math.min(needed, page.total);
        firstPage = false;
      }
      if (page.documents.length === 0) break;
      merged.push(...stampAll(page.documents, scopeId));
      collected += page.documents.length;
      pageOffset += page.documents.length;
      if (page.documents.length < pageSize) break;
      if (pageOffset >= page.total) break;
    }
  }
  coverage.graphComplete = coverage.totalChunks > 0 && coverage.unenrichedChunks === 0;
  if (coverage.vision) {
    const vision = coverage.vision;
    vision.visionComplete =
      vision.imagesTotal > 0 &&
      vision.imagesCaptioned + vision.imagesSkippedLowSignal >= vision.imagesTotal;
    vision.visionSettled =
      vision.imagesTotal > 0 &&
      vision.imagesPending === 0 &&
      vision.imagesFailedRetryable === 0;
  }

  merged.sort((a, b) => {
    if (a.recordedAt !== b.recordedAt) return b.recordedAt - a.recordedAt;
    const scopeOrder = a.scopeId.localeCompare(b.scopeId);
    if (scopeOrder !== 0) return scopeOrder;
    return a.sourceUri.localeCompare(b.sourceUri);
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
 * Exact matches rank above substring matches, then `relationCount DESC`,
 * `docFreq DESC`, `scopeId ASC`, `id ASC`. "Exact" is judged with the same
 * `normalizeValueText` the engine's `lookupEntity` uses, so `"Škoda Auto"`,
 * `"skoda-auto"` and an alias spelled either way all compare equal to the
 * normalized query. Every match is stamped with its owning scope, duplicate
 * `scopeId` entries are collapsed to their first occurrence (so a repeated
 * scope cannot double-count its `scopesQueried` or matches), and the list is
 * capped at `limit` (default 10, bounded to `1..100`).
 */
export function mergeEntityLookupsAcrossScopes(
  perScopeResults: ReadonlyArray<PerScopeEntityLookup>,
  query: string,
  limit?: number,
): EntityLookupResult & { scopesQueried: string[] } {
  const qNorm = normalizeValueText(query);
  const cap = clampLimit(limit, ENTITY_DEFAULT_LIMIT, ENTITY_MAX_LIMIT);
  const entries = dedupePerScope(perScopeResults);
  const ranked: Array<{ scopeId: string; exact: number; match: ScopedEntityLookupMatch }> = [];
  for (const entry of entries) {
    for (const match of entry.result.matches) {
      const exact =
        match.normalizedName === qNorm ||
        normalizeValueText(match.name) === qNorm ||
        (match.aliases ?? []).some((alias) => normalizeValueText(alias) === qNorm);
      ranked.push({
        scopeId: entry.scopeId,
        exact: exact ? 1 : 0,
        match: { ...match, scopeId: entry.scopeId },
      });
    }
  }
  ranked.sort(compareEntityMatches);
  const matches: EntityLookupMatch[] = ranked.slice(0, cap).map((entry) => entry.match);
  return {
    scopeId: MULTI_SCOPE_WILDCARD,
    scopesQueried: entries.map((entry) => entry.scopeId),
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
 * (default 8, bounded to `1..100`). Duplicate `scopeId` entries are collapsed
 * to their first occurrence, so a repeated scope is neither counted twice nor
 * merged twice.
 */
export function mergeCommunitySearchesAcrossScopes(
  perScopeResults: ReadonlyArray<PerScopeCommunitySearch>,
  query: string,
  limit?: number,
): CommunitySearchResult & { scopesQueried: string[] } {
  const cap = clampLimit(limit, COMMUNITY_DEFAULT_LIMIT, COMMUNITY_MAX_LIMIT);
  const entries = dedupePerScope(perScopeResults);
  const ranked: Array<{ scopeId: string; match: ScopedCommunitySearchHit }> = [];
  let totalCommunities = 0;
  for (const entry of entries) {
    totalCommunities += entry.result.totalCommunities;
    for (const match of entry.result.matches) {
      ranked.push({ scopeId: entry.scopeId, match: { ...match, scopeId: entry.scopeId } });
    }
  }
  ranked.sort(compareCommunityHits);
  const matches: CommunitySearchHit[] = ranked.slice(0, cap).map((entry) => entry.match);
  return {
    scopeId: MULTI_SCOPE_WILDCARD,
    scopesQueried: entries.map((entry) => entry.scopeId),
    query,
    totalCommunities,
    matches,
  };
}
