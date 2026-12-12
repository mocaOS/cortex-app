/**
 * Wave 27 HippoRAG-2 embedded triple / entity semantic search and the Phase-2
 * dense entity-synonymy edge builder.
 *
 * Every vector in `triple_vectors` / `entity_vectors` is stamped with its
 * `(embedder_id, dim)` pair; this module never compares across a stamp. The
 * scan is two-stage: a binary sign-quantized Hamming pass produces a shortlist
 * (cheap, cache-friendly, bounded), then only the shortlist is rescored with
 * the exact stored Float32 vector.
 *
 * The synonym-edge builder is the dense counterpart to alias consolidation:
 * near-duplicate entity summaries (`cosine >= 0.82` by default) become
 * undirected `synonym_edges` so HippoRAG's phrase nodes can bridge surface
 * variants that the curated graph keeps as separate entities. It is a full
 * rebuild per `(scope, embedder)`: stale edges are deleted inside the same
 * transaction that writes the fresh ones.
 *
 * Safety invariants:
 *  - an empty query vector short-circuits to no hits,
 *  - `triple_vectors` provenance is filtered against `visibleEvidenceIds`; a
 *    hit whose support set survives with zero visible ids is dropped, so a
 *    retracted / cross-scope evidence row can never leak back through the
 *    derived index,
 *  - a missing derived table (unmigrated DB) degrades to an empty result.
 */

import {
  bytesToFloat32,
  bytesToUint32,
  cosineFloat32,
  hammingDistance,
  quantizeBinary,
} from "./embedder.ts";
import type { DatabaseHandle } from "./sqlite.ts";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface TripleSearchHit {
  relationId: string;
  fromEntityId: string;
  toEntityId: string;
  predicate: string;
  tripleText: string;
  sourceEvidenceIds: string[];
  score: number;
}

export interface SearchTripleVectorsOptions {
  scopeId: string;
  embedderId: string;
  queryVector: Float32Array;
  topK?: number;
  minCosine?: number;
  visibleEvidenceIds?: ReadonlySet<string>;
}

export interface EntityVectorHit {
  entityId: string;
  textSummary: string;
  score: number;
}

export interface SearchEntityVectorsOptions {
  scopeId: string;
  embedderId: string;
  queryVector: Float32Array;
  topK?: number;
  minCosine?: number;
}

export interface BuildSynonymEdgesOptions {
  scopeId: string;
  embedderId: string;
  dim: number;
  minCosine?: number;
  maxNeighborsPerEntity?: number;
  maxEntities?: number;
  now?: number;
}

export interface BuildSynonymEdgesResult {
  edgesCreated: number;
  entitiesScanned: number;
}

export interface SynonymEdgeRecord {
  entityA: string;
  entityB: string;
  cosine: number;
}

// ---------------------------------------------------------------------------
// Defaults & internals
// ---------------------------------------------------------------------------

const DEFAULT_TRIPLE_TOP_K = 15;
const DEFAULT_TRIPLE_MIN_COSINE = 0.35;
const DEFAULT_ENTITY_TOP_K = 12;
const DEFAULT_ENTITY_MIN_COSINE = 0.45;
const DEFAULT_SYNONYM_MIN_COSINE = 0.82;
const DEFAULT_SYNONYM_NEIGHBORS = 4;
/**
 * Wave 5 perf: per-arm SQL cap of `loadSynonymNeighbors`. 256 is far above any
 * real synonym set (the builder keeps at most four neighbours per entity) while
 * still bounding a pathological hub's fan-out.
 */
const DEFAULT_SYNONYM_ARM_LIMIT = 256;
const DEFAULT_MAX_ENTITIES = 2_000;
/** Hamming prefilter width (as a fraction of `dim`) for the synonym builder. */
const SYNONYM_HAMMING_FRACTION = 0.32;
const IN_CHUNK_SIZE = 200;
const SHORTLIST_FLOOR = 64;
const SHORTLIST_MULTIPLIER = 8;

