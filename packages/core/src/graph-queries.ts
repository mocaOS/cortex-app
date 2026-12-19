/**
 * Read-side graph and document projections for interactive surfaces.
 *
 * Everything here is a *read*: no signing, no audit rows and no schema change.
 * The queries are written for large scopes (10^5 entities, 10^6 relations) —
 * selection, ranking and paging happen in SQLite, so a 50k-entity scope never
 * crosses the JS bridge just to be sorted in memory.
 *
 * The Auto-KG layer (`auto_entity_links` / `auto_entity_stats`) stays derived:
 * `promoteAutoGraphUncapped()` lifts *all* clean auto names (no arbitrary head)
 * into the curated `entities` / `relations` tables, and the query helpers here
 * project the result as a fast core graph, a neighborhood around one node, or
 * the document list behind it.
 */

import { isNoiseAutoEntity } from "./auto-graph.ts";
import { normalizeValueText, sha256Hex } from "./crypto.ts";
import type { WriteGateway } from "./gateway.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";
import {
  readVisionCoverage,
  readVisionDocumentCounts,
  type VisionCoverageSummary,
  type VisionDocumentCounts,
} from "./vision-store.ts";

export interface GraphCoreNode {
  id: string;
  name: string;
  normalizedName: string;
  kind?: string;
  /** Enriched entity description, when stored by the LLM layer. */
  description?: string;
  /** Known surface-form aliases for the entity, when enriched. */
  aliases?: string[];
  degree: number;
  docFreq: number;
  /**
   * Owning scope of this node. Stamped by the multi-scope projection
   * (`multi-scope-queries.ts`); omitted on the single-scope `queryGraphCore`
   * result, which already names its scope on the envelope.
   */
  scopeId?: string;
}

export interface GraphCoreEdge {
  id: string;
  source: string;
  target: string;
  predicate: string;
  weight: number;
  /** Human-readable relation description, when enriched. */
  description?: string;
  /**
   * Owning scope of this edge. Stamped by the multi-scope projection; always
   * equal for `source` and `target` — multi-scope reads never create synthetic
   * cross-scope edges.
   */
  scopeId?: string;
}

export interface GraphCoreStats {
  documents: number;
  evidence: number;
  beliefs: number;
  entities: number;
  relations: number;
  connectedEntities: number;
  /** Active evidence chunks carrying a dense (non-hash) vector. */
  embeddedEvidence: number;
  /** Active evidence chunks whose `enrichment_state` row is `enriched` at this content hash. */
  enrichedEvidence: number;
  /** Active evidence chunks terminally stamped `skipped_low_signal` (0 LLM calls). */
  skippedLowSignalEvidence: number;
  /** Active evidence chunks still awaiting Tier D enrichment. */
  unenrichedEvidence: number;
  /** Documents whose every active chunk is Tier D enriched or low-signal-skipped. */
  enrichedDocuments: number;
  /** Documents with at least one chunk still awaiting Tier D enrichment. */
  unenrichedDocuments: number;
  /** True when every active chunk of the scope is terminal (enriched or skipped). */
  graphComplete: boolean;
}

export interface GraphCoreResult {
  scopeId: string;
  connectedOnly: boolean;
  limit: number;
  nodes: GraphCoreNode[];
  edges: GraphCoreEdge[];
  stats: GraphCoreStats;
  /**
   * Ordered, deduplicated scope ids merged into this result. Present on the
   * multi-scope projection (`scopeId: "*"`); omitted on single-scope results.
   */
  scopesQueried?: string[];
}

export interface GraphCoreOptions {
  limit?: number;
  connectedOnly?: boolean;
  maxEdges?: number;
}

export interface GraphNeighborhoodDoc {
  sourceUri: string;
  filename: string;
  evidenceId: string;
  snippet: string;
  recordedAt: number;
}

export interface GraphNeighborhoodResult {
  scopeId: string;
  center: GraphCoreNode | null;
  nodes: GraphCoreNode[];
  edges: GraphCoreEdge[];
  documents: GraphNeighborhoodDoc[];
}

export interface GraphNeighborhoodOptions {
  entityId?: string;
  entity?: string;
  limit?: number;
  existingIds?: string[];
  /** Optional content decryptor for crypto-shredded evidence rows whose plaintext column is NULL. */
  resolveContent?: (evidenceId: string, rawContent: string | null) => string | null;
}

/**
 * Where one source document came from.
 *
 * The three historic values (`github`, `upload`, `api`) stay first-class, and
 * the widened union (`string & {}`) keeps any other connector plugin id
 * (`gitlab`, `gitea`, `paperless-ngx`, …) addressable instead of silently
 * degrading to `api`. Classification lives in {@link inferSourceType} and is
 * mirrored in SQL by {@link sourceTypeCaseSql}, so the filter and the reported
 * type can never disagree.
 */
export type ScopeDocumentSourceType = "github" | "gitlab" | "gitea" | "upload" | "api" | (string & {});

/**
 * `source_class` values that describe *how* a document was ingested rather
 * than *which* connector produced it: they carry no source-type signal, so
 * classification falls through to the URI scheme (and finally to `api`).
 */
const GENERIC_SOURCE_CLASSES: ReadonlySet<string> = new Set([
  "",
  "api",
  "upload",
  "manual",
  "note",
  "transcript",
  "ingest",
]);

/** The same set rendered as a SQL `IN` list, so the two can never drift. */
const GENERIC_SOURCE_CLASS_SQL = [...GENERIC_SOURCE_CLASSES]
  .map((value) => `'${value}'`)
  .join(", ");

/** `source_class` of the bulk/file uploader: always an `upload` document. */
const BULK_UPLOAD_CLASS = "bulk_upload";

/**
 * How far one source document has travelled down the ingestion ladder:
 *
 * - `tier_d` — at least one chunk was LLM-enriched and every active chunk is
 *   terminal at the current content hash (enriched or `skipped_low_signal`);
 * - `partial` — some chunks enriched, at least one still pending;
 * - `embedded` — no LLM enrichment yet, but every chunk has a dense vector;
 * - `basic` — only hash/lexical representation so far;
 * - `skipped_low_signal` — no chunk was enriched because every chunk is a
 *   terminal low-signal stub (short, garbled, code- or table-only).
 */
export type DocumentEnrichmentStatus =
  | "tier_d"
  | "partial"
  | "embedded"
  | "basic"
  | "skipped_low_signal";

export interface ScopeDocumentSummary {
  sourceUri: string;
  filename: string;
  title: string;
  sourceType: ScopeDocumentSourceType;
  format: string;
  chunkCount: number;
  totalBytes: number;
  recordedAt: number;
  /** Active chunks of this document with a dense (non-hash) vector. */
  embeddedChunks: number;
  /** Active chunks of this document enriched at the current content hash. */
  enrichedChunks: number;
  /**
   * Active chunks of this document terminally stamped `skipped_low_signal` at
   * the current content hash. Always emitted (`0` when none).
   */
  skippedLowSignalChunks: number;
  /** Tier A–D status derived from the chunk counts above. */
  enrichmentStatus: DocumentEnrichmentStatus;
  /** Latest `enrichment_state.enriched_at` across this document's enriched chunks. */
  lastEnrichedAt?: number;
  /** Model that produced the latest enrichment of this document. */
  enrichmentModel?: string;
  /**
   * Vision coverage of this document's embedded images, present only when the
   * document registered at least one image and the additive `vision_images`
   * table exists. Independent of the text Tier D counters above.
   */
  vision?: VisionDocumentCounts;
  /**
   * Owning scope of this document. Stamped by the multi-scope projection
   * (`listScopeDocumentsAcrossScopes`); omitted on single-scope results.
   */
  scopeId?: string;
}

/**
 * Scope-wide Tier A–D ingestion coverage.
 *
 * Always describes the *whole* scope, never the requested page or filter, so
 * an operator can tell whether the graph is still in a partial state.
 *
 * A chunk is *terminal* when it is either `enriched` or
 * `skipped_low_signal`; `graphComplete` is terminal coverage, and a skipped
 * chunk is never reported as enriched.
 */
export interface ScopeDocumentsCoverage {
  totalDocuments: number;
  tierDDocuments: number;
  partialDocuments: number;
  embeddedDocuments: number;
  basicDocuments: number;
  /** Documents whose every chunk is a terminal `skipped_low_signal` stub. */
  skippedLowSignalDocuments: number;
  unenrichedDocuments: number; // documents with (enrichedChunks + skippedLowSignalChunks) < chunkCount
  totalChunks: number;
  embeddedChunks: number;
  enrichedChunks: number;
  skippedLowSignalChunks: number;
  unenrichedChunks: number; // Math.max(0, totalChunks - enrichedChunks - skippedLowSignalChunks)
  graphComplete: boolean; // totalChunks > 0 && (enrichedChunks + skippedLowSignalChunks) >= totalChunks
  /**
   * Vision coverage of the same scope, present only when the additive
   * `vision_images` table exists (a database that predates the vision layer
   * reports no field at all rather than a misleading zero block).
   *
   * `graphComplete` above stays a *text* Tier D statement; `visionComplete`
   * inside this block is the independent image statement
   * (`imagesTotal > 0 && captioned + skippedLowSignal >= imagesTotal`). A scope
   * can be text-complete and vision-incomplete, or the reverse.
   */
  vision?: VisionCoverageSummary;
}

export interface ScopeDocumentsResult {
  scopeId: string;
  total: number;
  offset: number;
  limit: number;
  documents: ScopeDocumentSummary[];
  /** Full-scope coverage, independent of search, paging and the enrichment filter. */
  coverage: ScopeDocumentsCoverage;
  /**
   * Ordered, deduplicated scope ids merged into this result. Present on the
   * multi-scope projection (`scopeId: "*"`); omitted on single-scope results.
   */
  scopesQueried?: string[];
}

export interface ScopeDocumentsOptions {
  query?: string;
  /**
   * Source-type filter: `github`, `gitlab`, `gitea`, `paperless-ngx`,
   * `upload`, `api` or any connector plugin id. Empty/omitted means no filter;
   * an unknown value filters its own classification instead of being ignored.
   */
  sourceType?: string;
  limit?: number;
  offset?: number;
  /**
   * Enrichment filter: `all` (or omitted), `tier_d`/`enriched`, `unenriched`/
   * `gaps`, `partial`, `embedded`, `basic` or `skipped_low_signal`. Unknown
   * values are ignored.
   */
  enrichment?: string;
}

export interface PromoteAutoGraphOptions {
  maxEntities?: number;
  maxRelations?: number;
  minCooccurrence?: number;
  preserveHead?: boolean;
  now?: number;
}

export interface PromoteAutoGraphResult {
  entities: number;
  relations: number;
  entitiesScanned: number;
  elapsedMs: number;
}

/** Bounds mirror the engine's interactive-view caps. */
const CORE_DEFAULT_LIMIT = 120;
const CORE_MAX_LIMIT = 500;
const CORE_DEFAULT_MAX_EDGES = 1_500;
const CORE_HARD_MAX_EDGES = 50_000;
const NEIGHBORHOOD_DEFAULT_LIMIT = 30;
const NEIGHBORHOOD_MAX_LIMIT = 100;
const NEIGHBORHOOD_MAX_EDGES = 300;
const NEIGHBORHOOD_MAX_EXISTING_IDS = 500;
const NEIGHBORHOOD_MAX_DOCUMENTS = 8;
const NEIGHBORHOOD_DOCUMENT_SCAN = 240;
const NEIGHBORHOOD_SNIPPET_CHARS = 240;
const NEIGHBORHOOD_MIN_SNIPPET_CHARS = 40;
const DOCUMENTS_DEFAULT_LIMIT = 50;
const DOCUMENTS_MAX_LIMIT = 200;

const PROMOTE_CREATED_BY = "system:auto-kg";
const PROMOTE_EVIDENCE_LINKS_PER_ENTITY = 10;
const PROMOTE_EVIDENCE_ENTITY_HEAD = 2_000;
const PROMOTE_MAX_EVIDENCE_LINKS = 20_000;
const PROMOTE_CANDIDATE_OVERFETCH = 4;
const PROMOTE_CANDIDATE_MAX = 200_000;
/**
 * Corpora above this many active documents switch to the large-corpus
 * defaults: `minCooccurrence` defaults to 2 (a genuine cross-document signal)
 * and ultra-generic hub names stop generating `co_occurs` edges. Small corpora
 * keep the permissive threshold of 1, so their promoted graph is unchanged.
 */
const PROMOTE_LARGE_SCOPE_DOCS = 50;
/** Hub damping starts only once a corpus is big enough for filler to dominate. */
const PROMOTE_HUB_MIN_DOCS = 40;
/** A name in more than this share of the documents is generic filler, not an entity. */
const PROMOTE_HUB_DOC_FRACTION = 0.25;
/** …but a low-document corpus must not turn a real name into a hub. */
const PROMOTE_HUB_DOC_FLOOR = 25;
/** Bound on the id list of one prune statement (SQLite variable limit is 999). */
const PROMOTE_PRUNE_BATCH = 400;

