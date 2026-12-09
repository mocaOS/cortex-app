/**
 * Enriched graph store: LLM descriptions, aliases, claim-set provenance and
 * human-readable community summaries.
 *
 * The curated `entities` / `relations` tables stay the source of truth. This
 * module adds *additive* columns and two derived tables so that:
 *
 * - extraction is incremental: `enrichment_state` remembers which chunk
 *   (evidence row + content hash + model) was already processed;
 * - provenance is conserved per claim set: every LLM entity/relation tracks the
 *   active evidence ids that support it, so forgetting one document only
 *   scrubs that id instead of destroying a shared claim;
 * - aliases resolve at query time: `entity_aliases` maps normalized surface
 *   forms ("moca") onto one canonical entity ("Museum of Crypto Art");
 * - communities can carry a title/summary a human actually reads.
 *
 * Wave 27 adds the *derived* vector indices (evidence context, entity, triple,
 * community) and the semantic synonym edges. Every one of them is rebuildable
 * from the curated graph plus the model, and every one of them participates in
 * provenance scrubbing: forgetting an evidence row removes the derived rows
 * that only it supported, and never the ones a surviving claim shares.
 *
 * Everything here is additive and idempotent: `ensureEnrichmentSchema()` runs on
 * existing databases and only adds columns/tables that are missing.
 */

import { normalizeValueText, sha256Hex } from "./crypto.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";

const ENTITY_DESCRIPTION_LIMIT = 600;
const RELATION_DESCRIPTION_LIMIT = 600;
const MAX_ALIASES = 16;
const MAX_SOURCE_EVIDENCE_IDS = 200;
const DEFAULT_SUMMARY_LIMIT = 200;
const CONSOLIDATION_ROUNDS = 16;

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

function tableExists(db: DatabaseHandle, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ name: string }>(table);
  return Boolean(row);
}

