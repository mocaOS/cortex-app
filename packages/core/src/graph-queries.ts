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

import { normalizeValueText, sha256Hex } from "./crypto.ts";
import type { WriteGateway } from "./gateway.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";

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
}

export interface GraphCoreEdge {
  id: string;
  source: string;
  target: string;
  predicate: string;
  weight: number;
  /** Human-readable relation description, when enriched. */
  description?: string;
}

export interface GraphCoreStats {
  documents: number;
  evidence: number;
  beliefs: number;
  entities: number;
  relations: number;
  connectedEntities: number;
}

export interface GraphCoreResult {
  scopeId: string;
  connectedOnly: boolean;
  limit: number;
  nodes: GraphCoreNode[];
  edges: GraphCoreEdge[];
  stats: GraphCoreStats;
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

export type ScopeDocumentSourceType = "upload" | "github" | "api";

export interface ScopeDocumentSummary {
  sourceUri: string;
  filename: string;
  title: string;
  sourceType: ScopeDocumentSourceType;
  format: string;
  chunkCount: number;
  totalBytes: number;
  recordedAt: number;
}

export interface ScopeDocumentsResult {
  scopeId: string;
  total: number;
  offset: number;
  limit: number;
  documents: ScopeDocumentSummary[];
}

export interface ScopeDocumentsOptions {
  query?: string;
  sourceType?: string;
  limit?: number;
  offset?: number;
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
  chunk_count: number;
  total_bytes: number | null;
  recorded_at: number;
  source_class: string | null;
  metadata_json: string | null;
  source_uri: string | null;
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

const EDGE_ORDER = `CASE WHEN predicate <> 'co_occurs' THEN 0 ELSE 1 END ASC, COALESCE(weight, 1) DESC, id ASC`;

function scopeStats(db: DatabaseHandle, scopeId: string): GraphCoreStats {
  const row = queryOne<{
    documents: number | null;
    evidence: number | null;
    beliefs: number | null;
    entities: number | null;
    relations: number | null;
    connected_entities: number | null;
  }>(
    db,
    `WITH degree AS (${DEGREE_CTE})
     SELECT
       (SELECT COUNT(DISTINCT source_uri) FROM evidence
          WHERE scope_id = ? AND status = 'active'
            AND source_uri IS NOT NULL AND source_uri <> '') AS documents,
       (SELECT COUNT(*) FROM evidence WHERE scope_id = ? AND status = 'active') AS evidence,
       (SELECT COUNT(*) FROM beliefs WHERE scope_id = ?) AS beliefs,
       (SELECT COUNT(*) FROM entities WHERE scope_id = ?) AS entities,
       (SELECT COUNT(*) FROM relations WHERE scope_id = ?) AS relations,
       (SELECT COUNT(*) FROM degree d
          WHERE EXISTS (SELECT 1 FROM entities e WHERE e.id = d.entity_id AND e.scope_id = ?))
         AS connected_entities`,
    [scopeId, scopeId, scopeId, scopeId, scopeId, scopeId, scopeId, scopeId],
  );
  return {
    documents: row?.documents ?? 0,
    evidence: row?.evidence ?? 0,
    beliefs: row?.beliefs ?? 0,
    entities: row?.entities ?? 0,
    relations: row?.relations ?? 0,
    connectedEntities: row?.connected_entities ?? 0,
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
 */
export function queryGraphCore(
  db: DatabaseHandle,
  scopeId: string,
  options: GraphCoreOptions = {},
): GraphCoreResult {
  const limit = clampInt(options.limit, CORE_DEFAULT_LIMIT, 1, CORE_MAX_LIMIT);
  const connectedOnly = options.connectedOnly ?? true;
  const maxEdges = clampInt(options.maxEdges, CORE_DEFAULT_MAX_EDGES, 0, CORE_HARD_MAX_EDGES);

  const nodeRows = queryAll<NodeRow>(
    db,
    `WITH degree AS (${DEGREE_CTE})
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
     ORDER BY degree DESC, doc_freq DESC, e.normalized_name ASC
     LIMIT ?`,
    [scopeId, scopeId, scopeId, limit],
  );
  const nodes = nodeRows.map(mapNode);
  const stats = scopeStats(db, scopeId);

  if (nodes.length === 0) {
    return { scopeId, connectedOnly, limit, nodes: [], edges: [], stats };
  }

  // Every returned edge must have both endpoints on screen.
  const ids = nodes.map((node) => node.id);
  const idList = placeholders(ids.length);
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

function inferSourceType(sourceUri: string, sourceClass: string): ScopeDocumentSourceType {
  if (sourceUri.startsWith("github://")) return "github";
  if (
    sourceUri.startsWith("upload://") ||
    sourceUri.startsWith("file://") ||
    sourceClass === "bulk_upload"
  ) {
    return "upload";
  }
  return "api";
}

function sourceTypeFilter(sourceType: ScopeDocumentSourceType): string {
  const github = "source_uri LIKE 'github://%'";
  const uploadUris = "(source_uri LIKE 'upload://%' OR source_uri LIKE 'file://%')";
  switch (sourceType) {
    case "github":
      return github;
    case "upload":
      return `(NOT (${github}) AND (${uploadUris} OR source_class = 'bulk_upload'))`;
    default:
      return `(NOT (${github} OR ${uploadUris} OR source_class = 'bulk_upload'))`;
  }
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

/**
 * One entry per source document (not per chunk), inferred from active evidence.
 *
 * Documents are grouped by `source_uri`; evidence without a source URI falls
 * back to `evidence://<id>` so it is still addressable. Search and source-type
 * filters run in SQL over the grouped rows, so only the requested page crosses
 * into JS.
 */
export function listScopeDocuments(
  db: DatabaseHandle,
  scopeId: string,
  options: ScopeDocumentsOptions = {},
): ScopeDocumentsResult {
  const limit = clampInt(options.limit, DOCUMENTS_DEFAULT_LIMIT, 1, DOCUMENTS_MAX_LIMIT);
  const offset = clampInt(options.offset, 0, 0, 1_000_000_000);
  const query = typeof options.query === "string" ? options.query.trim() : "";
  const sourceType =
    options.sourceType === "github" || options.sourceType === "upload" || options.sourceType === "api"
      ? options.sourceType
      : undefined;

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
    filters.push(sourceTypeFilter(sourceType));
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";

  const grouped = `SELECT COALESCE(NULLIF(source_uri, ''), 'evidence://' || id) AS doc_key,
                          COUNT(*) AS chunk_count,
                          COALESCE(SUM(LENGTH(CAST(COALESCE(content, '') AS BLOB))), 0) AS total_bytes,
                          MAX(recorded_at) AS recorded_at,
                          MAX(source_class) AS source_class,
                          MAX(metadata_json) AS metadata_json,
                          MIN(source_uri) AS source_uri
                   FROM evidence
                   WHERE scope_id = ? AND status = 'active'
                   GROUP BY doc_key`;

  const totalRow = queryOne<{ total: number | null }>(
    db,
    `WITH docs AS (${grouped}) SELECT COUNT(*) AS total FROM docs ${where}`,
    [scopeId, ...filterParams],
  );
  const rows = queryAll<DocumentGroupRow>(
    db,
    `WITH docs AS (${grouped})
     SELECT doc_key, chunk_count, total_bytes, recorded_at, source_class, metadata_json, source_uri
     FROM docs
     ${where}
     ORDER BY recorded_at DESC, doc_key ASC
     LIMIT ? OFFSET ?`,
    [scopeId, ...filterParams, limit, offset],
  );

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
    return {
      sourceUri,
      filename,
      title,
      sourceType: inferSourceType(sourceUri, row.source_class ?? ""),
      format,
      chunkCount: row.chunk_count,
      totalBytes,
      recordedAt: row.recorded_at,
    };
  });

  return { scopeId, total: totalRow?.total ?? 0, offset, limit, documents };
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
  const minCooccurrence = clampInt(options.minCooccurrence, 2, 1, 1_000);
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
         ORDER BY s.doc_freq DESC, s.normalized_name ASC
         LIMIT ?`,
        [scopeId, candidateLimit],
      )
      .filter((row) => isPromotableAutoName(row.normalized_name));
    const keptCandidates =
      explicitEntities === undefined ? candidates : candidates.slice(0, keptEntityLimit);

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
       CREATE TEMP TABLE IF NOT EXISTS __cortex_promote_links (owner_id TEXT NOT NULL, normalized_name TEXT NOT NULL);
       CREATE INDEX IF NOT EXISTS __cortex_promote_links_owner
         ON __cortex_promote_links(owner_id, normalized_name);
       DELETE FROM __cortex_promote_links;
       DELETE FROM __cortex_promote_top;`,
    );
    for (const row of keptCandidates) {
      if (row.normalized_name.length < 2) continue;
      gateway.run("INSERT OR IGNORE INTO __cortex_promote_top (normalized_name) VALUES (?)", [
        row.normalized_name,
      ]);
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
    gateway.db.exec("DELETE FROM __cortex_promote_links; DELETE FROM __cortex_promote_top");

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

    return {
      entities: autoEntityCount() - entitiesBefore,
      relations: cooccursCount() - relationsBefore,
      entitiesScanned: keptCandidates.length,
    };
  });

  return { ...counts, elapsedMs: Math.max(0, Date.now() - startedAt) };
}