/**
 * Top-K candidate window for `queryGraphCore`: a small overfetch over the
 * requested page, so the index seek stays O(limit) even at 10^6 entities. The
 * window only grows when noise rows (filtered in JS) would otherwise leave the
 * page short.
 */
const CORE_CANDIDATE_OVERFETCH = 4;
const CORE_CANDIDATE_WINDOW_PAD = 400;
const CORE_CANDIDATE_WINDOW_MAX = 8_000;
const CORE_CANDIDATE_WINDOW_RETRIES = 6;

/**
 * From this many nodes on, the "both endpoints on screen" check binds the node
 * set into a temp table instead of two `IN (...)` lists. `relations` is then
 * walked by `idx_relations_scope_from (scope_id, from_entity_id)`, which is
 * ~2.3x faster than the 120x120 point-probe plan SQLite picks for the nested
 * `IN` form at 10^5 entities / 5x10^5 relations (13 ms vs 31 ms).
 */
const CORE_TEMP_NODE_SET_MIN = 24;

/**
 * Below this many cached degree rows the per-row "does the entity still exist"
 * probe is cheap enough to run exactly; above it the cache is trusted, because
 * `adjustEntityDegrees` / `recomputeScopeDegrees` keep it transactionally
 * consistent with `entities` (a 100k-row `EXISTS` probe costs ~60 ms).
 */
const DEGREE_ORPHAN_CHECK_MAX_ROWS = 5_000;

interface NodeRow {
  id: string;
  name: string;
  normalized_name: string;
  kind: string | null;
  description: string | null;
  aliases_json: string | null;
  degree: number | null;
  doc_freq: number | null;
}

interface EdgeRow {
  id: string;
  source: string;
  target: string;
  predicate: string;
  weight: number | null;
  description: string | null;
}

interface EvidenceDocRow {
  id: string;
  source_uri: string | null;
  content: string | null;
  recorded_at: number;
}

interface DocumentGroupRow {
  doc_key: string;
  /** `COUNT(*) OVER ()` of the filtered grouped rows; page-size independent. */
  _filtered_total?: number | null;
  chunk_count: number;
  total_bytes: number | null;
  recorded_at: number;
  source_class: string | null;
  metadata_json: string | null;
  source_uri: string | null;
  embedded_chunks: number | null;
  enriched_chunks: number | null;
  skipped_low_signal_chunks?: number | null;
  last_enriched_at: number | null;
  enrichment_model: string | null;
}

interface ScopeCoverageRow {
  total_documents: number | null;
  tier_d_documents: number | null;
  partial_documents: number | null;
  embedded_documents: number | null;
  basic_documents: number | null;
  skipped_low_signal_documents: number | null;
  unenriched_documents: number | null;
  total_chunks: number | null;
  embedded_chunks: number | null;
  enriched_chunks: number | null;
  skipped_low_signal_chunks: number | null;
}

interface AutoCandidateRow {
  normalized_name: string;
  doc_freq: number;
  display_name: string | null;
  is_title: number | null;
  title_name: string | null;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const numeric =
    typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, numeric));
}

function queryAll<T>(db: DatabaseHandle, sql: string, params: readonly unknown[]): T[] {
  return db.prepare(sql).all<T>(...bindParams([...params]));
}

function queryOne<T>(db: DatabaseHandle, sql: string, params: readonly unknown[]): T | undefined {
  return db.prepare(sql).get<T>(...bindParams([...params]));
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

function parseAliases(raw: string | null): string[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  } catch {
    return [];
  }
}