function ensureColumn(db: DatabaseHandle, table: string, column: string, type: string): void {
  if (!tableExists(db, table)) return;
  const rows = db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  if (rows.some((row) => row.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

/**
 * Adds the enrichment columns/tables to an existing Cortex database and is
 * safe to call on every start. Base `entities` / `relations` tables are assumed
 * to exist (they come from the WriteGateway schema); when a caller passes a
 * bare database the enrichment tables are still created.
 */
export function ensureEnrichmentSchema(db: DatabaseHandle): void {
  ensureColumn(db, "entities", "description", "TEXT");
  ensureColumn(db, "entities", "aliases_json", "TEXT");
  ensureColumn(db, "entities", "source_evidence_ids_json", "TEXT");
  ensureColumn(db, "relations", "description", "TEXT");
  ensureColumn(db, "relations", "source_evidence_ids_json", "TEXT");

  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_aliases (
      scope_id TEXT NOT NULL,
      normalized_alias TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      alias_display TEXT NOT NULL,
      PRIMARY KEY (scope_id, normalized_alias)
    );
    CREATE INDEX IF NOT EXISTS idx_entity_aliases_entity ON entity_aliases(entity_id);

    CREATE TABLE IF NOT EXISTS enrichment_state (
      evidence_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      model_id TEXT NOT NULL,
      entities_extracted INTEGER NOT NULL DEFAULT 0,
      relations_extracted INTEGER NOT NULL DEFAULT 0,
      beliefs_extracted INTEGER NOT NULL DEFAULT 0,
      enriched_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_enrichment_state_scope ON enrichment_state(scope_id, enriched_at);

    CREATE TABLE IF NOT EXISTS community_summaries (
      scope_id TEXT NOT NULL,
      community_id TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      entity_names_json TEXT NOT NULL,
      evidence_ids_json TEXT NOT NULL,
      size INTEGER NOT NULL,
      cohesion REAL NOT NULL,
      belief_id TEXT,
      model_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope_id, community_id)
    );

    -- Wave 27: derived vector indices. All of these are rebuildable; the
    -- provenance column on triple_vectors is what lets a forget operation
    -- trim a surviving claim instead of destroying it.

    CREATE TABLE IF NOT EXISTS evidence_context (
      evidence_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      context_text TEXT NOT NULL,
      model_id TEXT NOT NULL,
      embedder_id TEXT,
      dim INTEGER,
      binary BLOB,
      float BLOB,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_evidence_context_scope ON evidence_context(scope_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS evidence_context_fts USING fts5(
      evidence_id UNINDEXED,
      scope_id UNINDEXED,
      content,
      tokenize = 'porter unicode61 remove_diacritics 2'
    );

    CREATE TABLE IF NOT EXISTS entity_vectors (
      entity_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      embedder_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      text_summary TEXT NOT NULL,
      binary BLOB NOT NULL,
      float BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entity_vectors_scope ON entity_vectors(scope_id, embedder_id, dim);

    CREATE TABLE IF NOT EXISTS triple_vectors (
      relation_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      from_entity_id TEXT NOT NULL,
      to_entity_id TEXT NOT NULL,
      predicate TEXT NOT NULL,
      triple_text TEXT NOT NULL,
      source_evidence_ids_json TEXT NOT NULL,
      embedder_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      binary BLOB NOT NULL,
      float BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_triple_vectors_scope ON triple_vectors(scope_id, embedder_id, dim);

    CREATE TABLE IF NOT EXISTS synonym_edges (
      scope_id TEXT NOT NULL,
      entity_a TEXT NOT NULL,
      entity_b TEXT NOT NULL,
      cosine REAL NOT NULL,
      embedder_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope_id, entity_a, entity_b)
    );
    CREATE INDEX IF NOT EXISTS idx_synonym_edges_a ON synonym_edges(scope_id, entity_a);
    CREATE INDEX IF NOT EXISTS idx_synonym_edges_b ON synonym_edges(scope_id, entity_b);

    CREATE TABLE IF NOT EXISTS community_summary_vectors (
      scope_id TEXT NOT NULL,
      community_id TEXT NOT NULL,
      embedder_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      binary BLOB NOT NULL,
      float BLOB NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope_id, community_id, embedder_id)
    );
    CREATE INDEX IF NOT EXISTS idx_community_vectors_scope ON community_summary_vectors(scope_id, embedder_id, dim);

    CREATE VIRTUAL TABLE IF NOT EXISTS community_summaries_fts USING fts5(
      community_id UNINDEXED,
      scope_id UNINDEXED,
      content,
      tokenize = 'porter unicode61 remove_diacritics 2'
    );
  `);
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface UnenrichedEvidence {
  id: string;
  contentHash: string;
  sourceUri: string | null;
}

export interface ListUnenrichedOptions {
  /** Only treat chunks enriched by this model as done; other models re-queue. */
  modelId?: string;
  limit?: number;
  /** Skip evidence whose plaintext is shorter than this many characters. */
  minChars?: number;
}

export interface MarkEvidenceEnrichedInput {
  evidenceId: string;
  scopeId: string;
  contentHash: string;
  modelId: string;
  entitiesExtracted: number;
  relationsExtracted: number;
  beliefsExtracted: number;
  now?: number;
}

export interface EnrichmentProgress {
  activeEvidence: number;
  enrichedEvidence: number;
  enrichedEntities: number;
  typedRelations: number;
  communitySummaries: number;
  lastEnrichedAt?: number;
}

export interface UpsertEnrichedEntityInput {
  scopeId: string;
  name: string;
  kind: string;
  description?: string;
  aliases?: string[];
  evidenceIds: string[];
  modelId: string;
  now?: number;
}

export interface EnrichedEntity {
  id: string;
  scopeId: string;
  name: string;
  normalizedName: string;
  kind: string | null;
  description?: string;
  aliases: string[];
  sourceEvidenceIds: string[];
  createdBy: string;
  createdAt: number;
  created: boolean;
  upgraded: boolean;
}

export interface UpsertEnrichedRelationInput {
  scopeId: string;
  fromEntityId: string;
  toEntityId: string;
  predicate: string;
  description?: string;
  weight?: number;
  evidenceIds: string[];
  beliefId?: string;
  now?: number;
}

export interface EnrichedRelation {
  id: string;
  scopeId: string;
  fromEntityId: string;
  toEntityId: string;
  predicate: string;
  description?: string;
  weight: number;
  beliefId?: string;
  sourceEvidenceIds: string[];
  createdAt: number;
  created: boolean;
}

export interface ConsolidateAliasesResult {
  mergedEntities: number;
  rewiredRelations: number;
}

export interface ScrubProvenanceResult {
  entitiesRemoved: number;
  relationsRemoved: number;
  entitiesUpdated: number;
  relationsUpdated: number;
  /** Wave 27 derived rows removed alongside the claim that supported them. */
  contextsRemoved?: number;
  tripleVectorsRemoved?: number;
  entityVectorsRemoved?: number;
  synonymEdgesRemoved?: number;
  communitiesRemoved?: number;
}

export interface UpsertCommunitySummaryInput {
  scopeId: string;
  communityId: string;
  title: string;
  summary: string;
  entityNames: string[];
  evidenceIds: string[];
  size: number;
  cohesion: number;
  beliefId?: string;
  modelId: string;
  now?: number;
}

export interface CommunitySummaryRecord {
  scopeId: string;
  communityId: string;
  title: string;
  summary: string;
  entityNames: string[];
  evidenceIds: string[];
  size: number;
  cohesion: number;
  beliefId?: string;
  modelId: string;
  updatedAt: number;
}

export interface ListCommunitySummariesOptions {
  limit?: number;
}

export interface UpsertEvidenceContextInput {
  evidenceId: string;
  scopeId: string;
  /** Model-written summary/context that is embedded and searched. */
  contextText: string;
  modelId: string;
  embedderId?: string;
  dim?: number;
  binary?: Uint8Array;
  float?: Uint8Array;
  now?: number;
}

export interface EvidenceContextRecord {
  evidenceId: string;
  scopeId: string;
  contextText: string;
  modelId: string;
  embedderId?: string;
  dim?: number;
  binary?: Uint8Array;
  float?: Uint8Array;
  updatedAt: number;
}

export interface UpsertEntityVectorInput {
  entityId: string;
  scopeId: string;
  embedderId: string;
  dim: number;
  /** Text that was embedded; kept so the index can be audited and rebuilt. */
  textSummary: string;
  binary: Uint8Array;
  float: Uint8Array;
  now?: number;
}

export interface UpsertTripleVectorInput {
  relationId: string;
  scopeId: string;
  fromEntityId: string;
  toEntityId: string;
  predicate: string;
  tripleText: string;
  /** Provenance of the relation at embed time; scrubbed on forget. */
  sourceEvidenceIds: string[];
  embedderId: string;
  dim: number;
  binary: Uint8Array;
  float: Uint8Array;
  now?: number;
}

export interface UpsertSynonymEdgeInput {
  scopeId: string;
  entityA: string;
  entityB: string;
  /** Cosine similarity between the two entity vectors. */
  cosine: number;
  embedderId: string;
  now?: number;
}

export interface UpsertCommunitySummaryVectorInput {
  scopeId: string;
  communityId: string;
  embedderId: string;
  dim: number;
  binary: Uint8Array;
  float: Uint8Array;
  now?: number;
}

// ---------------------------------------------------------------------------
// Internal row shapes
// ---------------------------------------------------------------------------

interface EntityDbRow {
  id: string;
  scope_id: string;
  name: string;
  normalized_name: string;
  kind: string | null;
  created_at: number;
  created_by: string;
  description: string | null;
  aliases_json: string | null;
  source_evidence_ids_json: string | null;
}

interface RelationDbRow {
  id: string;
  scope_id: string;
  from_entity_id: string;
  to_entity_id: string;
  predicate: string;
  belief_id: string | null;
  weight: number | null;
  created_at: number;
  description: string | null;
  source_evidence_ids_json: string | null;
}

interface EntityLinkDbRow {
  id: string;
  entity_id: string;
}

interface CommunitySummaryDbRow {
  scope_id: string;
  community_id: string;
  title: string;
  summary: string;
  entity_names_json: string;
  evidence_ids_json: string;
  size: number;
  cohesion: number;
  belief_id: string | null;
  model_id: string;
  updated_at: number;
}

interface EvidenceContextDbRow {
  evidence_id: string;
  scope_id: string;
  context_text: string;
  model_id: string;
  embedder_id: string | null;
  dim: number | null;
  binary: Uint8Array | null;
  float: Uint8Array | null;
  updated_at: number;
}

interface TripleVectorProvenanceDbRow {
  relation_id: string;
  source_evidence_ids_json: string;
}

interface EntityCascadeCounts {
  entityVectors: number;
  synonymEdges: number;
  tripleVectors: number;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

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

/** Dedupe by case/punctuation-folded form, keeping the first display value. */
function uniqueAliases(values: Iterable<string>, limit = MAX_ALIASES): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const display = value.trim();
    if (display.length === 0) continue;
    const key = normalizeValueText(display) || display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(display);
    if (out.length >= limit) break;
  }
  return out;
}

function uniqueExact(values: Iterable<string>, limit = MAX_SOURCE_EVIDENCE_IDS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

/** Keep the longer non-empty text so a short alias note never erases a good description. */
function richerText(
  current: string | null | undefined,
  next: string | null | undefined,
  limit: number,
): string | null {
  const existing = typeof current === "string" ? current.trim() : "";
  const candidate = typeof next === "string" ? next.trim() : "";
  const chosen = candidate.length > existing.length ? candidate : existing;
  return chosen.length > 0 ? chosen.slice(0, limit) : null;
}

function normalizePredicate(predicate: string): string {
  return predicate
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function requireText(value: string, method: string, field: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) throw new Error(`${method}: ${field} is required`);
  return trimmed;
}

function requireDim(value: number, method: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${method}: dim must be a positive integer`);
  }
  return Math.floor(value);
}

function requireBlob(value: Uint8Array, method: string, field: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length === 0) {
    throw new Error(`${method}: ${field} must be a non-empty Uint8Array`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class EnrichmentStore {
  readonly db: DatabaseHandle;
  private readonly nowFn: () => number;

  constructor(db: DatabaseHandle, options: { now?: () => number } = {}) {
    ensureEnrichmentSchema(db);
    this.db = db;
    this.nowFn = options.now ?? (() => Date.now());
  }

  // ---- low-level helpers ----

  private all<T>(sql: string, params: unknown[] = []): T[] {
    return this.db.prepare(sql).all<T>(...bindParams(params));
  }

  private get<T>(sql: string, params: unknown[] = []): T | undefined {
    return this.db.prepare(sql).get<T>(...bindParams(params));
  }

  private run(sql: string, params: unknown[] = []): void {
    this.db.prepare(sql).run(...bindParams(params));
  }

  private runChanges(sql: string, params: unknown[] = []): number {
    return this.db.prepare(sql).run(...bindParams(params)).changes;
  }

  private now(explicit?: number): number {
    return explicit ?? this.nowFn();
  }

  // ---- incremental chunk tracking ----

  /**
   * Active, non-expired evidence in `scopeId` that still needs enrichment.
   *
   * A chunk is skipped only when `enrichment_state` holds the *same* content
   * hash; when the text (and therefore the hash) changes it re-queues. Chunks
   * are ordered by source document and sequence so one document's chunks stay
   * adjacent for batching.
   */
  listUnenrichedEvidenceIds(
    scopeId: string,
    options: ListUnenrichedOptions = {},
  ): UnenrichedEvidence[] {
    const conditions = ["e.scope_id = ?", "e.status = 'active'", "e.expired_at IS NULL"];
    const params: unknown[] = [scopeId];
    if (typeof options.minChars === "number" && options.minChars > 0) {
      conditions.push("e.content IS NOT NULL", "length(e.content) >= ?");
      params.push(options.minChars);
    }
    const modelId = options.modelId?.trim();
    conditions.push(
      "(s.evidence_id IS NULL OR s.content_hash <> e.content_hash OR (? IS NOT NULL AND s.model_id <> ?))",
    );
    params.push(modelId ?? null, modelId ?? null);

    let sql = `SELECT e.id AS id, e.content_hash AS content_hash, e.source_uri AS source_uri
       FROM evidence e
       LEFT JOIN enrichment_state s ON s.evidence_id = e.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY COALESCE(e.source_uri, '') ASC, e.seq ASC, e.id ASC`;
    if (typeof options.limit === "number" && options.limit > 0) {
      sql += " LIMIT ?";
      params.push(Math.floor(options.limit));
    }
    return this.all<{ id: string; content_hash: string; source_uri: string | null }>(
      sql,
      params,
    ).map((row) => ({
      id: row.id,
      contentHash: row.content_hash,
      sourceUri: row.source_uri,
    }));
  }

  markEvidenceEnriched(entry: MarkEvidenceEnrichedInput): void {
    this.run(
      `INSERT INTO enrichment_state
       (evidence_id, scope_id, content_hash, model_id, entities_extracted, relations_extracted, beliefs_extracted, enriched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(evidence_id) DO UPDATE SET
         scope_id = excluded.scope_id,
         content_hash = excluded.content_hash,
         model_id = excluded.model_id,
         entities_extracted = excluded.entities_extracted,
         relations_extracted = excluded.relations_extracted,
         beliefs_extracted = excluded.beliefs_extracted,
         enriched_at = excluded.enriched_at`,
      [
        entry.evidenceId,
        entry.scopeId,
        entry.contentHash,
        entry.modelId,
        Math.max(0, Math.floor(entry.entitiesExtracted)),
        Math.max(0, Math.floor(entry.relationsExtracted)),
        Math.max(0, Math.floor(entry.beliefsExtracted)),
        this.now(entry.now),
      ],
    );
  }

  enrichmentProgress(scopeId: string): EnrichmentProgress {
    const active = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND status = 'active' AND expired_at IS NULL",
      [scopeId],
    );
    const enriched = this.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM evidence e
       JOIN enrichment_state s ON s.evidence_id = e.id
       WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
         AND s.content_hash = e.content_hash`,
      [scopeId],
    );
    const entities = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND created_by LIKE 'llm:%'",
      [scopeId],
    );
    const relations = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND id LIKE 'rel_llm_%'",
      [scopeId],
    );
    const summaries = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?",
      [scopeId],
    );
    const last = this.get<{ at: number | null }>(
      "SELECT MAX(enriched_at) AS at FROM enrichment_state WHERE scope_id = ?",
      [scopeId],
    );
    return {
      activeEvidence: Number(active?.n ?? 0),
      enrichedEvidence: Number(enriched?.n ?? 0),
      enrichedEntities: Number(entities?.n ?? 0),
      typedRelations: Number(relations?.n ?? 0),
      communitySummaries: Number(summaries?.n ?? 0),
      ...(typeof last?.at === "number" ? { lastEnrichedAt: Number(last.at) } : {}),
    };
  }

  // ---- enriched entities ----

  /**
   * Inserts or merges one LLM-extracted entity.
   *
   * Resolution order: exact normalized name (upgrading an `auto` row in place
   * so existing links inherit the type), then an alias row, then a fresh
   * deterministic `ent_llm_*` id.
   */
  upsertEnrichedEntity(input: UpsertEnrichedEntityInput): EnrichedEntity {
    const scopeId = input.scopeId;
    const modelId = input.modelId.trim();
    if (modelId.length === 0) throw new Error("upsertEnrichedEntity: modelId is required");
    const normalizedName = normalizeValueText(input.name);
    if (normalizedName.length === 0) throw new Error("upsertEnrichedEntity: name is required");
    const kind = input.kind.trim();
    if (kind.length === 0) throw new Error("upsertEnrichedEntity: kind is required");
    const now = this.now(input.now);
    const providedEvidenceIds = uniqueExact(input.evidenceIds);

    return this.db.transaction(() => {
      const rows = this.entityRows(scopeId, normalizedName);
      let target: EntityDbRow | undefined = rows[0];
      let upgraded = false;
      let created = false;

      // A typed sibling already exists: fold the loose auto/null row into it so
      // the upgrade inherits the curated row's id and links.
      if (target) {
        const typedSibling = rows.find(
          (row) => row.id !== target?.id && row.kind !== null && row.kind !== "auto",
        );
        if ((target.kind === "auto" || target.kind === null) && typedSibling) {
          this.mergeEntityRows(typedSibling, target);
          target = this.entityById(typedSibling.id);
        }
      }

      if (!target) {
        const aliasRow = this.get<{ entity_id: string }>(
          "SELECT entity_id FROM entity_aliases WHERE scope_id = ? AND normalized_alias = ?",
          [scopeId, normalizedName],
        );
        if (aliasRow) {
          const aliased = this.entityById(aliasRow.entity_id);
          if (aliased && aliased.scope_id === scopeId) target = aliased;
        }
      }

      if (!target) {
        const id = `ent_llm_${sha256Hex(`${scopeId}\u0000${normalizedName}`).slice(0, 16)}`;
        const aliases = uniqueAliases(input.aliases ?? []);
        this.run(
          `INSERT INTO entities
           (id, scope_id, name, normalized_name, kind, created_at, created_by,
            description, aliases_json, source_evidence_ids_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            scopeId,
            input.name.trim(),
            normalizedName,
            kind,
            now,
            `llm:${modelId}`,
            richerText(null, input.description, ENTITY_DESCRIPTION_LIMIT),
            aliases.length > 0 ? JSON.stringify(aliases) : null,
            JSON.stringify(providedEvidenceIds),
          ],
        );
        created = true;
        this.registerAlias(scopeId, normalizedName, id, input.name.trim());
        for (const alias of aliases) {
          const normalizedAlias = normalizeValueText(alias);
          if (normalizedAlias.length > 0 && normalizedAlias !== normalizedName) {
            this.registerAlias(scopeId, normalizedAlias, id, alias);
          }
        }
        for (const evidenceId of providedEvidenceIds) {
          this.linkEvidence(scopeId, evidenceId, id, now);
        }
        const fresh = this.entityById(id);
        if (!fresh) throw new Error("upsertEnrichedEntity: insert failed");
        return this.toEnrichedEntity(fresh, created, upgraded);
      }

      const currentAliases = parseStringArray(target.aliases_json);
      const incomingAliases = uniqueAliases(input.aliases ?? [], MAX_ALIASES * 2);
      const inputDisplay = input.name.trim();
      const inputIsAlias = normalizeValueText(inputDisplay) !== target.normalized_name;
      const upgrade = target.kind === "auto" || target.kind === null;
      upgraded = upgrade;

      const nextName = upgrade && inputDisplay.length > 0 ? inputDisplay : target.name;
      const aliasPool: string[] = [...currentAliases, ...incomingAliases];
      if (inputIsAlias) aliasPool.push(inputDisplay);
      if (normalizeValueText(nextName) !== target.normalized_name) aliasPool.push(target.name);
      const aliases = uniqueAliases(aliasPool);
      const sourceEvidenceIds = uniqueExact([
        ...parseStringArray(target.source_evidence_ids_json),
        ...providedEvidenceIds,
      ]);
      const nextKind = upgrade ? kind : (target.kind ?? kind);
      const nextCreatedBy =
        upgrade && !target.created_by.startsWith("llm:") ? `llm:${modelId}` : target.created_by;

      this.run(
        `UPDATE entities
         SET name = ?, kind = ?, description = ?, aliases_json = ?,
             source_evidence_ids_json = ?, created_by = ?
         WHERE id = ?`,
        [
          nextName,
          nextKind,
          richerText(target.description, input.description, ENTITY_DESCRIPTION_LIMIT),
          aliases.length > 0 ? JSON.stringify(aliases) : null,
          JSON.stringify(sourceEvidenceIds),
          nextCreatedBy,
          target.id,
        ],
      );

      this.registerAlias(scopeId, target.normalized_name, target.id, nextName);
      for (const alias of aliases) {
        const normalizedAlias = normalizeValueText(alias);
        if (normalizedAlias.length > 0 && normalizedAlias !== target.normalized_name) {
          this.registerAlias(scopeId, normalizedAlias, target.id, alias);
        }
      }
      for (const evidenceId of sourceEvidenceIds) {
        this.linkEvidence(scopeId, evidenceId, target.id, now);
      }

      const fresh = this.entityById(target.id);
      if (!fresh) throw new Error("upsertEnrichedEntity: update lost its row");
      return this.toEnrichedEntity(fresh, created, upgraded);
    });
  }

  // ---- enriched relations ----

  upsertEnrichedRelation(input: UpsertEnrichedRelationInput): EnrichedRelation {
    const scopeId = input.scopeId;
    const predicate = normalizePredicate(input.predicate);
    if (predicate.length === 0) {
      throw new Error("upsertEnrichedRelation: predicate is required");
    }
    const fromEntityId = input.fromEntityId.trim();
    const toEntityId = input.toEntityId.trim();
    if (fromEntityId.length === 0 || toEntityId.length === 0) {
      throw new Error("upsertEnrichedRelation: endpoints are required");
    }
    const now = this.now(input.now);
    const providedEvidenceIds = uniqueExact(input.evidenceIds);

    return this.db.transaction(() => {
      const id = `rel_llm_${sha256Hex(
        `${scopeId}\u0000${fromEntityId}\u0000${predicate}\u0000${toEntityId}`,
      ).slice(0, 16)}`;

      const existing = this.get<RelationDbRow>(
        `SELECT * FROM relations
         WHERE scope_id = ? AND from_entity_id = ? AND to_entity_id = ? AND predicate = ?`,
        [scopeId, fromEntityId, toEntityId, predicate],
      );

      if (existing) {
        const sourceEvidenceIds = uniqueExact([
          ...parseStringArray(existing.source_evidence_ids_json),
          ...providedEvidenceIds,
        ]);
        const weight = Math.max(
          existing.weight ?? 1,
          providedEvidenceIds.length,
          input.weight ?? 0,
          sourceEvidenceIds.length,
        );
        this.run(
          `UPDATE relations
           SET weight = ?, description = ?, source_evidence_ids_json = ?,
               belief_id = COALESCE(belief_id, ?)
           WHERE id = ?`,
          [
            weight,
            richerText(existing.description, input.description, RELATION_DESCRIPTION_LIMIT),
            JSON.stringify(sourceEvidenceIds),
            input.beliefId ?? null,
            existing.id,
          ],
        );
        return this.toEnrichedRelation(
          { ...existing, weight, source_evidence_ids_json: JSON.stringify(sourceEvidenceIds) },
          false,
        );
      }

      const weight = Math.max(1, providedEvidenceIds.length, input.weight ?? 0);
      this.run(
        `INSERT INTO relations
         (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight,
          created_at, description, source_evidence_ids_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          scopeId,
          fromEntityId,
          toEntityId,
          predicate,
          input.beliefId ?? null,
          weight,
          now,
          richerText(null, input.description, RELATION_DESCRIPTION_LIMIT),
          JSON.stringify(providedEvidenceIds),
        ],
      );
      return {
        id,
        scopeId,
        fromEntityId,
        toEntityId,
        predicate,
        ...(typeof input.description === "string" && input.description.trim().length > 0
          ? { description: input.description.trim().slice(0, RELATION_DESCRIPTION_LIMIT) }
          : {}),
        weight,
        ...(input.beliefId ? { beliefId: input.beliefId } : {}),
        sourceEvidenceIds: providedEvidenceIds,
        createdAt: now,
        created: true,
      };
    });
  }

  // ---- alias consolidation ----

  /**
   * Merges entities whose normalized name is registered as an alias of another
   * entity. Relations and evidence links are rewired onto the canonical id;
   * self-loops and unique-key collisions are folded into the surviving edge.
   */
  consolidateAliases(scopeId: string): ConsolidateAliasesResult {
    return this.db.transaction(() => {
      let mergedEntities = 0;
      let rewiredRelations = 0;
      const merged = new Set<string>();

      for (let round = 0; round < CONSOLIDATION_ROUNDS; round += 1) {
        const entities = this.all<EntityDbRow>(
          "SELECT * FROM entities WHERE scope_id = ? ORDER BY id ASC",
          [scopeId],
        );
        if (entities.length < 2) break;
        const byId = new Map<string, EntityDbRow>();
        for (const entity of entities) byId.set(entity.id, entity);
        const aliasTargets = new Map<string, string>();
        for (const row of this.all<{ normalized_alias: string; entity_id: string }>(
          "SELECT normalized_alias, entity_id FROM entity_aliases WHERE scope_id = ?",
          [scopeId],
        )) {
          aliasTargets.set(row.normalized_alias, row.entity_id);
        }
        const degrees = this.entityDegrees(scopeId);
        let changed = false;

        for (const entity of entities) {
          if (!byId.has(entity.id) || merged.has(entity.id)) continue;
          const targetId = aliasTargets.get(entity.normalized_name);
          if (!targetId || targetId === entity.id) continue;
          const other = byId.get(targetId);
          if (!other || other.id === entity.id || merged.has(other.id)) continue;

          const canonical = this.chooseCanonical(entity, other, degrees);
          const loser = canonical.id === entity.id ? other : entity;
          if (merged.has(loser.id)) continue;

          rewiredRelations += this.mergeEntityRows(canonical, loser);
          merged.add(loser.id);
          byId.delete(loser.id);
          mergedEntities += 1;
          changed = true;
        }

        if (!changed) break;
      }

      return { mergedEntities, rewiredRelations };
    });
  }

  // ---- provenance scrub ----

  /**
   * Removes retracted evidence ids from every claim set in `scopeId`.
   *
   * A shared entity/relation survives with clean provenance; only an
   * LLM-created entity or a typed (non-`co_occurs`) relation whose support set
   * becomes empty *and* that no curated belief references is deleted.
   *
   * The derived Wave 27 indices follow the same rule: an `evidence_context`,
   * `triple_vector` or `community_summary_vector` row disappears with the last
   * claim it supported, and a surviving claim keeps its vectors with a trimmed
   * provenance list.
   */
  scrubEvidenceProvenance(
    scopeId: string,
    retractedEvidenceIds: string[],
  ): ScrubProvenanceResult {
    const retracted = new Set(uniqueExact(retractedEvidenceIds, Number.MAX_SAFE_INTEGER));
    const result: ScrubProvenanceResult = {
      entitiesRemoved: 0,
      relationsRemoved: 0,
      entitiesUpdated: 0,
      relationsUpdated: 0,
      contextsRemoved: 0,
      tripleVectorsRemoved: 0,
      entityVectorsRemoved: 0,
      synonymEdgesRemoved: 0,
      communitiesRemoved: 0,
    };
    if (retracted.size === 0) return result;

    return this.db.transaction(() => {
      for (const evidenceId of retracted) {
        this.run("DELETE FROM enrichment_state WHERE evidence_id = ? AND scope_id = ?", [
          evidenceId,
          scopeId,
        ]);
        result.contextsRemoved =
          (result.contextsRemoved ?? 0) +
          this.runChanges("DELETE FROM evidence_context WHERE evidence_id = ? AND scope_id = ?", [
            evidenceId,
            scopeId,
          ]);
        this.run("DELETE FROM evidence_context_fts WHERE evidence_id = ? AND scope_id = ?", [
          evidenceId,
          scopeId,
        ]);
      }

      const entityRows = this.all<EntityDbRow>(
        "SELECT * FROM entities WHERE scope_id = ? AND source_evidence_ids_json IS NOT NULL",
        [scopeId],
      );

      // Relations first: deleting them explicitly lets the counter report the
      // claim edge exactly once, before entity cascade deletes can touch it.
      const relationRows = this.all<RelationDbRow>(
        `SELECT * FROM relations
         WHERE scope_id = ? AND source_evidence_ids_json IS NOT NULL
           AND LOWER(predicate) <> 'co_occurs'`,
        [scopeId],
      );
      for (const row of relationRows) {
        const provenance = parseStringArray(row.source_evidence_ids_json);
        if (provenance.length === 0) continue;
        if (!provenance.some((id) => retracted.has(id))) continue;
        const remaining = provenance.filter((id) => !retracted.has(id));
        const typedRelation = row.id.startsWith("rel_llm_");
        if (
          remaining.length === 0 &&
          typedRelation &&
          !this.hasCuratedBeliefReferenceForRelation(scopeId, row)
        ) {
          this.run("DELETE FROM relations WHERE id = ?", [row.id]);
          result.relationsRemoved += 1;
          result.tripleVectorsRemoved =
            (result.tripleVectorsRemoved ?? 0) +
            this.runChanges("DELETE FROM triple_vectors WHERE relation_id = ?", [row.id]);
          continue;
        }
        this.run("UPDATE relations SET source_evidence_ids_json = ? WHERE id = ?", [
          JSON.stringify(remaining),
          row.id,
        ]);
        this.run("UPDATE triple_vectors SET source_evidence_ids_json = ? WHERE relation_id = ?", [
          JSON.stringify(remaining),
          row.id,
        ]);
        result.relationsUpdated += 1;
      }

      for (const row of entityRows) {
        const provenance = parseStringArray(row.source_evidence_ids_json);
        if (provenance.length === 0) continue;
        if (!provenance.some((id) => retracted.has(id))) continue;
        const remaining = provenance.filter((id) => !retracted.has(id));
        const llmCreated = row.created_by.startsWith("llm:");
        if (
          remaining.length === 0 &&
          llmCreated &&
          !this.hasCuratedBeliefReference(scopeId, row.id)
        ) {
          const cascade = this.deleteEntityRow(row);
          result.entitiesRemoved += 1;
          result.entityVectorsRemoved =
            (result.entityVectorsRemoved ?? 0) + cascade.entityVectors;
          result.synonymEdgesRemoved =
            (result.synonymEdgesRemoved ?? 0) + cascade.synonymEdges;
          result.tripleVectorsRemoved =
            (result.tripleVectorsRemoved ?? 0) + cascade.tripleVectors;
          continue;
        }
        this.run("UPDATE entities SET source_evidence_ids_json = ? WHERE id = ?", [
          JSON.stringify(remaining),
          row.id,
        ]);
        result.entitiesUpdated += 1;
      }

      // Derived triple vectors whose relation is already gone (deleted or
      // rewritten outside this method) still carry a provenance list; trim it
      // with the same rule so a survivor never points at retracted evidence.
      for (const row of this.all<TripleVectorProvenanceDbRow>(
        "SELECT relation_id, source_evidence_ids_json FROM triple_vectors WHERE scope_id = ?",
        [scopeId],
      )) {
        const provenance = parseStringArray(row.source_evidence_ids_json);
        if (provenance.length === 0) continue;
        if (!provenance.some((id) => retracted.has(id))) continue;
        const remaining = provenance.filter((id) => !retracted.has(id));
        if (remaining.length === 0) {
          this.run("DELETE FROM triple_vectors WHERE relation_id = ?", [row.relation_id]);
          result.tripleVectorsRemoved = (result.tripleVectorsRemoved ?? 0) + 1;
          continue;
        }
        this.run("UPDATE triple_vectors SET source_evidence_ids_json = ? WHERE relation_id = ?", [
          JSON.stringify(remaining),
          row.relation_id,
        ]);
      }

      const communityRows = this.all<{ community_id: string; evidence_ids_json: string }>(
        "SELECT community_id, evidence_ids_json FROM community_summaries WHERE scope_id = ?",
        [scopeId],
      );
      for (const row of communityRows) {
        const provenance = parseStringArray(row.evidence_ids_json);
        if (provenance.length === 0) continue;
        if (!provenance.some((id) => retracted.has(id))) continue;
        const remaining = provenance.filter((id) => !retracted.has(id));
        if (remaining.length === 0) {
          this.run("DELETE FROM community_summaries WHERE scope_id = ? AND community_id = ?", [
            scopeId,
            row.community_id,
          ]);
          this.run(
            "DELETE FROM community_summaries_fts WHERE scope_id = ? AND community_id = ?",
            [scopeId, row.community_id],
          );
          this.run(
            "DELETE FROM community_summary_vectors WHERE scope_id = ? AND community_id = ?",
            [scopeId, row.community_id],
          );
          result.communitiesRemoved = (result.communitiesRemoved ?? 0) + 1;
          continue;
        }
        this.run(
          "UPDATE community_summaries SET evidence_ids_json = ? WHERE scope_id = ? AND community_id = ?",
          [JSON.stringify(remaining), scopeId, row.community_id],
        );
      }

      return result;
    });
  }

  // ---- community summaries ----

  upsertCommunitySummary(input: UpsertCommunitySummaryInput): CommunitySummaryRecord {
    const now = this.now(input.now);
    const entityNames = uniqueExact(
      input.entityNames.map((name) => name.trim()).filter((name) => name.length > 0),
      Number.MAX_SAFE_INTEGER,
    );
    const evidenceIds = uniqueExact(input.evidenceIds, Number.MAX_SAFE_INTEGER);
    const beliefId = input.beliefId?.trim() || null;
    const title = input.title.trim();
    const summary = input.summary.trim();
    this.db.transaction(() => {
      this.run(
        `INSERT INTO community_summaries
         (scope_id, community_id, title, summary, entity_names_json, evidence_ids_json,
          size, cohesion, belief_id, model_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id, community_id) DO UPDATE SET
           title = excluded.title,
           summary = excluded.summary,
           entity_names_json = excluded.entity_names_json,
           evidence_ids_json = excluded.evidence_ids_json,
           size = excluded.size,
           cohesion = excluded.cohesion,
           belief_id = excluded.belief_id,
           model_id = excluded.model_id,
           updated_at = excluded.updated_at`,
        [
          input.scopeId,
          input.communityId,
          title,
          summary,
          JSON.stringify(entityNames),
          JSON.stringify(evidenceIds),
          Math.max(0, Math.floor(input.size)),
          Number.isFinite(input.cohesion) ? input.cohesion : 0,
          beliefId,
          input.modelId,
          now,
        ],
      );
      // The lexical index mirrors exactly one row per (scope, community): the
      // updatable virtual table has no unique key, so delete then insert.
      this.run("DELETE FROM community_summaries_fts WHERE scope_id = ? AND community_id = ?", [
        input.scopeId,
        input.communityId,
      ]);
      this.run(
        "INSERT INTO community_summaries_fts (community_id, scope_id, content) VALUES (?, ?, ?)",
        [input.communityId, input.scopeId, `${title} ${summary} ${entityNames.join(" ")}`],
      );
    });
    return {
      scopeId: input.scopeId,
      communityId: input.communityId,
      title,
      summary,
      entityNames,
      evidenceIds,
      size: Math.max(0, Math.floor(input.size)),
      cohesion: Number.isFinite(input.cohesion) ? input.cohesion : 0,
      ...(beliefId ? { beliefId } : {}),
      modelId: input.modelId,
      updatedAt: now,
    };
  }

  listCommunitySummaries(
    scopeId: string,
    options: ListCommunitySummariesOptions = {},
  ): CommunitySummaryRecord[] {
    const limit =
      typeof options.limit === "number" && options.limit > 0
        ? Math.floor(options.limit)
        : DEFAULT_SUMMARY_LIMIT;
    return this.all<CommunitySummaryDbRow>(
      `SELECT * FROM community_summaries
       WHERE scope_id = ?
       ORDER BY size DESC, updated_at DESC, community_id ASC
       LIMIT ?`,
      [scopeId, limit],
    ).map((row) => this.toCommunitySummary(row));
  }

  /**
   * Keyword search over the human-readable title, summary and entity names.
   * Every query token must appear in at least one of those fields.
   */
  searchCommunitySummaries(
    scopeId: string,
    query: string,
    options: ListCommunitySummariesOptions = {},
  ): CommunitySummaryRecord[] {
    const normalized = normalizeValueText(query);
    const tokens = normalized
      .split(" ")
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    if (tokens.length === 0) return this.listCommunitySummaries(scopeId, options);

    const limit =
      typeof options.limit === "number" && options.limit > 0
        ? Math.floor(options.limit)
        : DEFAULT_SUMMARY_LIMIT;
    const conditions: string[] = ["scope_id = ?"];
    const params: unknown[] = [scopeId];
    const haystack = "LOWER(title || ' ' || summary || ' ' || entity_names_json)";
    for (const token of tokens) {
      conditions.push(`${haystack} LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(token)}%`);
    }
    params.push(limit);
    return this.all<CommunitySummaryDbRow>(
      `SELECT * FROM community_summaries
       WHERE ${conditions.join(" AND ")}
       ORDER BY size DESC, updated_at DESC, community_id ASC
       LIMIT ?`,
      params,
    ).map((row) => this.toCommunitySummary(row));
  }

  // ---- wave 27 additive indices ----

  /**
   * Stores the model-written context for one evidence row together with its
   * embedding, and mirrors the text into `evidence_context_fts`. Both writes
   * run in one transaction so the lexical leg never points at a row that
   * `getEvidenceContext()` cannot return.
   */
  upsertEvidenceContext(input: UpsertEvidenceContextInput): EvidenceContextRecord {
    const evidenceId = requireText(input.evidenceId, "upsertEvidenceContext", "evidenceId");
    const scopeId = requireText(input.scopeId, "upsertEvidenceContext", "scopeId");
    const modelId = requireText(input.modelId, "upsertEvidenceContext", "modelId");
    const contextText = input.contextText.trim();
    const now = this.now(input.now);
    const dim =
      typeof input.dim === "number" && Number.isFinite(input.dim)
        ? Math.max(0, Math.floor(input.dim))
        : null;
    const embedderId = input.embedderId?.trim() || null;
    const binary = input.binary ?? null;
    const float = input.float ?? null;
    this.db.transaction(() => {
      this.run(
        `INSERT INTO evidence_context
         (evidence_id, scope_id, context_text, model_id, embedder_id, dim, binary, float, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(evidence_id) DO UPDATE SET
           scope_id = excluded.scope_id,
           context_text = excluded.context_text,
           model_id = excluded.model_id,
           embedder_id = excluded.embedder_id,
           dim = excluded.dim,
           binary = excluded.binary,
           float = excluded.float,
           updated_at = excluded.updated_at`,
        [evidenceId, scopeId, contextText, modelId, embedderId, dim, binary, float, now],
      );
      this.run("DELETE FROM evidence_context_fts WHERE evidence_id = ?", [evidenceId]);
      this.run(
        "INSERT INTO evidence_context_fts (evidence_id, scope_id, content) VALUES (?, ?, ?)",
        [evidenceId, scopeId, contextText],
      );
    });
    return {
      evidenceId,
      scopeId,
      contextText,
      modelId,
      ...(embedderId ? { embedderId } : {}),
      ...(dim !== null ? { dim } : {}),
      ...(binary ? { binary } : {}),
      ...(float ? { float } : {}),
      updatedAt: now,
    };
  }

  getEvidenceContext(evidenceId: string): EvidenceContextRecord | undefined {
    const row = this.get<EvidenceContextDbRow>(
      "SELECT * FROM evidence_context WHERE evidence_id = ?",
      [evidenceId.trim()],
    );
    return row ? this.toEvidenceContext(row) : undefined;
  }

  upsertEntityVector(input: UpsertEntityVectorInput): void {
    const entityId = requireText(input.entityId, "upsertEntityVector", "entityId");
    const scopeId = requireText(input.scopeId, "upsertEntityVector", "scopeId");
    const embedderId = requireText(input.embedderId, "upsertEntityVector", "embedderId");
    const dim = requireDim(input.dim, "upsertEntityVector");
    const binary = requireBlob(input.binary, "upsertEntityVector", "binary");
    const float = requireBlob(input.float, "upsertEntityVector", "float");
    this.run(
      `INSERT INTO entity_vectors
       (entity_id, scope_id, embedder_id, dim, text_summary, binary, float, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_id) DO UPDATE SET
         scope_id = excluded.scope_id,
         embedder_id = excluded.embedder_id,
         dim = excluded.dim,
         text_summary = excluded.text_summary,
         binary = excluded.binary,
         float = excluded.float,
         updated_at = excluded.updated_at`,
      [entityId, scopeId, embedderId, dim, input.textSummary.trim(), binary, float, this.now(input.now)],
    );
  }

  upsertTripleVector(input: UpsertTripleVectorInput): void {
    const relationId = requireText(input.relationId, "upsertTripleVector", "relationId");
    const scopeId = requireText(input.scopeId, "upsertTripleVector", "scopeId");
    const fromEntityId = requireText(input.fromEntityId, "upsertTripleVector", "fromEntityId");
    const toEntityId = requireText(input.toEntityId, "upsertTripleVector", "toEntityId");
    const predicate = requireText(input.predicate, "upsertTripleVector", "predicate");
    const embedderId = requireText(input.embedderId, "upsertTripleVector", "embedderId");
    const dim = requireDim(input.dim, "upsertTripleVector");
    const binary = requireBlob(input.binary, "upsertTripleVector", "binary");
    const float = requireBlob(input.float, "upsertTripleVector", "float");
    const sourceEvidenceIds = uniqueExact(input.sourceEvidenceIds, Number.MAX_SAFE_INTEGER);
    this.run(
      `INSERT INTO triple_vectors
       (relation_id, scope_id, from_entity_id, to_entity_id, predicate, triple_text,
        source_evidence_ids_json, embedder_id, dim, binary, float, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(relation_id) DO UPDATE SET
         scope_id = excluded.scope_id,
         from_entity_id = excluded.from_entity_id,
         to_entity_id = excluded.to_entity_id,
         predicate = excluded.predicate,
         triple_text = excluded.triple_text,
         source_evidence_ids_json = excluded.source_evidence_ids_json,
         embedder_id = excluded.embedder_id,
         dim = excluded.dim,
         binary = excluded.binary,
         float = excluded.float,
         updated_at = excluded.updated_at`,
      [
        relationId,
        scopeId,
        fromEntityId,
        toEntityId,
        predicate,
        input.tripleText.trim(),
        JSON.stringify(sourceEvidenceIds),
        embedderId,
        dim,
        binary,
        float,
        this.now(input.now),
      ],
    );
  }

  /**
   * Stores one symmetric synonym edge in canonical `entityA < entityB` order so
   * a pair is never indexed twice; a self-edge is meaningless and skipped.
   */
  upsertSynonymEdge(input: UpsertSynonymEdgeInput): void {
    const scopeId = requireText(input.scopeId, "upsertSynonymEdge", "scopeId");
    const first = requireText(input.entityA, "upsertSynonymEdge", "entityA");
    const second = requireText(input.entityB, "upsertSynonymEdge", "entityB");
    if (first === second) return;
    const [entityA, entityB] = first < second ? [first, second] : [second, first];
    const embedderId = requireText(input.embedderId, "upsertSynonymEdge", "embedderId");
    const cosine = Number.isFinite(input.cosine) ? input.cosine : 0;
    this.run(
      `INSERT INTO synonym_edges
       (scope_id, entity_a, entity_b, cosine, embedder_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, entity_a, entity_b) DO UPDATE SET
         cosine = excluded.cosine,
         embedder_id = excluded.embedder_id,
         updated_at = excluded.updated_at`,
      [scopeId, entityA, entityB, cosine, embedderId, this.now(input.now)],
    );
  }

  upsertCommunitySummaryVector(input: UpsertCommunitySummaryVectorInput): void {
    const scopeId = requireText(input.scopeId, "upsertCommunitySummaryVector", "scopeId");
    const communityId = requireText(
      input.communityId,
      "upsertCommunitySummaryVector",
      "communityId",
    );
    const embedderId = requireText(
      input.embedderId,
      "upsertCommunitySummaryVector",
      "embedderId",
    );
    const dim = requireDim(input.dim, "upsertCommunitySummaryVector");
    const binary = requireBlob(input.binary, "upsertCommunitySummaryVector", "binary");
    const float = requireBlob(input.float, "upsertCommunitySummaryVector", "float");
    this.run(
      `INSERT INTO community_summary_vectors
       (scope_id, community_id, embedder_id, dim, binary, float, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, community_id, embedder_id) DO UPDATE SET
         dim = excluded.dim,
         binary = excluded.binary,
         float = excluded.float,
         updated_at = excluded.updated_at`,
      [scopeId, communityId, embedderId, dim, binary, float, this.now(input.now)],
    );
  }

  /**
   * Drops every derived index row for `scopeId`. The curated graph, the human
   * community summaries and the enrichment state are left untouched: only the
   * rebuildable Wave 27 artifacts (and the community FTS mirror) are cleared.
   */
  clearAdditiveIndices(scopeId: string): void {
    const scope = requireText(scopeId, "clearAdditiveIndices", "scopeId");
    this.db.transaction(() => {
      this.run("DELETE FROM evidence_context WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM evidence_context_fts WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM entity_vectors WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM triple_vectors WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM synonym_edges WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM community_summary_vectors WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM community_summaries_fts WHERE scope_id = ?", [scope]);
    });
  }

  // ---- internals: entities ----

  private entityRows(scopeId: string, normalizedName: string): EntityDbRow[] {
    return this.all<EntityDbRow>(
      `SELECT * FROM entities
       WHERE scope_id = ? AND normalized_name = ?
       ORDER BY CASE WHEN kind = 'auto' THEN 0 WHEN kind IS NULL THEN 1 ELSE 2 END ASC,
                COALESCE(created_at, 0) ASC, id ASC`,
      [scopeId, normalizedName],
    );
  }

  private entityById(id: string): EntityDbRow | undefined {
    return this.get<EntityDbRow>("SELECT * FROM entities WHERE id = ?", [id]);
  }

  private registerAlias(scopeId: string, normalizedAlias: string, entityId: string, display: string): void {
    if (normalizedAlias.length === 0) return;
    const aliasDisplay = display.trim().length > 0 ? display.trim() : normalizedAlias;
    this.run(
      `INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope_id, normalized_alias) DO UPDATE SET
         entity_id = excluded.entity_id,
         alias_display = excluded.alias_display`,
      [scopeId, normalizedAlias, entityId, aliasDisplay],
    );
  }

  private linkEvidence(scopeId: string, evidenceId: string, entityId: string, now: number): void {
    const id = `el_llm_${sha256Hex(
      `${scopeId}\u0000${evidenceId}\u0000${entityId}\u0000mentions`,
    ).slice(0, 16)}`;
    this.run(
      `INSERT OR IGNORE INTO entity_links
       (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
       VALUES (?, ?, 'evidence', ?, ?, 'mentions', ?)`,
      [id, scopeId, evidenceId, entityId, now],
    );
  }

  private toEnrichedEntity(row: EntityDbRow, created: boolean, upgraded: boolean): EnrichedEntity {
    const description = typeof row.description === "string" ? row.description : undefined;
    return {
      id: row.id,
      scopeId: row.scope_id,
      name: row.name,
      normalizedName: row.normalized_name,
      kind: row.kind,
      ...(description ? { description } : {}),
      aliases: parseStringArray(row.aliases_json),
      sourceEvidenceIds: parseStringArray(row.source_evidence_ids_json),
      createdBy: row.created_by,
      createdAt: Number(row.created_at),
      created,
      upgraded,
    };
  }

  /**
   * Folds `loser` into `canonical`: provenance, aliases and description are
   * unioned, relations/links are rewired, and the losing row is deleted.
   * Returns the number of relation rows rewired, merged or collapsed.
   */
  private mergeEntityRows(canonical: EntityDbRow, loser: EntityDbRow): number {
    if (canonical.id === loser.id) return 0;
    const canonicalAliases = parseStringArray(canonical.aliases_json);
    const loserAliases = parseStringArray(loser.aliases_json);
    const loserDisplay =
      normalizeValueText(loser.name) !== canonical.normalized_name ? [loser.name] : [];
    const aliases = uniqueAliases([...canonicalAliases, ...loserAliases, ...loserDisplay]);
    const sourceEvidenceIds = uniqueExact([
      ...parseStringArray(canonical.source_evidence_ids_json),
      ...parseStringArray(loser.source_evidence_ids_json),
    ]);
    const canonicalTyped = canonical.kind !== null && canonical.kind !== "auto";
    const loserTyped = loser.kind !== null && loser.kind !== "auto";
    const kind = canonicalTyped ? canonical.kind : loserTyped ? loser.kind : canonical.kind;
    const canonicalCreatedBy = canonical.created_by;
    const createdBy =
      canonicalCreatedBy.startsWith("system:") && loser.created_by.startsWith("llm:")
        ? loser.created_by
        : canonicalCreatedBy;

    this.run(
      `UPDATE entities
       SET kind = ?, description = ?, aliases_json = ?, source_evidence_ids_json = ?, created_by = ?
       WHERE id = ?`,
      [
        kind,
        richerText(canonical.description, loser.description, ENTITY_DESCRIPTION_LIMIT),
        aliases.length > 0 ? JSON.stringify(aliases) : null,
        JSON.stringify(sourceEvidenceIds),
        createdBy,
        canonical.id,
      ],
    );

    this.registerAlias(canonical.scope_id, canonical.normalized_name, canonical.id, canonical.name);
    this.registerAlias(canonical.scope_id, loser.normalized_name, canonical.id, loser.name);
    for (const alias of aliases) {
      const normalizedAlias = normalizeValueText(alias);
      if (normalizedAlias.length > 0) {
        this.registerAlias(canonical.scope_id, normalizedAlias, canonical.id, alias);
      }
    }

    let rewired = 0;

    const relations = this.all<RelationDbRow>(
      "SELECT * FROM relations WHERE scope_id = ? AND (from_entity_id = ? OR to_entity_id = ?)",
      [canonical.scope_id, loser.id, loser.id],
    );
    for (const relation of relations) {
      const nextFrom = relation.from_entity_id === loser.id ? canonical.id : relation.from_entity_id;
      const nextTo = relation.to_entity_id === loser.id ? canonical.id : relation.to_entity_id;
      rewired += 1;
      if (nextFrom === nextTo) {
        this.run("DELETE FROM relations WHERE id = ?", [relation.id]);
        continue;
      }
      this.run(
        "UPDATE OR IGNORE relations SET from_entity_id = ?, to_entity_id = ? WHERE id = ?",
        [nextFrom, nextTo, relation.id],
      );
      const still = this.get<{ from_entity_id: string; to_entity_id: string }>(
        "SELECT from_entity_id, to_entity_id FROM relations WHERE id = ?",
        [relation.id],
      );
      if (!still) continue;
      if (still.from_entity_id !== loser.id && still.to_entity_id !== loser.id) continue;
      const collision = this.get<RelationDbRow>(
        `SELECT * FROM relations
         WHERE scope_id = ? AND from_entity_id = ? AND to_entity_id = ? AND predicate = ?`,
        [relation.scope_id, nextFrom, nextTo, relation.predicate],
      );
      if (collision && collision.id !== relation.id) {
        this.mergeRelationRows(collision, relation);
      } else {
        this.run("DELETE FROM relations WHERE id = ?", [relation.id]);
      }
    }

    const links = this.all<EntityLinkDbRow>(
      "SELECT id, entity_id FROM entity_links WHERE entity_id = ?",
      [loser.id],
    );
    for (const link of links) {
      this.run("UPDATE OR IGNORE entity_links SET entity_id = ? WHERE id = ?", [
        canonical.id,
        link.id,
      ]);
      this.run("DELETE FROM entity_links WHERE id = ? AND entity_id = ?", [link.id, loser.id]);
    }

    this.run("DELETE FROM entity_aliases WHERE entity_id = ?", [loser.id]);
    // Derived indices keyed by the loser would dangle after the merge; they are
    // rebuildable from the canonical row, so drop rather than re-key them.
    this.run("DELETE FROM entity_vectors WHERE entity_id = ?", [loser.id]);
    this.run(
      "DELETE FROM synonym_edges WHERE scope_id = ? AND (entity_a = ? OR entity_b = ?)",
      [canonical.scope_id, loser.id, loser.id],
    );
    this.run("DELETE FROM entities WHERE id = ?", [loser.id]);
    return rewired;
  }

  private mergeRelationRows(into: RelationDbRow, from: RelationDbRow): void {
    const sourceEvidenceIds = uniqueExact([
      ...parseStringArray(into.source_evidence_ids_json),
      ...parseStringArray(from.source_evidence_ids_json),
    ]);
    const weight = Math.max(into.weight ?? 1, from.weight ?? 1, sourceEvidenceIds.length);
    this.run(
      `UPDATE relations
       SET weight = ?, description = ?, source_evidence_ids_json = ?,
           belief_id = COALESCE(belief_id, ?)
       WHERE id = ?`,
      [
        weight,
        richerText(into.description, from.description, RELATION_DESCRIPTION_LIMIT),
        JSON.stringify(sourceEvidenceIds),
        from.belief_id,
        into.id,
      ],
    );
    this.run("DELETE FROM relations WHERE id = ?", [from.id]);
  }

  private entityDegrees(scopeId: string): Map<string, number> {
    const rows = this.all<{ id: string; degree: number }>(
      `SELECT e.id AS id,
         (SELECT COUNT(*) FROM relations r
          WHERE r.scope_id = e.scope_id AND (r.from_entity_id = e.id OR r.to_entity_id = e.id))
         + (SELECT COUNT(*) FROM entity_links l WHERE l.entity_id = e.id) AS degree
       FROM entities e WHERE e.scope_id = ?`,
      [scopeId],
    );
    const degrees = new Map<string, number>();
    for (const row of rows) degrees.set(row.id, Number(row.degree));
    return degrees;
  }

  /** Curated/LLM-typed entities with more graph weight win a canonical tie. */
  private chooseCanonical(
    a: EntityDbRow,
    b: EntityDbRow,
    degrees: Map<string, number>,
  ): EntityDbRow {
    const score = (row: EntityDbRow): number => {
      const typed = row.kind !== null && row.kind !== "auto" ? 1 : 0;
      const curated = row.created_by.startsWith("system:") ? 0 : 1;
      const degree = Math.min(degrees.get(row.id) ?? 0, 999_999);
      return typed * 1_000_000_000 + curated * 1_000_000 + degree;
    };
    return score(a) >= score(b) ? a : b;
  }

  private deleteEntityRow(row: EntityDbRow): EntityCascadeCounts {
    this.run(
      "DELETE FROM relations WHERE scope_id = ? AND (from_entity_id = ? OR to_entity_id = ?)",
      [row.scope_id, row.id, row.id],
    );
    const tripleVectors = this.runChanges(
      "DELETE FROM triple_vectors WHERE scope_id = ? AND (from_entity_id = ? OR to_entity_id = ?)",
      [row.scope_id, row.id, row.id],
    );
    const entityVectors = this.runChanges("DELETE FROM entity_vectors WHERE entity_id = ?", [
      row.id,
    ]);
    const synonymEdges = this.runChanges(
      "DELETE FROM synonym_edges WHERE scope_id = ? AND (entity_a = ? OR entity_b = ?)",
      [row.scope_id, row.id, row.id],
    );
    this.run("DELETE FROM entity_links WHERE entity_id = ?", [row.id]);
    this.run("DELETE FROM entity_aliases WHERE entity_id = ?", [row.id]);
    this.run("DELETE FROM entities WHERE id = ?", [row.id]);
    return { entityVectors, synonymEdges, tripleVectors };
  }

  private hasCuratedBeliefReference(scopeId: string, entityId: string): boolean {
    const link = this.get<{ present: number }>(
      `SELECT 1 AS present FROM entity_links
       WHERE scope_id = ? AND entity_id = ? AND subject_type = 'belief' LIMIT 1`,
      [scopeId, entityId],
    );
    if (link) return true;
    const relation = this.get<{ present: number }>(
      `SELECT 1 AS present FROM relations r
       JOIN beliefs b ON b.id = r.belief_id
       WHERE r.scope_id = ? AND r.belief_id IS NOT NULL
         AND (r.from_entity_id = ? OR r.to_entity_id = ?) LIMIT 1`,
      [scopeId, entityId, entityId],
    );
    return Boolean(relation);
  }

  private hasCuratedBeliefReferenceForRelation(scopeId: string, row: RelationDbRow): boolean {
    if (!row.belief_id) return false;
    const belief = this.get<{ present: number }>(
      "SELECT 1 AS present FROM beliefs WHERE id = ? AND scope_id = ? LIMIT 1",
      [row.belief_id, scopeId],
    );
    return Boolean(belief);
  }

  // ---- internals: relations & summaries ----

  private toEnrichedRelation(row: RelationDbRow, created: boolean): EnrichedRelation {
    const description = typeof row.description === "string" ? row.description : undefined;
    return {
      id: row.id,
      scopeId: row.scope_id,
      fromEntityId: row.from_entity_id,
      toEntityId: row.to_entity_id,
      predicate: row.predicate,
      ...(description ? { description } : {}),
      weight: Number(row.weight ?? 1),
      ...(row.belief_id ? { beliefId: row.belief_id } : {}),
      sourceEvidenceIds: parseStringArray(row.source_evidence_ids_json),
      createdAt: Number(row.created_at),
      created,
    };
  }

  private toEvidenceContext(row: EvidenceContextDbRow): EvidenceContextRecord {
    const embedderId = row.embedder_id ?? undefined;
    const dim = typeof row.dim === "number" ? Number(row.dim) : undefined;
    const binary = row.binary ?? undefined;
    const float = row.float ?? undefined;
    return {
      evidenceId: row.evidence_id,
      scopeId: row.scope_id,
      contextText: row.context_text,
      modelId: row.model_id,
      ...(embedderId ? { embedderId } : {}),
      ...(dim !== undefined ? { dim } : {}),
      ...(binary ? { binary } : {}),
      ...(float ? { float } : {}),
      updatedAt: Number(row.updated_at),
    };
  }

  private toCommunitySummary(row: CommunitySummaryDbRow): CommunitySummaryRecord {
    return {
      scopeId: row.scope_id,
      communityId: row.community_id,
      title: row.title,
      summary: row.summary,
      entityNames: parseStringArray(row.entity_names_json),
      evidenceIds: parseStringArray(row.evidence_ids_json),
      size: Number(row.size),
      cohesion: Number(row.cohesion),
      ...(row.belief_id ? { beliefId: row.belief_id } : {}),
      modelId: row.model_id,
      updatedAt: Number(row.updated_at),
    };
  }
}