interface TripleVectorDbRow {
  relation_id: string;
  /** Present on the stage-2 PK fetch; re-checked so no cross-scope id leaks. */
  scope_id?: string;
  from_entity_id: string;
  to_entity_id: string;
  predicate: string;
  triple_text: string;
  source_evidence_ids_json: string;
  /** Stage-1 projection only; absent on the stage-2 metadata fetch. */
  binary?: Uint8Array | null;
  float: Uint8Array | null;
}

interface EntityVectorDbRow {
  entity_id: string;
  /** Present on the stage-2 PK fetch; re-checked so no cross-scope id leaks. */
  scope_id?: string;
  text_summary: string;
  /** Stage-1 projection only; absent on the stage-2 metadata fetch. */
  binary?: Uint8Array | null;
  float: Uint8Array | null;
}

interface SynonymEntityRow {
  entity_id: string;
  binary: Uint8Array | null;
  float: Uint8Array | null;
}

interface SynonymEdgeDbRow {
  entity_a: string;
  entity_b: string;
  cosine: number;
}

function tableExists(db: DatabaseHandle, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ name: string }>(table);
  return Boolean(row);
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function normalizeTopK(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function normalizeMinCosine(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return value;
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Decode a stored blob to a `Uint32Array`; `undefined` when malformed/empty. */
function decodeBinary(bytes: Uint8Array | null): Uint32Array | undefined {
  if (!bytes || bytes.byteLength < 4) return undefined;
  return bytesToUint32(bytes);
}

/** Decode a stored blob to a `Float32Array`; `undefined` when malformed/empty. */
function decodeFloat(bytes: Uint8Array | null): Float32Array | undefined {
  if (!bytes || bytes.byteLength < 4) return undefined;
  return bytesToFloat32(bytes);
}

// ---------------------------------------------------------------------------
// Triple vector search
// ---------------------------------------------------------------------------

/**
 * Semantic search over embedded triples (`triple_vectors`).
 *
 * Strict `(scope_id, embedder_id, dim)` filtering; binary Hamming shortlist to
 * `max(64, topK * 8)` candidates; exact Float32 cosine rescore of that
 * shortlist. `sourceEvidenceIds` is trimmed to the caller's visible set and a
 * hit with no visible support is dropped.
 */
export function searchTripleVectors(
  db: DatabaseHandle,
  options: SearchTripleVectorsOptions,
): TripleSearchHit[] {
  const { scopeId, embedderId, queryVector } = options;
  if (typeof scopeId !== "string" || scopeId.length === 0) return [];
  if (typeof embedderId !== "string" || embedderId.length === 0) return [];
  if (!(queryVector instanceof Float32Array) || queryVector.length === 0) return [];

  const topK = normalizeTopK(options.topK, DEFAULT_TRIPLE_TOP_K);
  if (topK === 0) return [];
  const minCosine = normalizeMinCosine(options.minCosine, DEFAULT_TRIPLE_MIN_COSINE);

  if (!tableExists(db, "triple_vectors")) return [];

  const dim = queryVector.length;
  const queryBinary = quantizeBinary(queryVector);
  const shortlistK = Math.max(SHORTLIST_FLOOR, topK * SHORTLIST_MULTIPLIER);

  // Stage 1 (doc 21 §1.1): Hamming distance over the binary codes only. The
  // 8 KiB `float` blob of every in-scope row used to be projected just to be
  // dropped for all but the shortlist; the projection is now
  // `(relation_id, binary)` over the covering index, and the float blob is
  // fetched by PK for the shortlisted ids only.
  let rows: Array<{ relation_id: string; binary: Uint8Array | null }>;
  try {
    rows = db
      .prepare(
        `SELECT relation_id, binary
         FROM triple_vectors
         WHERE scope_id = ? AND embedder_id = ? AND dim = ?`,
      )
      .all<{ relation_id: string; binary: Uint8Array | null }>(scopeId, embedderId, dim);
  } catch {
    return [];
  }
  if (rows.length === 0) return [];

  const shortlist: Array<{ relationId: string; distance: number }> = [];
  for (const row of rows) {
    if (typeof row.relation_id !== "string" || row.relation_id.length === 0) continue;
    const binary = decodeBinary(row.binary);
    if (!binary) continue;
    shortlist.push({ relationId: row.relation_id, distance: hammingDistance(queryBinary, binary) });
  }
  if (shortlist.length === 0) return [];
  shortlist.sort((a, b) =>
    a.distance === b.distance
      ? compareIds(a.relationId, b.relationId)
      : a.distance - b.distance,
  );
  if (shortlist.length > shortlistK) shortlist.length = shortlistK;

  // Stage 2: one indexed PK read per chunk returns metadata + exact vector.
  //
  // The predicate is the PRIMARY KEY alone (`relation_id IN (...)`): adding
  // `scope_id` lets SQLite prefer the scope index and re-scan the
  // `(scope, embedder, dim)` partition once per chunk instead of seeking the
  // PK. Scope is re-checked in JS, so a cross-scope id can never leak.
  const byRelationId = new Map<string, TripleVectorDbRow>();
  for (let offset = 0; offset < shortlist.length; offset += IN_CHUNK_SIZE) {
    const batch = shortlist
      .slice(offset, offset + IN_CHUNK_SIZE)
      .map((candidate) => candidate.relationId);
    if (batch.length === 0) continue;
    const placeholders = batch.map(() => "?").join(", ");
    const fetched = db
      .prepare(
        `SELECT relation_id, scope_id, from_entity_id, to_entity_id, predicate, triple_text,
                source_evidence_ids_json, float
         FROM triple_vectors
         WHERE relation_id IN (${placeholders})`,
      )
      .all<TripleVectorDbRow>(...batch);
    for (const row of fetched) {
      if (typeof row.relation_id !== "string") continue;
      if (row.scope_id !== scopeId) continue;
      byRelationId.set(row.relation_id, row);
    }
  }

  const visible = options.visibleEvidenceIds;
  const hits: TripleSearchHit[] = [];
  // Stage 2: exact cosine rescore of the shortlist only.
  for (const candidate of shortlist) {
    const row = byRelationId.get(candidate.relationId);
    if (!row) continue;
    const vector = decodeFloat(row.float);
    if (!vector) continue;
    const score = cosineFloat32(queryVector, vector);
    if (!Number.isFinite(score) || score < minCosine) continue;

    let sourceEvidenceIds = parseStringArray(row.source_evidence_ids_json);
    if (visible) {
      sourceEvidenceIds = sourceEvidenceIds.filter((id) => visible.has(id));
      // Every supporting chunk is retracted / invisible: the claim itself is
      // no longer showable, so the derived hit must not leak.
      if (sourceEvidenceIds.length === 0) continue;
    }

    hits.push({
      relationId: row.relation_id,
      fromEntityId: row.from_entity_id,
      toEntityId: row.to_entity_id,
      predicate: row.predicate,
      tripleText: row.triple_text,
      sourceEvidenceIds,
      score,
    });
  }

  hits.sort((a, b) =>
    b.score === a.score ? compareIds(a.relationId, b.relationId) : b.score - a.score,
  );
  return hits.slice(0, topK);
}

// ---------------------------------------------------------------------------
// Entity vector search
// ---------------------------------------------------------------------------

/**
 * Semantic search over embedded entity summaries (`entity_vectors`).
 *
 * Same strict stamp + two-stage Hamming→cosine strategy as the triple index,
 * with a higher default cosine floor (`0.45`) because entity summaries are
 * short and aspirational matches are cheap.
 */
export function searchEntityVectors(
  db: DatabaseHandle,
  options: SearchEntityVectorsOptions,
): EntityVectorHit[] {
  const { scopeId, embedderId, queryVector } = options;
  if (typeof scopeId !== "string" || scopeId.length === 0) return [];
  if (typeof embedderId !== "string" || embedderId.length === 0) return [];
  if (!(queryVector instanceof Float32Array) || queryVector.length === 0) return [];

  const topK = normalizeTopK(options.topK, DEFAULT_ENTITY_TOP_K);
  if (topK === 0) return [];
  const minCosine = normalizeMinCosine(options.minCosine, DEFAULT_ENTITY_MIN_COSINE);

  if (!tableExists(db, "entity_vectors")) return [];

  const dim = queryVector.length;
  const queryBinary = quantizeBinary(queryVector);
  const shortlistK = Math.max(SHORTLIST_FLOOR, topK * SHORTLIST_MULTIPLIER);

  // Stage 1 (doc 21 §1.1): `(entity_id, binary)` only, so the per-row
  // `float` blob never leaves its overflow pages unless the entity survives
  // the Hamming shortlist.
  let rows: Array<{ entity_id: string; binary: Uint8Array | null }>;
  try {
    rows = db
      .prepare(
        `SELECT entity_id, binary
         FROM entity_vectors
         WHERE scope_id = ? AND embedder_id = ? AND dim = ?`,
      )
      .all<{ entity_id: string; binary: Uint8Array | null }>(scopeId, embedderId, dim);
  } catch {
    return [];
  }
  if (rows.length === 0) return [];

  const shortlist: Array<{ entityId: string; distance: number }> = [];
  for (const row of rows) {
    if (typeof row.entity_id !== "string" || row.entity_id.length === 0) continue;
    const binary = decodeBinary(row.binary);
    if (!binary) continue;
    shortlist.push({ entityId: row.entity_id, distance: hammingDistance(queryBinary, binary) });
  }
  if (shortlist.length === 0) return [];
  shortlist.sort((a, b) =>
    a.distance === b.distance
      ? compareIds(a.entityId, b.entityId)
      : a.distance - b.distance,
  );
  if (shortlist.length > shortlistK) shortlist.length = shortlistK;

  // Stage 2: exact vector + summary for the shortlisted entities only. Again a
  // pure PRIMARY KEY seek (`entity_id IN (...)`), with the scope re-checked in
  // JS so a cross-scope id can never leak.
  const byEntityId = new Map<string, EntityVectorDbRow>();
  for (let offset = 0; offset < shortlist.length; offset += IN_CHUNK_SIZE) {
    const batch = shortlist.slice(offset, offset + IN_CHUNK_SIZE).map((c) => c.entityId);
    if (batch.length === 0) continue;
    const placeholders = batch.map(() => "?").join(", ");
    const fetched = db
      .prepare(
        `SELECT entity_id, scope_id, text_summary, float
         FROM entity_vectors
         WHERE entity_id IN (${placeholders})`,
      )
      .all<EntityVectorDbRow>(...batch);
    for (const row of fetched) {
      if (typeof row.entity_id !== "string") continue;
      if (row.scope_id !== scopeId) continue;
      byEntityId.set(row.entity_id, row);
    }
  }

  const hits: EntityVectorHit[] = [];
  for (const candidate of shortlist) {
    const row = byEntityId.get(candidate.entityId);
    if (!row) continue;
    const vector = decodeFloat(row.float);
    if (!vector) continue;
    const score = cosineFloat32(queryVector, vector);
    if (!Number.isFinite(score) || score < minCosine) continue;
    hits.push({
      entityId: row.entity_id,
      textSummary: row.text_summary,
      score,
    });
  }

  hits.sort((a, b) =>
    b.score === a.score ? compareIds(a.entityId, b.entityId) : b.score - a.score,
  );
  return hits.slice(0, topK);
}

// ---------------------------------------------------------------------------
// Phase-2 dense entity synonymy edges
// ---------------------------------------------------------------------------

/**
 * Rebuilds the undirected `synonym_edges` for one `(scope, embedder, dim)`.
 *
 * All entity vectors in the stamp are decoded once, then compared pairwise with
 * a Hamming prefilter (`> ceil(dim * 0.32)` skips the exact cosine; at a 0.82
 * cosine floor the expected distance is ~0.19 * dim, so the cut keeps >99.9%
 * recall while skipping most unrelated pairs). Each entity keeps its best
 * `maxNeighborsPerEntity` neighbours; undirected pairs are canonicalized to
 * `(min, max)` and deduplicated by max cosine. The delete + inserts run in one
 * transaction, so a failed rebuild never leaves a half-empty index.
 */
export function buildEntitySynonymEdges(
  db: DatabaseHandle,
  options: BuildSynonymEdgesOptions,
): BuildSynonymEdgesResult {
  const { scopeId, embedderId } = options;
  const dim = Math.floor(options.dim);
  if (typeof scopeId !== "string" || scopeId.length === 0) {
    return { edgesCreated: 0, entitiesScanned: 0 };
  }
  if (typeof embedderId !== "string" || embedderId.length === 0) {
    return { edgesCreated: 0, entitiesScanned: 0 };
  }
  if (!Number.isFinite(dim) || dim <= 0) return { edgesCreated: 0, entitiesScanned: 0 };

  const maxEntities = Math.floor(options.maxEntities ?? DEFAULT_MAX_ENTITIES);
  if (!Number.isFinite(maxEntities) || maxEntities <= 0) {
    return { edgesCreated: 0, entitiesScanned: 0 };
  }
  const minCosine = normalizeMinCosine(options.minCosine, DEFAULT_SYNONYM_MIN_COSINE);
  const maxNeighbors = Math.max(
    0,
    Math.floor(options.maxNeighborsPerEntity ?? DEFAULT_SYNONYM_NEIGHBORS),
  );
  const now = options.now ?? Date.now();

  if (!tableExists(db, "entity_vectors") || !tableExists(db, "synonym_edges")) {
    return { edgesCreated: 0, entitiesScanned: 0 };
  }

  const rows = db
    .prepare(
      `SELECT entity_id, binary, float
       FROM entity_vectors
       WHERE scope_id = ? AND embedder_id = ? AND dim = ?
       ORDER BY entity_id ASC
       LIMIT ?`,
    )
    .all<SynonymEntityRow>(scopeId, embedderId, dim, maxEntities);
  if (rows.length === 0) {
    db.transaction(() => {
      db.prepare("DELETE FROM synonym_edges WHERE scope_id = ? AND embedder_id = ?").run(
        scopeId,
        embedderId,
      );
    });
    return { edgesCreated: 0, entitiesScanned: 0 };
  }

  // Decode once: pairwise scan works on typed arrays, never on blobs.
  const entities: Array<{
    entityId: string;
    binary: Uint32Array;
    vector: Float32Array;
  }> = [];
  for (const row of rows) {
    const binary = decodeBinary(row.binary);
    const vector = decodeFloat(row.float);
    if (!binary || !vector) continue;
    entities.push({ entityId: row.entity_id, binary, vector });
  }
  if (entities.length === 0 || maxNeighbors === 0) {
    db.transaction(() => {
      db.prepare("DELETE FROM synonym_edges WHERE scope_id = ? AND embedder_id = ?").run(
        scopeId,
        embedderId,
      );
    });
    return { edgesCreated: 0, entitiesScanned: entities.length };
  }

  const hammingCutoff = Math.ceil(dim * SYNONYM_HAMMING_FRACTION);
  const neighborLists: Array<Array<{ index: number; cosine: number }>> = entities.map(() => []);

  for (let i = 0; i < entities.length; i += 1) {
    const left = entities[i]!;
    for (let j = i + 1; j < entities.length; j += 1) {
      const right = entities[j]!;
      const distance = hammingDistance(left.binary, right.binary);
      if (distance > hammingCutoff) continue;
      const cosine = cosineFloat32(left.vector, right.vector);
      if (!Number.isFinite(cosine) || cosine < minCosine) continue;
      neighborLists[i]!.push({ index: j, cosine });
      neighborLists[j]!.push({ index: i, cosine });
    }
  }

  const edges = new Map<string, SynonymEdgeRecord>();
  for (let i = 0; i < entities.length; i += 1) {
    const neighbors = neighborLists[i]!;
    if (neighbors.length === 0) continue;
    neighbors.sort((a, b) =>
      a.cosine === b.cosine
        ? compareIds(entities[a.index]!.entityId, entities[b.index]!.entityId)
        : b.cosine - a.cosine,
    );
    const limit = Math.min(maxNeighbors, neighbors.length);
    for (let n = 0; n < limit; n += 1) {
      const neighbor = neighbors[n]!;
      const selfId = entities[i]!.entityId;
      const otherId = entities[neighbor.index]!.entityId;
      if (selfId === otherId) continue;
      const entityA = selfId < otherId ? selfId : otherId;
      const entityB = selfId < otherId ? otherId : selfId;
      const key = `${entityA}\u0000${entityB}`;
      const existing = edges.get(key);
      if (existing && existing.cosine >= neighbor.cosine) continue;
      edges.set(key, { entityA, entityB, cosine: neighbor.cosine });
    }
  }

  const sorted = [...edges.values()].sort((a, b) =>
    a.entityA === b.entityA
      ? compareIds(a.entityB, b.entityB)
      : compareIds(a.entityA, b.entityA),
  );

  db.transaction(() => {
    db.prepare("DELETE FROM synonym_edges WHERE scope_id = ? AND embedder_id = ?").run(
      scopeId,
      embedderId,
    );
    const insert = db.prepare(
      `INSERT OR REPLACE INTO synonym_edges
       (scope_id, entity_a, entity_b, cosine, embedder_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const edge of sorted) {
      insert.run(scopeId, edge.entityA, edge.entityB, edge.cosine, embedderId, now);
    }
  });

  return { edgesCreated: sorted.length, entitiesScanned: entities.length };
}

/**
 * Reads the synonym neighbourhood of `entityIds` from `synonym_edges`.
 *
 * Indexed on both endpoints; an edge that matches several requested ids is
 * returned once. A missing table (unmigrated DB) yields an empty list.
 *
 * Wave 5 perf: the legacy `(entity_a IN (…) OR entity_b IN (…))` disjunction
 * was a full scan of the scope's `synonym_edges` — a hub entity's 50k+ edges
 * were materialized before the caller's own cap applied. The read is now two
 * index seeks (`idx_synonym_edges_a` / `idx_synonym_edges_b`), each ordered and
 * capped at `limitPerArm` (256 by default: generous enough that no real
 * synonym set truncates, small enough that pathological hub fan-out stays
 * bounded). The merged result keeps the exact deterministic
 * `(entity_a, entity_b)` order of the old read.
 */
export function loadSynonymNeighbors(
  db: DatabaseHandle,
  scopeId: string,
  entityIds: readonly string[],
  minCosine = DEFAULT_SYNONYM_MIN_COSINE,
  limitPerArm = DEFAULT_SYNONYM_ARM_LIMIT,
): SynonymEdgeRecord[] {
  if (typeof scopeId !== "string" || scopeId.length === 0) return [];
  const ids = [...new Set(entityIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) return [];
  const cosineFloor = Number.isFinite(minCosine) ? minCosine : DEFAULT_SYNONYM_MIN_COSINE;
  const perArm =
    Number.isFinite(limitPerArm) && limitPerArm > 0
      ? Math.floor(limitPerArm)
      : DEFAULT_SYNONYM_ARM_LIMIT;

  if (!tableExists(db, "synonym_edges")) return [];

  const armSelect = (column: "entity_a" | "entity_b"): string =>
    `SELECT entity_a, entity_b, cosine FROM synonym_edges
      WHERE scope_id = ? AND ${column} IN (__IDS__) AND cosine >= ?
      ORDER BY cosine DESC, entity_a ASC, entity_b ASC
      LIMIT ?`;

  const found = new Map<string, SynonymEdgeRecord>();
  for (let offset = 0; offset < ids.length; offset += IN_CHUNK_SIZE) {
    const batch = ids.slice(offset, offset + IN_CHUNK_SIZE);
    if (batch.length === 0) continue;
    const placeholders = batch.map(() => "?").join(", ");
    const rows = [
      ...db
        .prepare(armSelect("entity_a").replace("__IDS__", placeholders))
        .all<SynonymEdgeDbRow>(scopeId, ...batch, cosineFloor, perArm),
      ...db
        .prepare(armSelect("entity_b").replace("__IDS__", placeholders))
        .all<SynonymEdgeDbRow>(scopeId, ...batch, cosineFloor, perArm),
    ];
    for (const row of rows) {
      if (typeof row.entity_a !== "string" || typeof row.entity_b !== "string") continue;
      const key = `${row.entity_a}\u0000${row.entity_b}`;
      if (found.has(key)) continue;
      found.set(key, {
        entityA: row.entity_a,
        entityB: row.entity_b,
        cosine: Number(row.cosine),
      });
    }
  }

  return [...found.values()].sort((a, b) =>
    a.entityA === b.entityA ? compareIds(a.entityB, b.entityB) : compareIds(a.entityA, b.entityA),
  );
}