function mapNode(row: NodeRow): GraphCoreNode {
  const aliases = parseAliases(row.aliases_json);
  const description = typeof row.description === "string" ? row.description.trim() : "";
  return {
    id: row.id,
    name: row.name,
    normalizedName: row.normalized_name,
    ...(row.kind ? { kind: row.kind } : {}),
    ...(description ? { description } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    degree: row.degree ?? 0,
    docFreq: row.doc_freq ?? 0,
  };
}

function mapEdge(row: EdgeRow): GraphCoreEdge {
  const description = typeof row.description === "string" ? row.description.trim() : "";
  return {
    id: row.id,
    source: row.source,
    target: row.target,
    predicate: row.predicate,
    weight: typeof row.weight === "number" && Number.isFinite(row.weight) ? row.weight : 1,
    ...(description ? { description } : {}),
  };
}

/** Incidence count per entity id, scope-filtered. */
const DEGREE_CTE = `SELECT entity_id, COUNT(*) AS degree FROM (
    SELECT from_entity_id AS entity_id FROM relations WHERE scope_id = ?
    UNION ALL
    SELECT to_entity_id AS entity_id FROM relations WHERE scope_id = ?
  )
  GROUP BY entity_id`;

/**
 * Wave 31: the additive `entity_degrees` cache DDL, created here only for a
 * database that predates it (the WriteGateway schema and
 * `ensureEnrichmentSchema()` both create it; this keeps a raw legacy handle
 * answering instead of throwing).
 */
const ENTITY_DEGREES_DDL = `CREATE TABLE IF NOT EXISTS entity_degrees (
  scope_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  degree INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_degrees_rank
  ON entity_degrees(scope_id, degree DESC, entity_id);`;

/** `entity_degrees` exists for this handle (a `sqlite_master` name lookup). */
function hasEntityDegreesTable(db: DatabaseHandle): boolean {
  return tableExists(db, "entity_degrees");
}

/**
 * Wave 31 lazy degree-cache population.
 *
 * The hot path is an O(1) `LIMIT 1` probe on the `(scope_id, entity_id)` primary
 * key: a populated scope costs one index seek, never a scan. Only a scope with
 * **zero** cached rows *and* at least one relation is rebuilt, in a single
 * `INSERT ... SELECT` over `relations` — the 4.9 s `GROUP BY` that ran on every
 * `/v1/graph/core` call is therefore paid once, not per request.
 */
export function ensureScopeEntityDegrees(db: DatabaseHandle, scopeId: string): void {
  if (!hasEntityDegreesTable(db)) {
    db.exec(ENTITY_DEGREES_DDL);
  }
  const cached = queryOne<{ present: number }>(
    db,
    "SELECT 1 AS present FROM entity_degrees WHERE scope_id = ? LIMIT 1",
    [scopeId],
  );
  if (cached) return;
  const hasRelations = queryOne<{ present: number }>(
    db,
    "SELECT 1 AS present FROM relations WHERE scope_id = ? LIMIT 1",
    [scopeId],
  );
  if (!hasRelations) return;
  db.transaction(() => {
    db.prepare("DELETE FROM entity_degrees WHERE scope_id = ?").run(...bindParams([scopeId]));
    db.prepare(
      `INSERT INTO entity_degrees (scope_id, entity_id, degree)
       SELECT scope_id, entity_id, COUNT(*) AS degree FROM (
         SELECT scope_id, from_entity_id AS entity_id FROM relations WHERE scope_id = ?
         UNION ALL
         SELECT scope_id, to_entity_id AS entity_id FROM relations WHERE scope_id = ?
       )
       GROUP BY entity_id`,
    ).run(...bindParams([scopeId, scopeId]));
  });
}

const EDGE_ORDER = `CASE WHEN predicate <> 'co_occurs' THEN 0 ELSE 1 END ASC, COALESCE(weight, 1) DESC, id ASC`;

/**
 * A stale noise entity: an `auto` (zero-LLM) node whose name is a filler,
 * contraction or discourse marker (`"Yeah"`, `"I've"`, `"I'll"`).
 *
 * Live corpora promoted these as graph hubs before `isNoiseAutoEntity()` gated
 * the extractor, so the read path hides any that are still persisted. Real
 * typed entities (`kind` other than `auto`) are never filtered, and a pure
 * Tier A scope keeps every clean `auto` node.
 */
function isNoiseAutoNode(row: { kind: string | null; normalized_name: string }): boolean {
  return row.kind === "auto" && isNoiseAutoEntity(row.normalized_name);
}

/** Drop stale noise `auto` rows from a candidate page, preserving order. */
function withoutNoiseAutoNodes(rows: NodeRow[]): NodeRow[] {
  return rows.some((row) => row.kind === "auto") ? rows.filter((row) => !isNoiseAutoNode(row)) : rows;
}

/**
 * Typed-entity preference shared by every node page: LLM-extracted / curated
 * entities (`kind` present and not `auto`) sort ahead of legacy `auto`
 * fallbacks, then degree, then document frequency, then the deterministic
 * normalized name. On a pure Tier A scope every row is `auto`, so the first
 * key is constant and the order is the historic degree ranking.
 */
const TYPED_FIRST = `CASE WHEN e.kind IS NULL OR e.kind = 'auto' THEN 1 ELSE 0 END ASC`;

/**
 * Fetches one candidate window and, when noise rows would leave the page
 * short, retries with a wider window (bounded). The caller passes a
 * `fetch(window)` that honours the window as a SQL `LIMIT`.
 */
function fetchNodePage(fetch: (window: number) => NodeRow[], limit: number): NodeRow[] {
  let window = Math.min(limit * CORE_CANDIDATE_OVERFETCH, limit + CORE_CANDIDATE_WINDOW_PAD);
  for (let attempt = 0; ; attempt += 1) {
    const rows = fetch(window);
    const kept = withoutNoiseAutoNodes(rows);
    const exhausted = rows.length < window;
    if (kept.length >= limit || exhausted || attempt + 1 >= CORE_CANDIDATE_WINDOW_RETRIES || window >= CORE_CANDIDATE_WINDOW_MAX) {
      return kept.slice(0, limit);
    }
    window = Math.min(window * 4, CORE_CANDIDATE_WINDOW_MAX);
  }
}

/**
 * Binds the rendered node ids into the connection-scoped temp table the core
 * edges query joins against (the same `CREATE TEMP TABLE IF NOT EXISTS` pattern
 * the promotion path uses for its working sets).
 *
 * Returns `false` when the handle refuses temp DDL (e.g. `PRAGMA query_only`),
 * so the caller falls back to the nested `IN (...)` form instead of failing.
 */
function fillCoreNodeSet(db: DatabaseHandle, ids: readonly string[]): boolean {
  try {
    db.exec(
      `CREATE TEMP TABLE IF NOT EXISTS __cortex_core_nodes (node_id TEXT PRIMARY KEY);
       DELETE FROM __cortex_core_nodes;`,
    );
    const insert = db.prepare("INSERT OR IGNORE INTO __cortex_core_nodes (node_id) VALUES (?)");
    for (const nodeId of ids) insert.run(nodeId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cached degree-cache counters for one scope, in one covering-index pass.
 *
 * `COUNT(*)` + `SUM(degree)` over `idx_entity_degrees_rank (scope_id, degree
 * DESC, entity_id)` is an index-only scan (~6 ms at 100k cached entities,
 * against ~64 ms for a per-row `EXISTS` probe against `entities` and ~19 ms for
 * `COUNT(*)` over 500k `relations`). Every relation contributes exactly two
 * incidence increments (one per endpoint, twice for a self-loop), so the sum is
 * the exact relation count.
 *
 * `connectedEntities` is the number of cached rows — i.e. entities with degree
 * > 0 — which is exactly what the `entity_degrees` cache holds: it is only ever
 * written by `adjustEntityDegrees` (which drops a row at degree <= 0) and
 * `recomputeScopeDegrees` (which rebuilds from `relations`). Small scopes still
 * verify row existence per entity, so a hand-corrupted tiny fixture answers
 * exactly as before; a 100k-entity scope trusts the transactionally maintained
 * invariant instead of paying the probe.
 */
function cachedGraphCounts(
  db: DatabaseHandle,
  scopeId: string,
): {
  beliefs: number | null;
  entities: number | null;
  relations: number | null;
  connected_entities: number | null;
} | undefined {
  const cached = queryOne<{
    beliefs: number | null;
    entities: number | null;
    cached_entities: number | null;
    degree_sum: number | null;
  }>(
    db,
    `SELECT b.beliefs AS beliefs,
            e.entities AS entities,
            d.cached_entities AS cached_entities,
            d.degree_sum AS degree_sum
     FROM (SELECT COUNT(*) AS beliefs FROM beliefs WHERE scope_id = ?) b,
          (SELECT COUNT(*) AS entities FROM entities WHERE scope_id = ?) e,
          (SELECT COUNT(*) AS cached_entities, COALESCE(SUM(degree), 0) AS degree_sum
             FROM entity_degrees WHERE scope_id = ?) d`,
    [scopeId, scopeId, scopeId],
  );
  if (!cached) return undefined;
  const cachedEntities = Number(cached.cached_entities ?? 0);
  const connected =
    cachedEntities > DEGREE_ORPHAN_CHECK_MAX_ROWS
      ? cachedEntities
      : (queryOne<{ n: number | null }>(
          db,
          `SELECT COUNT(*) AS n FROM entity_degrees d
            WHERE d.scope_id = ? AND d.degree > 0
              AND EXISTS (SELECT 1 FROM entities e WHERE e.id = d.entity_id AND e.scope_id = d.scope_id)`,
          [scopeId],
        )?.n ?? 0);
  return {
    beliefs: cached.beliefs,
    entities: cached.entities,
    relations: Math.floor(Number(cached.degree_sum ?? 0) / 2),
    connected_entities: Number(connected),
  };
}

/**
 * Graph + Tier A–D counters for one scope.
 *
 * The document/evidence half is read from the *same* grouped CTE the document
 * list uses (`documentsCteSql`, which filters `status = 'active' AND
 * expired_at IS NULL`), so `documents`, `evidence`, `embeddedEvidence`,
 * `enrichedEvidence`, `unenrichedEvidence` and `graphComplete` agree 100% with
 * `enrichmentProgress()` and `listUnenrichedEvidenceIds()`. One grouped pass
 * answers all six; the curated graph counts are one further indexed query
 * ({@link cachedGraphCounts} when the degree cache exists).
 */
function scopeStats(db: DatabaseHandle, scopeId: string): GraphCoreStats {
  const hasDegrees = hasEntityDegreesTable(db);
  const graph = hasDegrees
    ? cachedGraphCounts(db, scopeId)
    : queryOne<{
        beliefs: number | null;
        entities: number | null;
        relations: number | null;
        connected_entities: number | null;
      }>(
        db,
        `WITH degree AS (${DEGREE_CTE})
         SELECT
           (SELECT COUNT(*) FROM beliefs WHERE scope_id = ?) AS beliefs,
           (SELECT COUNT(*) FROM entities WHERE scope_id = ?) AS entities,
           (SELECT COUNT(*) FROM relations WHERE scope_id = ?) AS relations,
           (SELECT COUNT(*) FROM degree d
              WHERE EXISTS (SELECT 1 FROM entities e WHERE e.id = d.entity_id AND e.scope_id = ?))
             AS connected_entities`,
        [scopeId, scopeId, scopeId, scopeId, scopeId, scopeId],
      );
  const hasEnrichmentState = tableExists(db, "enrichment_state");
  const coverage = scopeDocumentsCoverage(
    db,
    scopeId,
    tableExists(db, "vectors"),
    hasEnrichmentState,
    hasEnrichmentState && tableHasColumn(db, "enrichment_state", "status"),
    tableExists(db, "vision_images"),
  );
  return {
    documents: coverage.totalDocuments,
    // Every active, non-expired chunk lands in exactly one document group.
    evidence: coverage.totalChunks,
    beliefs: graph?.beliefs ?? 0,
    entities: graph?.entities ?? 0,
    relations: graph?.relations ?? 0,
    connectedEntities: graph?.connected_entities ?? 0,
    embeddedEvidence: coverage.embeddedChunks,
    enrichedEvidence: coverage.enrichedChunks,
    skippedLowSignalEvidence: coverage.skippedLowSignalChunks,
    unenrichedEvidence: coverage.unenrichedChunks,
    enrichedDocuments: coverage.tierDDocuments,
    unenrichedDocuments: coverage.unenrichedDocuments,
    graphComplete: coverage.graphComplete,
  };
}

/**
 * Fast core graph: the highest-degree (then highest document-frequency)
 * entities of a scope plus the strongest edges between exactly those nodes.
 *
 * `connectedOnly` (default `true`) filters entities with `degree = 0`, so the
 * view never renders a field of isolated name-stubs. When a scope has no
 * connected entities the result is an honest empty core — the caller can flip
 * `connectedOnly: false` to browse the unconnected names instead.
 *
 * Two visual-quality rules ride on the selection: real typed entities
 * (LLM-extracted or curated, `kind` other than `auto`) are preferred over
 * legacy `auto` fallbacks *within the candidate page*, and stale noise `auto`
 * nodes (`"Yeah"`, `"I've"`, …) are dropped entirely. A pure Tier A scope — all
 * entities `kind: "auto"` — is unaffected: every row shares the typed key, so
 * the historic degree ranking stands.
 */
export function queryGraphCore(
  db: DatabaseHandle,
  scopeId: string,
  options: GraphCoreOptions = {},
): GraphCoreResult {
  const limit = clampInt(options.limit, CORE_DEFAULT_LIMIT, 1, CORE_MAX_LIMIT);
  const connectedOnly = options.connectedOnly ?? true;
  const maxEdges = clampInt(options.maxEdges, CORE_DEFAULT_MAX_EDGES, 0, CORE_HARD_MAX_EDGES);

  // Wave 31: one O(1) probe + (first call only) one populate pass, so the
  // top-degree selection below is an index seek on `idx_entity_degrees_rank`
  // instead of a `GROUP BY` over every relation in the scope.
  ensureScopeEntityDegrees(db, scopeId);
  const degreeSource = hasEntityDegreesTable(db);

  /**
   * Fast top-K: the CTE walks `idx_entity_degrees_rank (scope_id, degree DESC,
   * entity_id)` and stops after `window` rows, so the join to `entities` and
   * `auto_entity_stats` sees a page-sized candidate set — never the whole
   * 100k-entity cache (which cost an extra 100k-row temp B-tree sort).
   */
  const degreeCandidatesSql = `WITH top AS (
       SELECT entity_id, degree FROM entity_degrees
        WHERE scope_id = ? AND degree > 0
        ORDER BY degree DESC, entity_id ASC
        LIMIT ?
     )
     SELECT e.id AS id,
            e.name AS name,
            e.normalized_name AS normalized_name,
            e.kind AS kind,
            e.description AS description,
            e.aliases_json AS aliases_json,
            t.degree AS degree,
            COALESCE(s.doc_freq, 0) AS doc_freq
     FROM top t
     JOIN entities e ON e.id = t.entity_id AND e.scope_id = ?
     LEFT JOIN auto_entity_stats s
       ON s.scope_id = e.scope_id AND s.normalized_name = e.normalized_name
     ORDER BY ${TYPED_FIRST}, t.degree DESC, COALESCE(s.doc_freq, 0) DESC, e.normalized_name ASC
     LIMIT ?`;
  const legacyNodesSql = `WITH degree AS (${DEGREE_CTE})
     SELECT e.id AS id,
            e.name AS name,
            e.normalized_name AS normalized_name,
            e.kind AS kind,
            e.description AS description,
            e.aliases_json AS aliases_json,
            COALESCE(d.degree, 0) AS degree,
            COALESCE(s.doc_freq, 0) AS doc_freq
     FROM entities e
     LEFT JOIN degree d ON d.entity_id = e.id
     LEFT JOIN auto_entity_stats s
       ON s.scope_id = e.scope_id AND s.normalized_name = e.normalized_name
     WHERE e.scope_id = ?${connectedOnly ? " AND d.degree > 0" : ""}
     ORDER BY ${TYPED_FIRST}, degree DESC, doc_freq DESC, e.normalized_name ASC
     LIMIT ?`;
  /** Unconnected name-stubs, for `connectedOnly: false` when the page is short. */
  const unconnectedFillSql = `SELECT e.id AS id,
            e.name AS name,
            e.normalized_name AS normalized_name,
            e.kind AS kind,
            e.description AS description,
            e.aliases_json AS aliases_json,
            0 AS degree,
            COALESCE(s.doc_freq, 0) AS doc_freq
     FROM entities e
     LEFT JOIN auto_entity_stats s
       ON s.scope_id = e.scope_id AND s.normalized_name = e.normalized_name
     WHERE e.scope_id = ?
       AND e.id NOT IN (
         SELECT d.entity_id FROM entity_degrees d
          WHERE d.scope_id = ? AND d.degree > 0
            AND EXISTS (SELECT 1 FROM entities ce WHERE ce.id = d.entity_id AND ce.scope_id = d.scope_id)
       )
     ORDER BY ${TYPED_FIRST}, COALESCE(s.doc_freq, 0) DESC, e.normalized_name ASC
     LIMIT ?`;

  let nodeRows: NodeRow[];
  if (!degreeSource) {
    nodeRows = fetchNodePage(
      (window) =>
        queryAll<NodeRow>(
          db,
          legacyNodesSql,
          connectedOnly ? [scopeId, scopeId, scopeId, window] : [scopeId, scopeId, window],
        ),
      limit,
    );
  } else if (connectedOnly) {
    nodeRows = fetchNodePage(
      (window) => queryAll<NodeRow>(db, degreeCandidatesSql, [scopeId, window, scopeId, window]),
      limit,
    );
  } else {
    // Connected entities first (they own every positive degree), then the
    // unconnected name-stubs ordered by document frequency and name — the exact
    // deterministic order the pre-Wave-31 `LEFT JOIN degree` produced.
    const connected = fetchNodePage(
      (window) => queryAll<NodeRow>(db, degreeCandidatesSql, [scopeId, window, scopeId, window]),
      limit,
    );
    nodeRows = connected;
    if (connected.length < limit) {
      const fill = fetchNodePage(
        (window) => queryAll<NodeRow>(db, unconnectedFillSql, [scopeId, scopeId, window]),
        limit - connected.length,
      );
      nodeRows = [...connected, ...fill];
    }
  }
  const nodes = nodeRows.map(mapNode);
  const stats = scopeStats(db, scopeId);

  if (nodes.length === 0) {
    return { scopeId, connectedOnly, limit, nodes: [], edges: [], stats };
  }

  // Every returned edge must have both endpoints on screen.
  const ids = nodes.map((node) => node.id);
  const idList = placeholders(ids.length);
  const useTempNodeSet = ids.length >= CORE_TEMP_NODE_SET_MIN && fillCoreNodeSet(db, ids);
  const edgeSelect = `SELECT id AS id,
            from_entity_id AS source,
            to_entity_id AS target,
            predicate AS predicate,
            COALESCE(weight, 1) AS weight,
            description AS description`;
  const edgeRows = useTempNodeSet
    ? queryAll<EdgeRow>(
        db,
        `${edgeSelect}
     FROM relations r
     JOIN __cortex_core_nodes t ON t.node_id = r.to_entity_id
     WHERE r.scope_id = ?
       AND r.from_entity_id IN (${idList})
     ORDER BY ${EDGE_ORDER}
     LIMIT ?`,
        [scopeId, ...ids, maxEdges],
      )
    : queryAll<EdgeRow>(
        db,
        `${edgeSelect}
     FROM relations
     WHERE scope_id = ?
       AND from_entity_id IN (${idList})
       AND to_entity_id IN (${idList})
     ORDER BY ${EDGE_ORDER}
     LIMIT ?`,
        [scopeId, ...ids, ...ids, maxEdges],
      );
  const seen = new Set<string>();
  const edges: GraphCoreEdge[] = [];
  for (const row of edgeRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    edges.push(mapEdge(row));
  }

  return { scopeId, connectedOnly, limit, nodes, edges, stats };
}

function resolveCenterEntity(
  db: DatabaseHandle,
  scopeId: string,
  options: GraphNeighborhoodOptions,
): NodeRow | undefined {
  const base = `SELECT e.id AS id,
                       e.name AS name,
                       e.normalized_name AS normalized_name,
                       e.kind AS kind,
                       e.description AS description,
                       e.aliases_json AS aliases_json,
                       COALESCE(s.doc_freq, 0) AS doc_freq
                FROM entities e
                LEFT JOIN auto_entity_stats s
                  ON s.scope_id = e.scope_id AND s.normalized_name = e.normalized_name
                WHERE e.scope_id = ?`;
  if (typeof options.entityId === "string" && options.entityId.length > 0) {
    return queryOne<NodeRow>(db, `${base} AND e.id = ? LIMIT 1`, [scopeId, options.entityId]);
  }
  if (typeof options.entity !== "string" || options.entity.trim().length === 0) {
    return undefined;
  }
  const normalized = normalizeValueText(options.entity);
  if (normalized.length === 0) return undefined;
  const exact = queryOne<NodeRow>(db, `${base} AND e.normalized_name = ? ORDER BY doc_freq DESC LIMIT 1`, [
    scopeId,
    normalized,
  ]);
  if (exact) return exact;
  // Alias surface forms resolve to their canonical entity before the substring
  // fallback, so "MOCA" lands on "Museum of Crypto Art" instead of a name stub.
  let aliased: NodeRow | undefined;
  try {
    aliased = queryOne<NodeRow>(
      db,
      `${base} AND e.id IN (
         SELECT entity_id FROM entity_aliases WHERE scope_id = ? AND normalized_alias = ?
       )
       ORDER BY doc_freq DESC LIMIT 1`,
      [scopeId, scopeId, normalized],
    );
  } catch {
    // A legacy database may predate the additive enrichment schema.
    aliased = undefined;
  }
  if (aliased) return aliased;
  const pattern = `%${normalized.replace(/[\\%_]/gu, "\\$&")}%`;
  return queryOne<NodeRow>(
    db,
    `${base} AND e.normalized_name LIKE ? ESCAPE '\\' ORDER BY doc_freq DESC, e.normalized_name ASC LIMIT 1`,
    [scopeId, pattern],
  );
}

function neighborRows(
  db: DatabaseHandle,
  scopeId: string,
  centerId: string,
  limit: number,
): Array<NodeRow & { curated: number | null; neighbor_weight: number | null }> {
  return queryAll<NodeRow & { curated: number | null; neighbor_weight: number | null }>(
    db,
    `WITH raw AS (
       SELECT to_entity_id AS entity_id, predicate AS predicate, COALESCE(weight, 1) AS weight
       FROM relations WHERE scope_id = ? AND from_entity_id = ?
       UNION ALL
       SELECT from_entity_id AS entity_id, predicate AS predicate, COALESCE(weight, 1) AS weight
       FROM relations WHERE scope_id = ? AND to_entity_id = ?
     ),
     agg AS (
       SELECT entity_id AS entity_id,
              MAX(weight) AS neighbor_weight,
              MIN(CASE WHEN predicate <> 'co_occurs' THEN 0 ELSE 1 END) AS curated
       FROM raw
       GROUP BY entity_id
     )
     SELECT e.id AS id,
            e.name AS name,
            e.normalized_name AS normalized_name,
            e.kind AS kind,
            e.description AS description,
            e.aliases_json AS aliases_json,
            COALESCE(s.doc_freq, 0) AS doc_freq,
            agg.curated AS curated,
            agg.neighbor_weight AS neighbor_weight
     FROM agg
     JOIN entities e ON e.id = agg.entity_id AND e.scope_id = ?
     LEFT JOIN auto_entity_stats s
       ON s.scope_id = e.scope_id AND s.normalized_name = e.normalized_name
     ORDER BY curated ASC, neighbor_weight DESC, doc_freq DESC, e.normalized_name ASC
     LIMIT ?`,
    [scopeId, centerId, scopeId, centerId, scopeId, limit],
  );
}

function degreesForNodes(
  db: DatabaseHandle,
  scopeId: string,
  nodeIds: readonly string[],
): Map<string, number> {
  const degrees = new Map<string, number>();
  if (nodeIds.length === 0) return degrees;
  const idList = placeholders(nodeIds.length);
  const rows = queryAll<{ entity_id: string; degree: number }>(
    db,
    `SELECT entity_id AS entity_id, COUNT(*) AS degree FROM (
       SELECT from_entity_id AS entity_id FROM relations
        WHERE scope_id = ? AND from_entity_id IN (${idList})
       UNION ALL
       SELECT to_entity_id AS entity_id FROM relations
        WHERE scope_id = ? AND to_entity_id IN (${idList})
     )
     GROUP BY entity_id`,
    [scopeId, ...nodeIds, scopeId, ...nodeIds],
  );
  for (const row of rows) {
    degrees.set(row.entity_id, row.degree);
  }
  return degrees;
}

/** `github://org/repo/docs/a.md` -> `a.md`, `evidence://ev_1` -> `ev_1`. */
function filenameFromSource(sourceUri: string): string {
  const stripped = sourceUri.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
  const segments = stripped.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  if (last && last.length > 0) return last;
  return sourceUri.length > 0 ? sourceUri : "untitled";
}

/**
 * Collapses a chunk into a single readable snippet. Structural chunks carry a
 * heading breadcrumb (`Guide > Install\n\nbody`), which is navigation, not
 * source text, so it is dropped before truncation.
 */
function cleanSnippet(content: string): string {
  let text = content.replace(/\r\n?/gu, "\n").trim();
  const split = text.indexOf("\n\n");
  if (split > 0 && split <= 200) {
    const head = text.slice(0, split);
    if (head.includes(" > ") || /^#{1,6}\s/u.test(head)) {
      text = text.slice(split + 2).trim();
    }
  }
  return text.replace(/\s+/gu, " ").trim();
}

function evidenceMentionRows(
  db: DatabaseHandle,
  scopeId: string,
  center: { id: string; normalizedName: string },
): EvidenceDocRow[] {
  return queryAll<EvidenceDocRow>(
    db,
    `SELECT e.id AS id,
            e.source_uri AS source_uri,
            e.content AS content,
            e.recorded_at AS recorded_at
     FROM evidence e
     WHERE e.scope_id = ?
       AND e.status = 'active'
       AND e.expired_at IS NULL
       AND (
         EXISTS (
           SELECT 1 FROM auto_entity_links l
            WHERE l.scope_id = e.scope_id
              AND l.owner_id = e.id
              AND l.normalized_name = ?
         )
         OR EXISTS (
           SELECT 1 FROM entity_links el
            WHERE el.scope_id = e.scope_id
              AND el.subject_type = 'evidence'
              AND el.subject_id = e.id
              AND el.entity_id = ?
         )
       )
     ORDER BY e.recorded_at DESC, e.id ASC
     LIMIT ${NEIGHBORHOOD_DOCUMENT_SCAN}`,
    [scopeId, center.normalizedName, center.id],
  );
}

function neighborhoodDocuments(
  db: DatabaseHandle,
  scopeId: string,
  center: { id: string; normalizedName: string },
  resolveContent?: (evidenceId: string, rawContent: string | null) => string | null,
): GraphNeighborhoodDoc[] {
  const documents: GraphNeighborhoodDoc[] = [];
  const seenSources = new Set<string>();
  for (const row of evidenceMentionRows(db, scopeId, center)) {
    if (documents.length >= NEIGHBORHOOD_MAX_DOCUMENTS) break;
    const raw = row.content ?? null;
    const resolved = raw !== null ? raw : resolveContent ? resolveContent(row.id, raw) : null;
    const content = resolved ?? "";
    const snippet = cleanSnippet(content);
    if (snippet.length < NEIGHBORHOOD_MIN_SNIPPET_CHARS) continue;
    if (!/\p{L}/u.test(snippet)) continue;
    const letters = (snippet.match(/\p{L}/gu) ?? []).length;
    if (snippet.length >= 40 && letters / snippet.length < 0.3) continue;
    const sourceUri =
      typeof row.source_uri === "string" && row.source_uri.trim().length > 0
        ? row.source_uri
        : `evidence://${row.id}`;
    if (seenSources.has(sourceUri)) continue;
    seenSources.add(sourceUri);
    documents.push({
      sourceUri,
      filename: filenameFromSource(sourceUri),
      evidenceId: row.id,
      snippet: snippet.slice(0, NEIGHBORHOOD_SNIPPET_CHARS),
      recordedAt: row.recorded_at,
    });
  }
  return documents;
}

/**
 * One-hop neighborhood around a center entity, resolved by id or by name.
 *
 * Edges are curated-predicate-first, then by weight, and cross-edges to the
 * caller's already-rendered ids (`existingIds`) are included so the UI can keep
 * the surrounding layout stable instead of re-laying-out on every expansion.
 */
export function queryGraphNeighborhood(
  db: DatabaseHandle,
  scopeId: string,
  options: GraphNeighborhoodOptions = {},
): GraphNeighborhoodResult {
  const centerRow = resolveCenterEntity(db, scopeId, options);
  if (!centerRow) {
    return { scopeId, center: null, nodes: [], edges: [], documents: [] };
  }
  const limit = clampInt(options.limit, NEIGHBORHOOD_DEFAULT_LIMIT, 1, NEIGHBORHOOD_MAX_LIMIT);
  const neighbors = neighborRows(db, scopeId, centerRow.id, limit);
  const nodeIds = [centerRow.id, ...neighbors.map((row) => row.id)];
  const degrees = degreesForNodes(db, scopeId, nodeIds);

  const center = mapNode({
    ...centerRow,
    degree: degrees.get(centerRow.id) ?? 0,
  });
  const nodes: GraphCoreNode[] = [
    center,
    ...neighbors.map((row) =>
      mapNode({ ...row, degree: degrees.get(row.id) ?? 0 }),
    ),
  ];

  const existingIds = Array.isArray(options.existingIds)
    ? [...new Set(options.existingIds.filter((id): id is string => typeof id === "string" && id.length > 0))]
        .slice(0, NEIGHBORHOOD_MAX_EXISTING_IDS)
        .filter((id) => !nodeIds.includes(id))
    : [];
  const allIds = [...nodeIds, ...existingIds];
  const nodeList = placeholders(nodeIds.length);
  const allList = placeholders(allIds.length);

  const edgeRows = queryAll<EdgeRow>(
    db,
    `SELECT id AS id,
            from_entity_id AS source,
            to_entity_id AS target,
            predicate AS predicate,
            COALESCE(weight, 1) AS weight,
            description AS description
     FROM relations
     WHERE scope_id = ?
       AND (
         (from_entity_id IN (${nodeList}) AND to_entity_id IN (${allList}))
         OR (to_entity_id IN (${nodeList}) AND from_entity_id IN (${allList}))
       )
     ORDER BY ${EDGE_ORDER}
     LIMIT ${NEIGHBORHOOD_MAX_EDGES}`,
    [scopeId, ...nodeIds, ...allIds, ...nodeIds, ...allIds],
  );
  const seen = new Set<string>();
  const edges: GraphCoreEdge[] = [];
  for (const row of edgeRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    edges.push(mapEdge(row));
  }

  return {
    scopeId,
    center,
    nodes,
    edges,
    documents: neighborhoodDocuments(
      db,
      scopeId,
      {
        id: centerRow.id,
        normalizedName: centerRow.normalized_name,
      },
      options.resolveContent,
    ),
  };
}

/**
 * Classifies one document's source.
 *
 * Precedence: URI scheme first (a connector's own scheme is authoritative),
 * then the explicit connector `source_class` (`gitlab`, `gitea`, `github`,
 * `paperless-ngx`), then the ingest-method classes (`bulk_upload` → `upload`),
 * and finally any other non-empty `source_class` is returned as-is — that is
 * how a connector plugin id (`immich`, `nextcloud`, …) survives instead of
 * silently becoming `api`.
 */
function inferSourceType(sourceUri: string, sourceClass: string): ScopeDocumentSourceType {
  const uri = sourceUri.toLowerCase();
  const sourceTypeClass = sourceClass.trim().toLowerCase();
  if (uri.startsWith("gitlab://") || sourceTypeClass === "gitlab") return "gitlab";
  if (uri.startsWith("gitea://") || sourceTypeClass === "gitea") return "gitea";
  if (uri.startsWith("github://") || sourceTypeClass === "github") return "github";
  if (uri.startsWith("paperless://") || sourceTypeClass === "paperless-ngx") return "paperless-ngx";
  if (
    uri.startsWith("upload://") ||
    uri.startsWith("file://") ||
    uri.startsWith("dir://") ||
    sourceTypeClass === BULK_UPLOAD_CLASS
  ) {
    return "upload";
  }
  if (GENERIC_SOURCE_CLASSES.has(sourceTypeClass)) return "api";
  return sourceTypeClass;
}

/**
 * The SQL twin of {@link inferSourceType}, evaluated over the grouped `docs`
 * CTE (which exposes `doc_key`, `source_uri` and `source_class`).
 *
 * One expression answers both the reported type and the filter, so a requested
 * `sourceType` can never disagree with the value on the returned row.
 */
function sourceTypeCaseSql(): string {
  const uri = "LOWER(COALESCE(doc_key, source_uri, ''))";
  const sourceTypeClass = "LOWER(TRIM(COALESCE(source_class, '')))";
  return `CASE
    WHEN ${uri} LIKE 'gitlab://%' OR ${sourceTypeClass} = 'gitlab' THEN 'gitlab'
    WHEN ${uri} LIKE 'gitea://%' OR ${sourceTypeClass} = 'gitea' THEN 'gitea'
    WHEN ${uri} LIKE 'github://%' OR ${sourceTypeClass} = 'github' THEN 'github'
    WHEN ${uri} LIKE 'paperless://%' OR ${sourceTypeClass} = 'paperless-ngx' THEN 'paperless-ngx'
    WHEN ${uri} LIKE 'upload://%' OR ${uri} LIKE 'file://%' OR ${uri} LIKE 'dir://%'
      OR ${sourceTypeClass} = '${BULK_UPLOAD_CLASS}' THEN 'upload'
    WHEN ${sourceTypeClass} IN (${GENERIC_SOURCE_CLASS_SQL}) THEN 'api'
    ELSE ${sourceTypeClass}
  END`;
}

/**
 * Filter for any requested source type — `github`, `gitlab`, `gitea`,
 * `paperless-ngx`, `upload`, `api` or a connector plugin id.
 *
 * The requested value is bound as a parameter and compared against the same
 * classification the row reports, so an unknown connector id filters its own
 * documents instead of being silently dropped.
 */
function sourceTypeFilter(sourceType: string): { sql: string; params: unknown[] } {
  return { sql: `(${sourceTypeCaseSql()} = ?)`, params: [sourceType.trim().toLowerCase()] };
}

function parseMetadata(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed metadata blob never hides the document itself.
  }
  return {};
}

function extensionOf(filename: string): string {
  const base = filename.toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1);
}

/** Cheap `sqlite_master` probe so legacy DBs without the additive tables still answer. */
function tableExists(db: DatabaseHandle, table: string): boolean {
  try {
    const row = queryOne<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      [table],
    );
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Cheap `PRAGMA table_info` probe for one additive column, so a bare legacy
 * database (a table that predates the column) still answers instead of throwing
 * `no such column` deep inside a grouped CTE.
 */
function tableHasColumn(db: DatabaseHandle, table: string, column: string): boolean {
  try {
    if (!tableExists(db, table)) return false;
    const rows = queryAll<{ name: string }>(db, `PRAGMA table_info(${table})`, []);
    return rows.some((row) => row.name === column);
  } catch {
    return false;
  }
}

/**
 * A vector is "dense" when a real embedder produced it. The built-in
 * `cortex-ngram-hash*` (and any other `hash*`) embedder is the Tier A lexical
 * stand-in, so it never counts as a Tier C embedding.
 *
 * The predicate is parameterized by table alias because the coverage memo
 * fingerprints exactly the same rows the coverage query counts — the two can
 * never disagree about what "embedded" means.
 */
function denseEmbedderPredicate(alias: string): string {
  return `${alias}embedder_id NOT LIKE 'cortex-ngram-hash%' AND ${alias}embedder_id NOT LIKE 'hash%'`;
}

const DENSE_VECTOR_PREDICATE = denseEmbedderPredicate("v.");

/**
 * The canonical document key for an evidence row.
 *
 * Derived vision caption evidence lives in its own `evidence` row with an
 * immutable `vision://<parentSourceUri>#<sha16>` URI. Grouping documents by the
 * raw `source_uri` turned every caption into a synthetic document, inflating
 * `/v1/documents` from 184 real documents to 3,049 rows. The caption's parent
 * document key is read from `metadata.parentSourceUri` (written by the vision
 * worker), falling back to the URI between `vision://` and `#`, and only then
 * to the raw source URI. The `evidence` row itself is left untouched, so recall
 * citations still point at the exact `vision://<parent>#<sha16>` URI.
 */
export function documentKeySql(alias = "e"): string {
  return `CASE
    WHEN ${alias}.source_uri LIKE 'vision://%'
         AND json_valid(${alias}.metadata_json)
         AND NULLIF(json_extract(${alias}.metadata_json, '$.parentSourceUri'), '') IS NOT NULL
      THEN json_extract(${alias}.metadata_json, '$.parentSourceUri')
    WHEN ${alias}.source_uri LIKE 'vision://%'
         AND instr(${alias}.source_uri, '#') > 10
      THEN substr(${alias}.source_uri, 10, instr(${alias}.source_uri, '#') - 10)
    ELSE COALESCE(NULLIF(${alias}.source_uri, ''), 'evidence://' || ${alias}.id)
  END`;
}

/**
 * Distinct canonical non-empty active source documents in one scope.
 *
 * Uses the exact {@link documentKeySql} folding expression `listScopeDocuments`
 * groups by, so a `vision://<parent>#<sha16>` caption row counts under its
 * parent document instead of inflating the scope's document count. The
 * `WHERE` predicate matches the stats counters (`/v1/graph?mode=stats`,
 * `graphInspect().stats.documents`): active rows with a non-empty `source_uri`.
 */
export function countCanonicalScopeDocuments(db: DatabaseHandle, scopeId: string): number {
  const row = queryOne<{ n: number | null }>(
    db,
    `SELECT COUNT(DISTINCT ${documentKeySql("e")}) AS n
       FROM evidence e
      WHERE e.scope_id = ? AND e.status = 'active'
        AND e.source_uri IS NOT NULL AND e.source_uri <> ''`,
    [scopeId],
  );
  return Number(row?.n ?? 0);
}

/**
 * Documents grouped by canonical {@link documentKeySql} key, one row per
 * document, with the additive Tier A–D counters. Joins are skipped (and the
 * counters pinned to 0) when the database predates `vectors` /
 * `enrichment_state`, so bare SQLite files and legacy fixtures answer instead
 * of throwing.
 *
 * `hasEnrichmentStatus` is the `enrichment_state.status` column probe: when it
 * is missing, every row is treated as `enriched` (the legacy meaning), so a
 * database that predates the column is never misread as "nothing enriched".
 *
 * The evidence predicate (`status = 'active' AND expired_at IS NULL`) is the
 * exact one `enrichmentProgress()` and `listUnenrichedEvidenceIds()` use, so
 * document/chunk coverage can never disagree with the enrichment queue.
 */
function documentsCteSql(
  hasVectors: boolean,
  hasEnrichmentState: boolean,
  hasEnrichmentStatus: boolean,
): string {
  const vectorJoin = hasVectors
    ? `LEFT JOIN vectors v
         ON v.owner_id = e.id AND v.owner_type = 'evidence' AND ${DENSE_VECTOR_PREDICATE}`
    : "";
  const enrichmentJoin = hasEnrichmentState
    ? `LEFT JOIN enrichment_state s
         ON s.evidence_id = e.id AND s.content_hash = e.content_hash`
    : "";
  const embeddedChunks = hasVectors
    ? "SUM(CASE WHEN v.owner_id IS NOT NULL THEN 1 ELSE 0 END)"
    : "0";
  // `enriched` and `skipped_low_signal` are disjoint terminal outcomes: a
  // skipped stub is terminal (it closes `graphComplete`) but is never reported
  // as enriched.
  const enrichedChunks = hasEnrichmentState
    ? hasEnrichmentStatus
      ? "SUM(CASE WHEN s.evidence_id IS NOT NULL AND COALESCE(s.status, 'enriched') = 'enriched' THEN 1 ELSE 0 END)"
      : "SUM(CASE WHEN s.evidence_id IS NOT NULL THEN 1 ELSE 0 END)"
    : "0";
  const skippedLowSignalChunks =
    hasEnrichmentState && hasEnrichmentStatus
      ? "SUM(CASE WHEN s.evidence_id IS NOT NULL AND s.status = 'skipped_low_signal' THEN 1 ELSE 0 END)"
      : "0";
  const lastEnrichedAt = hasEnrichmentState
    ? hasEnrichmentStatus
      ? "MAX(CASE WHEN COALESCE(s.status, 'enriched') = 'enriched' THEN s.enriched_at END)"
      : "MAX(s.enriched_at)"
    : "NULL";
  // The reported model must be the one that produced `last_enriched_at`.
  // `MAX(model_id)` would pick lexicographically ("zzz-older" could win over a
  // newer "aaa-newer"), so the aggregate keys on a zero-padded timestamp and
  // strips the key back off, yielding NULL when no chunk is enriched. Only
  // really-enriched rows count, so `system:low-signal` never overwrites the
  // model of a document that was genuinely enriched.
  const enrichedRowPredicate =
    "s.evidence_id IS NOT NULL AND COALESCE(s.status, 'enriched') = 'enriched'";
  const enrichmentModel = hasEnrichmentState
    ? `SUBSTR(MAX(CASE WHEN ${
        hasEnrichmentStatus ? enrichedRowPredicate : "s.evidence_id IS NOT NULL"
      } THEN printf('%020d|', s.enriched_at) || s.model_id END), 22)`
    : "NULL";
  // Wave 34: a crypto-shredded chunk stores `content = NULL`; its plaintext size
  // rides in `metadata.contentBytes`, so summing only `LENGTH(content)` made a
  // fully encrypted document report 0 bytes. Summing the per-chunk plaintext
  // size (column, else `contentBytes`) reports the exact document total, and a
  // caller-supplied document-level `metadata.byteLength` still wins below.
  const chunkBytes = `CASE
    WHEN e.content IS NOT NULL THEN LENGTH(CAST(e.content AS BLOB))
    WHEN json_valid(e.metadata_json)
      THEN COALESCE(CAST(json_extract(e.metadata_json, '$.contentBytes') AS INTEGER), 0)
    ELSE 0
  END`;
  // A `vision://` caption chunk derives from a real document and must never
  // overwrite the parent's representative metadata, source class, filename,
  // source type or byte accounting. Prefer the parent (non-vision) chunks, with
  // a fallback so a group consisting only of caption rows is still addressable.
  const parentRow = "(e.source_uri IS NULL OR e.source_uri NOT LIKE 'vision://%')";
  return `SELECT ${documentKeySql("e")} AS doc_key,
                 COUNT(*) AS chunk_count,
                 COALESCE(SUM(CASE WHEN ${parentRow} THEN ${chunkBytes} END),
                           SUM(${chunkBytes}), 0) AS total_bytes,
                 MAX(e.recorded_at) AS recorded_at,
                 COALESCE(
                   MAX(CASE WHEN ${parentRow} THEN e.source_class END),
                   MAX(CASE WHEN COALESCE(e.source_class, '') <> 'vision_caption' THEN e.source_class END),
                   MAX(e.source_class)
                 ) AS source_class,
                 COALESCE(
                   MAX(CASE WHEN ${parentRow} THEN e.metadata_json END),
                   MAX(e.metadata_json)
                 ) AS metadata_json,
                 COALESCE(
                   MIN(CASE WHEN ${parentRow}
                            THEN COALESCE(NULLIF(e.source_uri, ''), 'evidence://' || e.id) END),
                   MIN(${documentKeySql("e")})
                 ) AS source_uri,
                 ${embeddedChunks} AS embedded_chunks,
                 ${enrichedChunks} AS enriched_chunks,
                 ${skippedLowSignalChunks} AS skipped_low_signal_chunks,
                 ${lastEnrichedAt} AS last_enriched_at,
                 ${enrichmentModel} AS enrichment_model
          FROM evidence e
          ${vectorJoin}
          ${enrichmentJoin}
          WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
          GROUP BY doc_key`;
}

/**
 * Tier A–D status from the per-document counters.
 *
 * `skippedLowSignalChunks` is terminal-but-not-enriched. The statuses are
 * mutually exclusive and mirror {@link enrichmentFilterSql} exactly, so an
 * `?enrichment=` filter returns precisely the documents a status names.
 */
function enrichmentStatusOf(
  chunkCount: number,
  embeddedChunks: number,
  enrichedChunks: number,
  skippedLowSignalChunks: number,
): DocumentEnrichmentStatus {
  const terminal = enrichedChunks + skippedLowSignalChunks;
  if (chunkCount > 0 && enrichedChunks === 0 && skippedLowSignalChunks >= chunkCount) {
    return "skipped_low_signal";
  }
  if (chunkCount > 0 && enrichedChunks > 0 && terminal >= chunkCount) return "tier_d";
  if (enrichedChunks > 0 && terminal < chunkCount) return "partial";
  if (
    enrichedChunks === 0 &&
    terminal < chunkCount &&
    chunkCount > 0 &&
    embeddedChunks >= chunkCount
  ) {
    return "embedded";
  }
  return "basic";
}

function enrichmentFilterSql(filter: string | undefined): string | undefined {
  const normalized = typeof filter === "string" ? filter.trim().toLowerCase() : "";
  /** Terminal coverage: really-enriched plus honestly-skipped chunks. */
  const terminal = "(enriched_chunks + skipped_low_signal_chunks)";
  switch (normalized) {
    case "":
    case "all":
    case "any":
      return undefined;
    case "skipped_low_signal":
      return "(chunk_count > 0 AND enriched_chunks = 0 AND skipped_low_signal_chunks >= chunk_count)";
    case "tier_d":
    case "tier-d":
    case "tierd":
    case "enriched":
      return `(chunk_count > 0 AND enriched_chunks > 0 AND ${terminal} >= chunk_count)`;
    case "unenriched":
    case "gaps":
      return `(${terminal} < chunk_count)`;
    case "partial":
      return `(enriched_chunks > 0 AND ${terminal} < chunk_count)`;
    case "embedded":
      return `(enriched_chunks = 0 AND ${terminal} < chunk_count AND embedded_chunks >= chunk_count AND chunk_count > 0)`;
    case "basic":
      return `(enriched_chunks = 0 AND ${terminal} < chunk_count AND embedded_chunks < chunk_count)`;
    default:
      return undefined;
  }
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

/**
 * Full-scope Tier A–D coverage: one grouped pass over the scope's active
 * evidence, never narrowed by search, paging or the enrichment filter.
 *
 * The grouped pass is the most expensive read on a live scope (68,863 chunks
 * across 1,615 documents is ~200 ms), and `/v1/graph/core` asks for it on every
 * call — so the answer is memoized per `(connection, scope)` behind a
 * {@link coverageWatermark}: a hit costs one cheap index-only fingerprint
 * (< 1 ms of work plus ~8 ms of counting at 68,863 chunks) instead of the full
 * regroup, and ANY evidence, enrichment or embedding change moves the
 * watermark immediately, so the cached object can never be stale.
 */
const COVERAGE_MEMO = new WeakMap<DatabaseHandle, Map<string, CoverageMemoEntry>>();
/** Bounded per connection; scopes are few, but a long-lived process must not grow forever. */
const COVERAGE_MEMO_MAX_SCOPES = 256;

interface CoverageMemoEntry {
  watermark: string;
  value: ScopeDocumentsCoverage;
}

function coverageMemoFor(db: DatabaseHandle): Map<string, CoverageMemoEntry> {
  let memo = COVERAGE_MEMO.get(db);
  if (!memo) {
    memo = new Map();
    COVERAGE_MEMO.set(db, memo);
  }
  return memo;
}

/**
 * The exact inputs of the coverage value, as one cheap fingerprint.
 *
 * Every component is an index-only scan (or an O(1) seek) on an existing
 * per-scope index, so the fingerprint costs ~8 ms at 68,863 chunks instead of
 * the ~200 ms regroup it validates:
 *
 *  - `max_seq` — the scope's monotonic sequence (`MAX(seq)`, a single index
 *    seek): every append to the scope moves it. Evidence is append-only
 *    (nothing in the engine issues `DELETE FROM evidence`; `forget()` retracts),
 *    so an append can never hide behind an unchanged watermark.
 *  - `retracted` — `COUNT(*) … status = 'retracted'` (an index seek on the
 *    `(scope_id, status)` index, so it reads only the retracted rows, not all
 *    68,863): a retraction or un-retraction changes it immediately. `active`
 *    is `total - retracted`, and the row count only changes through appends —
 *    which move `max_seq` — so the active/inactive counts of the brief are
 *    covered by this O(1) pair. (A payload wipe always retracts in the same
 *    transaction, so the unindexed `expired_at` column never needs a scan.)
 *  - `enrichment` / `enriched_at` — `enrichment_state` rows and their latest
 *    timestamp: Tier D enrichment added, removed or re-run.
 *  - `dense` — vectors that count as Tier C by the exact
 *    {@link DENSE_VECTOR_PREDICATE} the coverage query uses: an embedding
 *    added, deleted, or replaced hash → dense.
 *
 * A `null` return means "cannot fingerprint this handle" (legacy schema), and
 * the caller then always recomputes instead of trusting a memo.
 */
function coverageWatermark(
  db: DatabaseHandle,
  scopeId: string,
  hasVectors: boolean,
  hasEnrichmentState: boolean,
  hasEnrichmentStatus: boolean,
  hasVision: boolean,
): string | null {
  const row = queryOne<{
    max_seq: number | null;
    retracted: number | null;
    enrichment: string | null;
    skipped: number | null;
    dense: number | null;
    vision: string | null;
  }>(
    db,
    `SELECT
       (SELECT COALESCE(MAX(seq), 0) FROM evidence WHERE scope_id = ?) AS max_seq,
       (SELECT COUNT(*) FROM evidence WHERE scope_id = ? AND status = 'retracted') AS retracted,
       ${
         hasEnrichmentState
           ? `(SELECT COUNT(*) || ':' || COALESCE(MAX(enriched_at), 0)
                FROM enrichment_state WHERE scope_id = ?) AS enrichment`
           : "NULL AS enrichment"
       },
       ${
         hasEnrichmentState && hasEnrichmentStatus
           ? `(SELECT COUNT(*) FROM enrichment_state
                WHERE scope_id = ? AND status = 'skipped_low_signal') AS skipped`
           : "0 AS skipped"
       },
       ${
         hasVectors
           ? `(SELECT COUNT(*) FROM vectors WHERE scope_id = ?
                 AND ${denseEmbedderPredicate("")}) AS dense`
           : "0 AS dense"
       },
       ${
         hasVision
           ? `(SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), 0)
                || ':' || COALESCE(SUM(CASE WHEN status = 'captioned' THEN 1 ELSE 0 END), 0)
                || ':' || COALESCE(SUM(CASE WHEN status = 'skipped_low_signal' THEN 1 ELSE 0 END), 0)
                || ':' || COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)
                || ':' || COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0)
                ${
                  tableHasColumn(db, "vision_images", "failure_class")
                    ? `|| ':' || COALESCE(SUM(CASE WHEN status = 'failed' AND failure_class = 'permanent'
                                                    THEN 1 ELSE 0 END), 0)`
                    : ""
                }
                FROM vision_images WHERE scope_id = ?) AS vision`
           : "NULL AS vision"
       }`,
    [
      scopeId,
      scopeId,
      ...(hasEnrichmentState ? [scopeId] : []),
      ...(hasEnrichmentState && hasEnrichmentStatus ? [scopeId] : []),
      ...(hasVectors ? [scopeId] : []),
      ...(hasVision ? [scopeId] : []),
    ],
  );
  if (!row) return null;
  return [
    Number(row.max_seq ?? 0),
    Number(row.retracted ?? 0),
    row.enrichment ?? "-",
    // A chunk flipping `skipped_low_signal` -> `enriched` keeps the row count
    // and the row set unchanged, so the skipped count must take part in the
    // fingerprint or the memo would serve a stale coverage value. The count is
    // an index-only seek on `idx_enrichment_state_status`.
    Number(row.skipped ?? 0),
    Number(row.dense ?? 0),
    // Registering or captioning an image moves this fingerprint: the row count
    // changes on registration, `updated_at` on any transition, the per-status
    // counters catch a `pending` -> `captioned` / `failed` flip even under a
    // frozen test clock where two transitions share one timestamp, and (when
    // present) the permanent-failure count catches a failure-class flip that
    // leaves status and `updated_at` untouched.
    row.vision ?? "-",
    hasVectors ? 1 : 0,
    hasEnrichmentState ? 1 : 0,
    hasEnrichmentStatus ? 1 : 0,
    hasVision ? 1 : 0,
  ].join(":");
}

function scopeDocumentsCoverage(
  db: DatabaseHandle,
  scopeId: string,
  hasVectors: boolean,
  hasEnrichmentState: boolean,
  hasEnrichmentStatus: boolean,
  hasVision: boolean,
): ScopeDocumentsCoverage {
  let watermark: string | null = null;
  try {
    watermark = coverageWatermark(
      db,
      scopeId,
      hasVectors,
      hasEnrichmentState,
      hasEnrichmentStatus,
      hasVision,
    );
  } catch {
    // A handle that cannot answer the fingerprint always recomputes.
    watermark = null;
  }
  const memo = watermark === null ? undefined : coverageMemoFor(db);
  if (memo && watermark !== null) {
    const cached = memo.get(scopeId);
    // The value is copied out, so a caller mutating its result can never
    // corrupt the memo (and two callers never share one object). The nested
    // `vision` block is copied too, for the same reason.
    if (cached && cached.watermark === watermark) return copyCoverage(cached.value);
  }
  const value = computeScopeDocumentsCoverage(
    db,
    scopeId,
    hasVectors,
    hasEnrichmentState,
    hasEnrichmentStatus,
    hasVision,
  );
  if (memo && watermark !== null) {
    if (memo.size >= COVERAGE_MEMO_MAX_SCOPES && !memo.has(scopeId)) memo.clear();
    memo.set(scopeId, { watermark, value });
  }
  return copyCoverage(value);
}

/** Shallow copy plus a copy of the nested `vision` block. */
function copyCoverage(coverage: ScopeDocumentsCoverage): ScopeDocumentsCoverage {
  const copy: ScopeDocumentsCoverage = { ...coverage };
  if (coverage.vision) copy.vision = { ...coverage.vision };
  return copy;
}

function computeScopeDocumentsCoverage(
  db: DatabaseHandle,
  scopeId: string,
  hasVectors: boolean,
  hasEnrichmentState: boolean,
  hasEnrichmentStatus: boolean,
  hasVision: boolean,
): ScopeDocumentsCoverage {
  let row: ScopeCoverageRow | undefined;
  try {
    row = queryOne<ScopeCoverageRow>(
      db,
      `WITH docs AS (${documentsCteSql(hasVectors, hasEnrichmentState, hasEnrichmentStatus)})
       SELECT COUNT(*) AS total_documents,
              COALESCE(SUM(CASE WHEN chunk_count > 0 AND enriched_chunks > 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) >= chunk_count
                                THEN 1 ELSE 0 END), 0)
                AS tier_d_documents,
              COALESCE(SUM(CASE WHEN enriched_chunks > 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                THEN 1 ELSE 0 END), 0)
                AS partial_documents,
              COALESCE(SUM(CASE WHEN enriched_chunks = 0 AND chunk_count > 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                  AND embedded_chunks >= chunk_count
                                THEN 1 ELSE 0 END), 0)
                AS embedded_documents,
              COALESCE(SUM(CASE WHEN enriched_chunks = 0
                                  AND (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                  AND embedded_chunks < chunk_count
                                THEN 1 ELSE 0 END), 0)
                AS basic_documents,
              COALESCE(SUM(CASE WHEN chunk_count > 0 AND enriched_chunks = 0
                                  AND skipped_low_signal_chunks >= chunk_count
                                THEN 1 ELSE 0 END), 0)
                AS skipped_low_signal_documents,
              COALESCE(SUM(chunk_count), 0) AS total_chunks,
              COALESCE(SUM(embedded_chunks), 0) AS embedded_chunks,
              COALESCE(SUM(enriched_chunks), 0) AS enriched_chunks,
              COALESCE(SUM(skipped_low_signal_chunks), 0) AS skipped_low_signal_chunks,
              COALESCE(SUM(CASE WHEN (enriched_chunks + skipped_low_signal_chunks) < chunk_count
                                THEN 1 ELSE 0 END), 0)
                AS unenriched_documents
       FROM docs`,
      [scopeId],
    );
  } catch {
    return emptyCoverage();
  }
  if (!row) return emptyCoverage();
  const totalDocuments = Number(row.total_documents ?? 0);
  const totalChunks = Number(row.total_chunks ?? 0);
  const enrichedChunks = Number(row.enriched_chunks ?? 0);
  const skippedLowSignalChunks = Number(row.skipped_low_signal_chunks ?? 0);
  const terminalChunks = enrichedChunks + skippedLowSignalChunks;
  const coverage: ScopeDocumentsCoverage = {
    totalDocuments,
    tierDDocuments: Number(row.tier_d_documents ?? 0),
    partialDocuments: Number(row.partial_documents ?? 0),
    embeddedDocuments: Number(row.embedded_documents ?? 0),
    basicDocuments: Number(row.basic_documents ?? 0),
    skippedLowSignalDocuments: Number(row.skipped_low_signal_documents ?? 0),
    unenrichedDocuments: Math.max(0, Number(row.unenriched_documents ?? 0)),
    totalChunks,
    embeddedChunks: Number(row.embedded_chunks ?? 0),
    enrichedChunks,
    skippedLowSignalChunks,
    unenrichedChunks: Math.max(0, totalChunks - terminalChunks),
    // Text Tier D completeness only — `vision.visionComplete` below is the
    // independent image statement.
    graphComplete: totalChunks > 0 && terminalChunks >= totalChunks,
  };
  if (hasVision) coverage.vision = readVisionCoverage(db, scopeId);
  return coverage;
}

/**
 * One entry per source document (not per chunk), inferred from active evidence.
 *
 * Documents are grouped by `source_uri`; evidence without a source URI falls
 * back to `evidence://<id>` so it is still addressable. Search, source-type and
 * enrichment filters run in SQL over the grouped rows, so only the requested
 * page crosses into JS. The returned `coverage` is always scope-wide.
 *
 * Source type is classified by {@link inferSourceType} (URI scheme, then the
 * connector `source_class`, then the ingest-method classes) and filtered with
 * the identical SQL expression, so any requested type — `github`, `gitlab`,
 * `gitea`, `paperless-ngx`, `upload`, `api` or a connector plugin id — both
 * reports and filters consistently.
 */
export function listScopeDocuments(
  db: DatabaseHandle,
  scopeId: string,
  options: ScopeDocumentsOptions = {},
): ScopeDocumentsResult {
  const limit = clampInt(options.limit, DOCUMENTS_DEFAULT_LIMIT, 1, DOCUMENTS_MAX_LIMIT);
  const offset = clampInt(options.offset, 0, 0, 1_000_000_000);
  const query = typeof options.query === "string" ? options.query.trim() : "";
  // Any non-empty source type is honoured: the historic three, the multi-forge
  // schemes (`gitlab`, `gitea`, `paperless-ngx`) and connector plugin ids.
  // `all` / `*` (case-insensitive) and the empty string mean "no filter", exactly
  // like `enrichment: "all"` — `/ui` sends `sourceType=all` for its unfiltered
  // Documents tab, and binding that literal would filter on `sourceType = 'all'`
  // and return zero documents.
  const rawSourceType =
    typeof options.sourceType === "string" ? options.sourceType.trim().toLowerCase() : "";
  const sourceType =
    rawSourceType.length > 0 && rawSourceType !== "all" && rawSourceType !== "*"
      ? rawSourceType
      : undefined;
  const hasVectors = tableExists(db, "vectors");
  const hasEnrichmentState = tableExists(db, "enrichment_state");
  const hasEnrichmentStatus = hasEnrichmentState && tableHasColumn(db, "enrichment_state", "status");
  // Purely additive read: on a database that predates the vision layer the
  // tables are absent, no document gains a `vision` field and no coverage key
  // is invented — and nothing here creates a table.
  const hasVision = tableExists(db, "vision_images");

  const filters: string[] = [];
  const filterParams: unknown[] = [];
  if (query.length > 0) {
    const pattern = `%${query.toLowerCase().replace(/[\\%_]/gu, "\\$&")}%`;
    filters.push(
      `(LOWER(doc_key) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(metadata_json, '')) LIKE ? ESCAPE '\\')`,
    );
    filterParams.push(pattern, pattern);
  }
  if (sourceType) {
    const filter = sourceTypeFilter(sourceType);
    filters.push(filter.sql);
    filterParams.push(...filter.params);
  }
  const enrichmentFilter = enrichmentFilterSql(options.enrichment);
  if (enrichmentFilter) filters.push(enrichmentFilter);
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";

  const grouped = documentsCteSql(hasVectors, hasEnrichmentState, hasEnrichmentStatus);

  // The filtered total rides along on the page query (`COUNT(*) OVER ()`), so a
  // document list costs one grouped pass for the page plus one for the
  // scope-wide coverage. The extra `COUNT(*)` query only runs when the page is
  // empty at a non-zero offset, where `COUNT(*) OVER ()` has no row to report.
  const rows = queryAll<DocumentGroupRow>(
    db,
    `WITH docs AS (${grouped})
     SELECT doc_key, chunk_count, total_bytes, recorded_at, source_class, metadata_json, source_uri,
            embedded_chunks, enriched_chunks, skipped_low_signal_chunks,
            last_enriched_at, enrichment_model,
            COUNT(*) OVER () AS _filtered_total
     FROM docs
     ${where}
     ORDER BY recorded_at DESC, doc_key ASC
     LIMIT ? OFFSET ?`,
    [scopeId, ...filterParams, limit, offset],
  );
  let total = rows.length > 0 ? Number(rows[0]?._filtered_total ?? rows.length) : 0;
  if (rows.length === 0 && offset > 0) {
    total =
      queryOne<{ total: number | null }>(
        db,
        `WITH docs AS (${grouped}) SELECT COUNT(*) AS total FROM docs ${where}`,
        [scopeId, ...filterParams],
      )?.total ?? 0;
  }

  const documents = rows.map((row): ScopeDocumentSummary => {
    const metadata = parseMetadata(row.metadata_json);
    const sourceUri = row.doc_key;
    const filename = filenameFromSource(row.source_uri && row.source_uri.length > 0 ? row.source_uri : sourceUri);
    const metaTitle = typeof metadata.title === "string" ? metadata.title.trim() : "";
    const title = metaTitle.length > 0 ? metaTitle : filename;
    const metaFormat = typeof metadata.format === "string" ? metadata.format.trim().toLowerCase() : "";
    const format = metaFormat.length > 0 ? metaFormat : extensionOf(filename) || "unknown";
    const byteLength =
      typeof metadata.byteLength === "number" && Number.isFinite(metadata.byteLength) && metadata.byteLength >= 0
        ? Math.trunc(metadata.byteLength)
        : 0;
    const totalBytes = byteLength > 0 ? byteLength : Math.max(0, row.total_bytes ?? 0);
    const chunkCount = row.chunk_count;
    const embeddedChunks = Math.max(0, Number(row.embedded_chunks ?? 0));
    const enrichedChunks = Math.max(0, Number(row.enriched_chunks ?? 0));
    const skippedLowSignalChunks = Math.max(0, Number(row.skipped_low_signal_chunks ?? 0));
    const lastEnrichedAt =
      typeof row.last_enriched_at === "number" && Number.isFinite(row.last_enriched_at)
        ? row.last_enriched_at
        : undefined;
    const enrichmentModel =
      typeof row.enrichment_model === "string" && row.enrichment_model.trim().length > 0
        ? row.enrichment_model
        : undefined;
    return {
      sourceUri,
      filename,
      title,
      sourceType: inferSourceType(sourceUri, row.source_class ?? ""),
      format,
      chunkCount,
      totalBytes,
      recordedAt: row.recorded_at,
      embeddedChunks,
      enrichedChunks,
      skippedLowSignalChunks,
      enrichmentStatus: enrichmentStatusOf(
        chunkCount,
        embeddedChunks,
        enrichedChunks,
        skippedLowSignalChunks,
      ),
      ...(lastEnrichedAt !== undefined ? { lastEnrichedAt } : {}),
      ...(enrichmentModel !== undefined ? { enrichmentModel } : {}),
    };
  });

  // Vision counters for exactly this page of documents, only where the
  // document actually registered images (and only when the additive table
  // exists). A document with no images keeps no `vision` field at all, so a
  // reader can never mistake "no images" for "zero captioned".
  if (hasVision && documents.length > 0) {
    const visionCounts = readVisionDocumentCounts(
      db,
      scopeId,
      documents.map((document) => document.sourceUri),
    );
    if (visionCounts.size > 0) {
      for (const document of documents) {
        const counts = visionCounts.get(document.sourceUri);
        if (counts && counts.imagesTotal > 0) document.vision = counts;
      }
    }
  }

  return {
    scopeId,
    total,
    offset,
    limit,
    documents,
    coverage: scopeDocumentsCoverage(
      db,
      scopeId,
      hasVectors,
      hasEnrichmentState,
      hasEnrichmentStatus,
      hasVision,
    ),
  };
}

/**
 * Lexical quality gate, identical to the engine's default promotion head.
 *
 * Real corpora carry parser debris (PDF page furniture, symbol soup); the
 * derived PPR layer tolerates it, a visible graph must not.
 */
function isPromotableAutoName(name: string): boolean {
  if (name.length < 2 || name.length > 80) return false;
  if (/[\u0000-\u001f\u007f\ufffd]/u.test(name)) return false;
  const letters = (name.match(/\p{L}/gu) ?? []).length;
  if (letters < 2) return false;
  const alnum = (name.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (alnum / name.length < 0.5) return false;
  if (letters < 3 && /[^\p{L}\p{N}\s]/u.test(name)) return false;
  return true;
}

/**
 * Number of distinct *active source documents* in a scope — the corpus size the
 * Auto-KG defaults scale with (1,615 meeting transcripts, not 68,863 chunks).
 *
 * Grouped exactly like `listScopeDocuments`, and read once per promotion, so
 * the adaptive thresholds cost one scan of `evidence` rather than a pass over
 * every link row.
 */
function scopeDocumentTotal(gateway: WriteGateway, scopeId: string): number {
  try {
    return (
      gateway.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (
           SELECT ${documentKeySql("e")} AS doc_key
           FROM evidence e
           WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
           GROUP BY doc_key
         )`,
        [scopeId],
      )?.n ?? 0
    );
  } catch {
    // A legacy database without the active/expiry columns cannot size the
    // corpus; the small-corpus defaults are the safe fallback.
    return 0;
  }
}

/**
 * Deletes the stale junk `auto` entities a pre-hygiene promotion left behind
 * (`"Yeah"`, `"I've"`, `"I'll"`, `"It's"`, …) together with **every** relation
 * that lists them as an endpoint and their mention links.
 *
 * Scoped so it can never touch real knowledge: only `kind = 'auto'` rows whose
 * deterministic `ent_auto_*` id marks them as zero-LLM promotions, and only
 * when `isNoiseAutoEntity()` rejects the stored name. Runs on rebuild, so an
 * existing database loses `"Yeah"` when the operator clicks Rebuild Graph —
 * without re-ingesting a single document.
 *
 * The relation delete is deliberately *not* limited to `co_occurs`: an older
 * build (or a hand-written fixture) may have attached a typed edge to a junk
 * node, and deleting the entity alone would leave an orphan relation — and an
 * orphan `entity_degrees` row — that no read path could ever resolve. Removing
 * every referencing edge first is what makes the prune total.
 */
function pruneStaleAutoEntities(gateway: WriteGateway, scopeId: string): number {
  const rows = gateway.all<{ id: string; normalized_name: string }>(
    `SELECT id, normalized_name FROM entities
      WHERE scope_id = ? AND kind = 'auto' AND id LIKE 'ent\\_auto\\_%' ESCAPE '\\'
      ORDER BY id ASC`,
    [scopeId],
  );
  const junk: string[] = [];
  for (const row of rows) {
    if (isNoiseAutoEntity(row.normalized_name)) junk.push(row.id);
  }
  for (let start = 0; start < junk.length; start += PROMOTE_PRUNE_BATCH) {
    const batch = junk.slice(start, start + PROMOTE_PRUNE_BATCH);
    const list = placeholders(batch.length);
    gateway.run(
      `DELETE FROM relations
        WHERE scope_id = ?
          AND (from_entity_id IN (${list}) OR to_entity_id IN (${list}))`,
      [scopeId, ...batch, ...batch],
    );
    gateway.run(`DELETE FROM entity_links WHERE scope_id = ? AND entity_id IN (${list})`, [
      scopeId,
      ...batch,
    ]);
    gateway.run(`DELETE FROM entities WHERE scope_id = ? AND kind = 'auto' AND id IN (${list})`, [
      scopeId,
      ...batch,
    ]);
  }
  return junk.length;
}

/**
 * Uncapped Auto-KG promotion.
 *
 * The engine's `promoteAutoGraph()` keeps to a fixed head (2k entities / 20k
 * co-occurrence edges) so an ingest job stays cheap. Operators who deliberately
 * want the *whole* clean derived graph call this instead: with `maxEntities` /
 * `maxRelations` undefined (or `<= 0`) every clean auto name and every
 * co-occurrence pair at or above `minCooccurrence` is promoted. Explicit
 * positive caps are respected and, unless `preserveHead` is set, the promoted
 * set is trimmed to exactly that cap.
 *
 * Four corpus-hygiene rules keep a 10^5-name graph readable:
 *
 * 1. `isNoiseAutoEntity()` rejects fillers and contractions (`"Yeah"`,
 *    `"I've"`) before promotion, and the same gate prunes stale junk
 *    `ent_auto_*` rows already persisted in `entities` on rebuild;
 * 2. ultra-generic hubs keep their entity row but generate no `co_occurs`
 *    edges, so filler can no longer form a quadratic cross-meeting hairball.
 *    A name is a hub when `doc_freq > max(25, floor(totalDocs * 0.25))` **and**
 *    the scope has more than 40 active documents. The floor is `25` documents,
 *    so damping only ever starts at 26 (or more) documents — never at a
 *    quarter of a tiny corpus — and the `max()` makes the threshold
 *    monotonic in corpus size: 40 docs → 26+, 100 docs → 26+, 200 docs → 51+,
 *    1,615 docs → 404+;
 * 3. `minCooccurrence` defaults to 2 for corpora above 50 documents (a genuine
 *    cross-document signal) and to 1 for smaller ones;
 * 4. `entity_degrees` is rebuilt once at the end from the final `relations`.
 *
 * Idempotent: rows are deterministic (`ent_auto_<hash>`) and inserted with
 * `INSERT OR IGNORE` / `upsertEntity`, so repeated calls only add what is
 * missing. `entity_links` (`mentions`) are bounded to 10 per top-2000 entity so
 * neighborhood expansion stays fast even with the full graph promoted.
 */
export function promoteAutoGraphUncapped(
  gateway: WriteGateway,
  scopeId: string,
  options: PromoteAutoGraphOptions = {},
): PromoteAutoGraphResult {
  const startedAt = Date.now();
  const explicitEntities =
    typeof options.maxEntities === "number" && Number.isFinite(options.maxEntities) && options.maxEntities > 0
      ? Math.trunc(options.maxEntities)
      : undefined;
  const explicitRelations =
    typeof options.maxRelations === "number" && Number.isFinite(options.maxRelations) && options.maxRelations > 0
      ? Math.trunc(options.maxRelations)
      : undefined;
  // Corpus size drives the defaults, never the caller's explicit threshold: a
  // >50-document corpus needs two documents of evidence before a pair is a
  // signal, while a small corpus keeps the permissive threshold of 1.
  const totalDocs = scopeDocumentTotal(gateway, scopeId);
  const minCooccurrence =
    typeof options.minCooccurrence === "number" && Number.isFinite(options.minCooccurrence)
      ? clampInt(options.minCooccurrence, 1, 1, 1_000)
      : totalDocs > PROMOTE_LARGE_SCOPE_DOCS
        ? 2
        : 1;
  const preserveHead = options.preserveHead ?? false;
  const now = options.now ?? gateway.now();

  const preservedEntities = preserveHead
    ? (gateway.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND created_by = ?",
        [scopeId, PROMOTE_CREATED_BY],
      )?.n ?? 0)
    : 0;
  const preservedRelations = preserveHead
    ? (gateway.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate = 'co_occurs'",
        [scopeId],
      )?.n ?? 0)
    : 0;

  const entityCap = explicitEntities === undefined ? Number.POSITIVE_INFINITY : explicitEntities;
  const relationCap = explicitRelations === undefined ? Number.POSITIVE_INFINITY : explicitRelations;
  const keptEntityLimit = Math.max(entityCap, preservedEntities);
  const keptRelationLimit = Math.max(relationCap, preservedRelations);
  const candidateLimit =
    explicitEntities === undefined
      ? -1
      : Math.min(Math.max(keptEntityLimit * PROMOTE_CANDIDATE_OVERFETCH, 100), PROMOTE_CANDIDATE_MAX);

  const counts = gateway.transaction(() => {
    // Stale junk from a pre-hygiene build leaves before any counting, so the
    // returned deltas and the rebuilt degree cache describe the clean graph.
    pruneStaleAutoEntities(gateway, scopeId);
    const candidates = gateway
      .all<AutoCandidateRow>(
        `SELECT s.normalized_name AS normalized_name,
                s.doc_freq AS doc_freq,
                MAX(l.display_name) AS display_name,
                MAX(l.is_title) AS is_title,
                MAX(CASE WHEN l.is_title = 1 THEN l.display_name END) AS title_name
         FROM auto_entity_stats s
         JOIN auto_entity_links l
           ON l.scope_id = s.scope_id AND l.normalized_name = s.normalized_name
         WHERE s.scope_id = ? AND s.doc_freq > 0
         GROUP BY s.normalized_name, s.doc_freq
         ORDER BY
           -- Wave 35 (F1 5 ablation): the Wave 34 bridge-bucket ordering
           -- (2..12 docs before 13..30 before >30) was reverted. On the two
           -- capped scopes it was measured on (musique_2wiki,
           -- graphrag_governance) the bucket promoted generic 2..12-document
           -- phrases ahead of the focal subject entities a capped head is
           -- supposed to keep: a subject named in every document of a small
           -- scope has doc_freq > 12 there, so the bucket demoted exactly the
           -- nodes PPR and hop-chain need at hop 1. The read-time hub guards
           -- (AUTO_HUB_DOC_FREQ_FLOOR = 30 in the hop chain) already reject
           -- mega-hubs on their own, so a clean doc_freq DESC head is the
           -- behaviour that survived the ablation: highest-document-frequency
           -- names first, ties by normalized_name ASC.
           s.doc_freq DESC,
           s.normalized_name ASC
         LIMIT ?`,
        [scopeId, candidateLimit],
      )
      // Two independent gates: the lexical quality gate (parser debris) and the
      // universal noise gate (fillers and contractions).
      .filter((row) => isPromotableAutoName(row.normalized_name) && !isNoiseAutoEntity(row.normalized_name));
    const keptCandidates =
      explicitEntities === undefined ? candidates : candidates.slice(0, keptEntityLimit);

    // Ultra-generic names: present in more than `max(25, 25% of documents)` of a
    // >40-document corpus. They keep an entity row (they *are* mentioned) but
    // generate no `co_occurs` edges, which is what turned a 1,615-transcript
    // corpus into a 500k-edge hairball.
    const hubDocFreq =
      totalDocs > PROMOTE_HUB_MIN_DOCS
        ? Math.max(PROMOTE_HUB_DOC_FLOOR, Math.floor(totalDocs * PROMOTE_HUB_DOC_FRACTION))
        : Number.POSITIVE_INFINITY;
    const hubNames = keptCandidates
      .filter((row) => row.doc_freq > hubDocFreq)
      .map((row) => row.normalized_name);

    const autoEntityCount = (): number =>
      gateway.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND created_by = ?",
        [scopeId, PROMOTE_CREATED_BY],
      )?.n ?? 0;
    const cooccursCount = (): number =>
      gateway.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate = 'co_occurs'",
        [scopeId],
      )?.n ?? 0;

    const entitiesBefore = autoEntityCount();
    gateway.db.exec(
      `CREATE TEMP TABLE IF NOT EXISTS __cortex_promote_kept (id TEXT PRIMARY KEY);
       DELETE FROM __cortex_promote_kept;`,
    );
    const entityIds = new Map<string, string>();
    for (const row of keptCandidates) {
      const normalizedName = row.normalized_name;
      if (normalizedName.length < 2) continue;
      // `entities.id` is a global primary key, so the deterministic hash is
      // scope-qualified — the same name in two scopes must not collide.
      const id = `ent_auto_${sha256Hex(`${scopeId}\u0000${normalizedName}`).slice(0, 16)}`;
      entityIds.set(normalizedName, id);
      gateway.run("INSERT OR IGNORE INTO __cortex_promote_kept (id) VALUES (?)", [id]);
      const displayName = row.title_name ?? row.display_name ?? normalizedName;
      gateway.upsertEntity({
        id,
        scopeId,
        name: displayName,
        normalizedName,
        kind: "auto",
        createdAt: now,
        createdBy: PROMOTE_CREATED_BY,
      });
    }

    const relationsBefore = cooccursCount();
    // Co-occurrence self-join over connection-scoped temp tables: the join is an
    // indexed per-owner lookup, so an all-pairs promotion stays linear in the
    // number of link rows instead of quadratic in the live table.
    gateway.db.exec(
      `CREATE TEMP TABLE IF NOT EXISTS __cortex_promote_top (normalized_name TEXT PRIMARY KEY);
       CREATE TEMP TABLE IF NOT EXISTS __cortex_promote_hub (normalized_name TEXT PRIMARY KEY);
       CREATE TEMP TABLE IF NOT EXISTS __cortex_promote_links (owner_id TEXT NOT NULL, normalized_name TEXT NOT NULL);
       CREATE INDEX IF NOT EXISTS __cortex_promote_links_owner
         ON __cortex_promote_links(owner_id, normalized_name);
       DELETE FROM __cortex_promote_links;
       DELETE FROM __cortex_promote_top;
       DELETE FROM __cortex_promote_hub;`,
    );
    for (const row of keptCandidates) {
      if (row.normalized_name.length < 2) continue;
      gateway.run("INSERT OR IGNORE INTO __cortex_promote_top (normalized_name) VALUES (?)", [
        row.normalized_name,
      ]);
    }
    for (const name of hubNames) {
      gateway.run("INSERT OR IGNORE INTO __cortex_promote_hub (normalized_name) VALUES (?)", [name]);
    }
    gateway.run(
      `INSERT INTO __cortex_promote_links (owner_id, normalized_name)
       SELECT l.owner_id, l.normalized_name
       FROM auto_entity_links l
       JOIN __cortex_promote_top t ON t.normalized_name = l.normalized_name
       WHERE l.scope_id = ?`,
      [scopeId],
    );
    const relationLimit = explicitRelations === undefined ? -1 : keptRelationLimit;
    const pairs = gateway.all<{ from_name: string; to_name: string; co: number }>(
      `SELECT a.normalized_name AS from_name, b.normalized_name AS to_name, COUNT(*) AS co
       FROM __cortex_promote_links a
       CROSS JOIN __cortex_promote_links b
       WHERE b.owner_id = a.owner_id
         AND b.normalized_name > a.normalized_name
         AND a.normalized_name NOT IN (SELECT normalized_name FROM __cortex_promote_hub)
         AND b.normalized_name NOT IN (SELECT normalized_name FROM __cortex_promote_hub)
       GROUP BY a.normalized_name, b.normalized_name
       HAVING COUNT(*) >= ?
       ORDER BY co DESC, a.normalized_name ASC, b.normalized_name ASC
       LIMIT ?`,
      [minCooccurrence, relationLimit],
    );
    const idFor = (name: string): string =>
      entityIds.get(name) ?? `ent_auto_${sha256Hex(`${scopeId}\u0000${name}`).slice(0, 16)}`;
    for (const pair of pairs) {
      gateway.insertRelation({
        id: `rel_auto_${sha256Hex(`${scopeId}\u0000${pair.from_name}\u0000${pair.to_name}`).slice(0, 16)}`,
        scopeId,
        fromEntityId: idFor(pair.from_name),
        toEntityId: idFor(pair.to_name),
        predicate: "co_occurs",
        weight: pair.co,
        createdAt: now,
      });
    }
    gateway.db.exec(
      "DELETE FROM __cortex_promote_links; DELETE FROM __cortex_promote_top; DELETE FROM __cortex_promote_hub",
    );

    // An existing over-cap graph must not keep edges created by an earlier,
    // differently-thresholded build: trim to the strongest explicit cap.
    if (explicitRelations !== undefined && !preserveHead) {
      gateway.run(
        `DELETE FROM relations
         WHERE scope_id = ? AND predicate = 'co_occurs'
           AND id NOT IN (
             SELECT id FROM relations
             WHERE scope_id = ? AND predicate = 'co_occurs'
             ORDER BY weight DESC, id ASC
             LIMIT ?
           )`,
        [scopeId, scopeId, keptRelationLimit],
      );
    }
    // Auto entities that fell outside the kept set (or failed the lexical gate)
    // leave the visible graph with their edges; the derived PPR rows stay.
    gateway.run(
      `DELETE FROM relations
       WHERE scope_id = ? AND predicate = 'co_occurs'
         AND (from_entity_id NOT IN (SELECT id FROM __cortex_promote_kept)
              OR to_entity_id NOT IN (SELECT id FROM __cortex_promote_kept))`,
      [scopeId],
    );
    gateway.run(
      `DELETE FROM entity_links
       WHERE scope_id = ? AND entity_id IN (
         SELECT id FROM entities
         WHERE scope_id = ? AND created_by = ?
           AND id NOT IN (SELECT id FROM __cortex_promote_kept)
       )`,
      [scopeId, scopeId, PROMOTE_CREATED_BY],
    );
    gateway.run(
      `DELETE FROM entities
       WHERE scope_id = ? AND created_by = ?
         AND id NOT IN (SELECT id FROM __cortex_promote_kept)`,
      [scopeId, PROMOTE_CREATED_BY],
    );
    gateway.db.exec("DELETE FROM __cortex_promote_kept;");

    let evidenceLinks = 0;
    for (const row of keptCandidates.slice(0, PROMOTE_EVIDENCE_ENTITY_HEAD)) {
      if (evidenceLinks >= PROMOTE_MAX_EVIDENCE_LINKS) break;
      const entityId = idFor(row.normalized_name);
      const owners = gateway.all<{ owner_id: string }>(
        `SELECT owner_id FROM auto_entity_links
         WHERE scope_id = ? AND normalized_name = ?
         ORDER BY is_title DESC, weight DESC, owner_id ASC
         LIMIT ?`,
        [scopeId, row.normalized_name, PROMOTE_EVIDENCE_LINKS_PER_ENTITY],
      );
      for (const owner of owners) {
        if (evidenceLinks >= PROMOTE_MAX_EVIDENCE_LINKS) break;
        gateway.insertEntityLink({
          id: `el_auto_${sha256Hex(`${entityId}:${owner.owner_id}:mentions`).slice(0, 16)}`,
          scopeId,
          subjectType: "evidence",
          subjectId: owner.owner_id,
          entityId,
          relation: "mentions",
          createdAt: now,
        });
        evidenceLinks += 1;
      }
    }

    // Wave 31: the promotion inserts, replaces and trims relations inside this
    // transaction, so the degree cache is rebuilt once at the end from the
    // final `relations` state (never incrementally per insert).
    gateway.recomputeScopeDegrees(scopeId);

    return {
      entities: autoEntityCount() - entitiesBefore,
      relations: cooccursCount() - relationsBefore,
      entitiesScanned: keptCandidates.length,
    };
  });

  return { ...counts, elapsedMs: Math.max(0, Date.now() - startedAt) };
}
