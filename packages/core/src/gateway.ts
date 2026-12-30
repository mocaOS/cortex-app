/**
 * The single WriteGateway. Every mutation in Cortex v2 flows through this
 * class: signed records, value-keyed tombstones, vectors, FTS rows and the
 * append-only hash-chained audit log. Reads may use `db` directly.
 */

import type { DatabaseHandle, SqlValue } from "./sqlite.ts";
import {
  ensureSchemaOnce,
  ensureVectorChangeLogSchema,
  extractSchemaObjectNames,
  schemaObjectsPresent,
} from "./sqlite.ts";
import { canonicalize, normalizeValueKey, sha256Hex, signPayload } from "./crypto.ts";
import type { AutoEntityMention } from "./auto-graph.ts";
import { bytesToUint32 } from "./embedder.ts";
import type { InMemoryVectorIndex, VectorIndexRow } from "./vector-index.ts";
import {
  bumpVectorIndexGeneration,
  deleteVectorCoverageMarker,
  ensureScopeEpochTriggers,
  ensureVectorCoverageSchema,
  readVectorIndexGeneration,
  upsertVectorCoverageMarker,
} from "./scope-epochs.ts";
import {
  VECTOR_CHANGE_LOG_DEFAULT_MAX_ROWS,
  type VectorChangeOp,
  type VectorChangeTargetKind,
} from "./p97-vector-delta.ts";
import { ensureProjectedEdgeTables } from "./p60-edge-projection.ts";
import { multilingualFtsContent } from "./p66-multilingual-tokenizer.ts";
import {
  ensureScaleFastpathIndexes,
  type ScaleFastpathIndexReport,
} from "./p70-scale-fastpath.ts";
import {
  type AuditEntry,
  type AuditEntryType,
  type BeliefRecord,
  type DerivationEdge,
  type EntityLink,
  type EntityNode,
  type EvidenceRecord,
  type HandoffRecord,
  type IntentRecord,
  type PrincipalKeypair,
  type PrincipalRecord,
  type RelationEdge,
  type ScopePolicy,
  type ScopeRecord,
  type TombstoneRecord,
  type WatchDelta,
  type WatchRecord,
  type WorkOrder,
  type WorkOrderStatus,
} from "./types.ts";

export const ZERO_HASH = "0".repeat(64);

export interface GatewayOptions {
  db: DatabaseHandle;
  now?: () => number;
  /**
   * Optional in-memory bit-vector cache kept in sync by every vector write,
   * eviction and clear performed through this gateway.
   */
  vectorIndex?: InMemoryVectorIndex;
  /** Additive stable identity appended to reference-only vector log rows. */
  writerId?: string;
}

let gatewayWriterCounter = 0;
function defaultVectorWriterId(): string {
  const pid =
    typeof process !== "undefined" && typeof process.pid === "number" ? process.pid : "unknown";
  gatewayWriterCounter += 1;
  const random =
    typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
  return `pid:${pid}:${gatewayWriterCounter}:${random}`;
}

export interface AuditInput {
  scopeId: string;
  entryType: AuditEntryType;
  targetId?: string;
  payloadHash: string;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

export interface TombstoneInput {
  scopeId: string;
  valueText?: string;
  valueHash?: string;
  targetId?: string;
  reason: string;
  createdAt?: number;
}

export interface VectorInput {
  ownerType: "evidence" | "belief";
  ownerId: string;
  scopeId: string;
  embedderId: string;
  dim: number;
  binary: Uint8Array;
  int8: Uint8Array;
  float: Uint8Array;
}

/**
 * FTS5 tables for the two lexical legs. `porter unicode61` is 100% built into
 * SQLite's FTS5 extension (both `bun:sqlite` and `node:sqlite`): it stems the
 * index *and* the query, so `inhibits` matches `inhibition` without wildcards.
 * `id` / `scope_id` stay UNINDEXED so BM25 IDF and length normalisation see
 * document text only.
 */
function ftsTableDDL(name: string, ifNotExists = false): string {
  return `CREATE VIRTUAL TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${name} USING fts5(
  id UNINDEXED,
  scope_id UNINDEXED,
  content,
  tokenize = 'porter unicode61 remove_diacritics 2'
);`;
}

/**
 * The text one belief row contributes to `belief_fts`.
 *
 * `docs/v2/03-RETRIEVAL-AND-GRAPH-ENGINE.md` specifies `(claim_key 2, body 1)`
 * column weights for the belief lexical leg, but `belief_fts` is a single
 * indexed `content` column (`id` / `scope_id` are UNINDEXED). Writing the claim
 * key twice ahead of the body approximates that 2:1 weight through term
 * frequency — BM25 saturates it, so the key ranks the belief without drowning
 * the body — and needs no `ALTER`, no migration and no schema-version bump on
 * an existing database. A claim key is only prepended when it normalises to at
 * least one token, so an empty key contributes nothing.
 *
 * Every writer of `belief_fts` (assertion and `rebuildFromEvidence`) must use
 * this function so a rebuild stays byte-identical to the live index.
 */
export function beliefFtsText(claimKey: string, content: string): string {
  const key = String(claimKey ?? "").trim();
  if (key.length === 0) return content;
  if (!/[\p{L}\p{N}]/u.test(key)) return content;
  return `${key} ${key} ${content}`;
}

/**
 * Wave 7 (perf): partial indexes for contested-surface dispute discovery.
 *
 * Shared between `SCHEMA` (fresh databases) and `ensureContestedSurfaceIndexes`
 * (pre-existing databases opened via `WriteGateway`) so the two definitions
 * can never drift. `instr(...) > 0` is deterministic, so SQLite's partial-index
 * planner always recognises the predicate. Purely additive; no schema bump.
 */
const CONTESTED_SURFACE_PARTIAL_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_contested
  ON beliefs(scope_id, id)
  WHERE standing = 'contested' AND expired_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_contradicts
  ON beliefs(scope_id, id)
  WHERE metadata_json IS NOT NULL
    AND instr(metadata_json, 'contradictsBeliefIds') > 0
    AND standing NOT IN ('retracted', 'superseded')
    AND expired_at IS NULL;
`;

/**
 * Wave D (perf): covering indexes for bulk provenance maintenance.
 *
 * Both read paths — the `forget` cascade's provenance scrub and the
 * case-insensitive `co_occurs` exclusion — scan one scope filtered by a
 * derived column. `source_evidence_ids_json` is added by
 * `ensureEnrichmentSchema()`, so these statements run from there once the
 * columns exist; `CREATE INDEX IF NOT EXISTS` makes every later open a no-op.
 * Purely additive, no schema version bump.
 */
export const CORE_OPS_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_relations_scope_predicate_ci
  ON relations(scope_id, LOWER(predicate));
CREATE INDEX IF NOT EXISTS idx_entities_scope_provenance
  ON entities(scope_id, id) WHERE source_evidence_ids_json IS NOT NULL;
`;

/** Idempotently backfills the Wave D covering indexes on an open database. */
export function ensureCoreOpsIndexes(db: DatabaseHandle): void {
  try {
    ensureSchemaOnce(
      db,
      "gateway:core-ops-indexes",
      () => schemaObjectsPresent(db, CORE_OPS_INDEX_NAMES),
      () => db.exec(CORE_OPS_INDEXES_SQL),
    );
  } catch {
    // Read-only or pre-enrichment handles keep the identical query semantics.
  }
}

/**
 * Full schema. `auto_entity_links` holds the automatically extracted entity
 * mentions (see `auto-graph.ts`); it is deliberately separate from the curated
 * `entities` / `entity_links` graph so curation stats, v1 imports and deletion
 * semantics stay untouched — the table is derived purely from evidence text and
 * is rebuildable at any time.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS scopes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS principals (
  principal_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  public_key_pem TEXT NOT NULL,
  private_key_pem TEXT NOT NULL,
  key_id TEXT NOT NULL,
  machine_id TEXT,
  owner_principal_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(id),
  content_hash TEXT NOT NULL,
  content TEXT,
  source_uri TEXT,
  source_class TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  asserted_by TEXT NOT NULL,
  retrieved_at INTEGER NOT NULL,
  valid_at INTEGER,
  recorded_at INTEGER NOT NULL,
  expired_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  integrity TEXT NOT NULL,
  embedder_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  crypto_shred INTEGER NOT NULL DEFAULT 1,
  key_id TEXT,
  signature TEXT NOT NULL,
  seq INTEGER NOT NULL,
  metadata_json TEXT,
  media_json TEXT,
  UNIQUE(scope_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_evidence_scope_seq ON evidence(scope_id, seq);
CREATE INDEX IF NOT EXISTS idx_evidence_scope_status ON evidence(scope_id, status);
-- Wave 33 (perf): connector incremental sync groups the chunk hashes of one
-- already-stored source document (SELECT content_hash, COUNT(*) FROM evidence
-- WHERE scope_id = ? AND source_uri = ? GROUP BY content_hash). Without this
-- index every call walks the whole scope (68,863 chunks on the live corpus);
-- with it the scan is a covering index seek on the single changed source_uri,
-- and the trailing content_hash column also supplies the GROUP BY order.
CREATE INDEX IF NOT EXISTS idx_evidence_scope_uri_hash ON evidence(scope_id, source_uri, content_hash);

CREATE TABLE IF NOT EXISTS encryption_keys (
  key_id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  key_hex TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  tag_b64 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_encryption_evidence ON encryption_keys(evidence_id);

${ftsTableDDL("evidence_fts", true)}

CREATE TABLE IF NOT EXISTS vectors (
  owner_id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  embedder_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  binary BLOB NOT NULL,
  int8 BLOB NOT NULL,
  float BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vectors_scope_embedder ON vectors(scope_id, embedder_id);

CREATE TABLE IF NOT EXISTS beliefs (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(id),
  kind TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  normalized_content TEXT NOT NULL,
  normalized_claim TEXT NOT NULL,
  integrity TEXT NOT NULL,
  standing TEXT NOT NULL,
  author_principal_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  builder_model TEXT,
  builder_endpoint TEXT,
  valid_at INTEGER,
  invalid_at INTEGER,
  recorded_at INTEGER NOT NULL,
  expired_at INTEGER,
  superseded_by TEXT,
  payload_hash TEXT NOT NULL,
  signature TEXT NOT NULL,
  seq INTEGER NOT NULL,
  -- Signed temporal boundary: supersede mutates invalid_at as an edit marker,
  -- so the exact value the author signed must survive in its own column or
  -- every superseded belief fails verifyAuditChain().
  signed_invalid_at INTEGER,
  signed_invalid_at_set INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  UNIQUE(scope_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_claim ON beliefs(scope_id, claim_key);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_status ON beliefs(scope_id, standing);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_seq ON beliefs(scope_id, seq);
-- Wave 4 (perf, doc 21 §1.2/§2.1): the per-assertion idempotency and supersede
-- lookups read "the live rows of one claim key, in seq order". Without the
-- trailing seq column SQLite materializes and sorts every matching row; with
-- it the ORDER BY seq is answered by the index and the standing/expiry
-- filters read only that claim's handful of rows instead of the whole scope.
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_claim_seq ON beliefs(scope_id, claim_key, seq);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_normclaim_seq ON beliefs(scope_id, normalized_claim, seq);
-- Spec 28 wave 101: bounded page-history lookup by metadata.pageSlug without
-- scanning every belief in the scope. Both canonical page rows and legacy rows
-- mapped only through metadata are found by one indexed expression seek; the
-- JSON validity guard keeps malformed legacy metadata from failing the index.
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_page_slug
  ON beliefs(scope_id, (CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.pageSlug') END));
${CONTESTED_SURFACE_PARTIAL_INDEXES_SQL}

${ftsTableDDL("belief_fts", true)}

CREATE TABLE IF NOT EXISTS derivations (
  child_id TEXT NOT NULL,
  parent_type TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  edge_strength TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- 1 only for support edges attached to an already-signed belief by an
  -- idempotent corroboration/paraphrase replay. Original creation edges keep
  -- 0, so verifyAuditChain() can hash exactly the signed preimage.
  attached_after_sign INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(child_id, parent_id)
);
CREATE INDEX IF NOT EXISTS idx_derivations_parent ON derivations(parent_type, parent_id);
CREATE INDEX IF NOT EXISTS idx_derivations_child ON derivations(child_id);
-- Wave 4 (perf, doc 21 §1.2): every provenance/derivation walk of one scope
-- filters (scope_id, parent_id) — the child-of-a-parent expansion the recall
-- chain and the forget cascade both issue. The pre-existing index leads with
-- parent_type, so a scope-partitioned probe could not seek. Purely additive.
CREATE INDEX IF NOT EXISTS idx_derivations_scope_parent ON derivations(scope_id, parent_id);

CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  kind TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  UNIQUE(scope_id, normalized_name, kind)
);
CREATE INDEX IF NOT EXISTS idx_entities_scope_name ON entities(scope_id, normalized_name);

CREATE TABLE IF NOT EXISTS entity_links (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(scope_id, subject_id, entity_id, relation)
);
CREATE INDEX IF NOT EXISTS idx_entity_links_subject ON entity_links(subject_type, subject_id);
CREATE INDEX IF NOT EXISTS idx_entity_links_entity ON entity_links(entity_id);
-- Wave 4 (perf, doc 21 §1.2): the visible-evidence corroboration read is
-- "all links of these subjects inside this scope" (scope_id = ? AND
-- subject_id IN (...)). The legacy (subject_type, subject_id) index cannot
-- seek a scope-partitioned probe, so it scanned the whole table. Additive.
CREATE INDEX IF NOT EXISTS idx_entity_links_scope_subject ON entity_links(scope_id, subject_id);
-- Wave 33 (perf): the pre-33 index is (entity_id) alone, so a
-- scope-partitioned probe — the orphan-entity check and every entity_links
-- reader filtered by scope_id and entity_id — could not seek on its leading
-- column and fell back to scanning links of every scope. (scope_id,
-- entity_id) makes that an O(1) covering seek.
CREATE INDEX IF NOT EXISTS idx_entity_links_scope_entity ON entity_links(scope_id, entity_id);

CREATE TABLE IF NOT EXISTS auto_entity_links (
  scope_id TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  is_title INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, normalized_name, owner_id)
);
CREATE INDEX IF NOT EXISTS idx_auto_ent_name ON auto_entity_links(scope_id, normalized_name);
CREATE INDEX IF NOT EXISTS idx_auto_ent_owner ON auto_entity_links(scope_id, owner_id);
-- Wave 5 (PPR perf): the bipartite PPR leg reads "the strongest passages that
-- mention these names" — WHERE scope_id = ? AND normalized_name IN (...)
-- ORDER BY weight DESC, owner_id ASC LIMIT n. Without weight in the index
-- SQLite built a temp B-tree over every row of the name(s), which on a
-- 60k-evidence scope meant sorting tens of thousands of rows per query. The
-- covering index serves the declared order directly, and is also the exact
-- order of the owner-seeded arm below.
CREATE INDEX IF NOT EXISTS idx_auto_ent_name_weight
  ON auto_entity_links(scope_id, normalized_name, weight DESC, owner_id ASC);
CREATE INDEX IF NOT EXISTS idx_auto_ent_owner_weight
  ON auto_entity_links(scope_id, owner_id, weight DESC, normalized_name ASC);

CREATE TABLE IF NOT EXISTS auto_entity_stats (
  scope_id TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  doc_freq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, normalized_name)
);

CREATE TABLE IF NOT EXISTS relations (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  from_entity_id TEXT NOT NULL,
  to_entity_id TEXT NOT NULL,
  predicate TEXT NOT NULL,
  belief_id TEXT,
  weight REAL,
  created_at INTEGER NOT NULL,
  UNIQUE(scope_id, from_entity_id, to_entity_id, predicate)
);
CREATE INDEX IF NOT EXISTS idx_relations_scope_from ON relations(scope_id, from_entity_id);
-- Wave 33 (perf): the reverse incidence had no index at all, so the
-- mergeEntityInto retarget (UPDATE relations SET to_entity_id = ? WHERE
-- scope_id = ? AND to_entity_id = ?) and the orphan-entity probe scanned the
-- entire relations table (500k rows on the live corpus). (scope_id,
-- to_entity_id) turns both into a seek.
CREATE INDEX IF NOT EXISTS idx_relations_scope_to ON relations(scope_id, to_entity_id);
CREATE INDEX IF NOT EXISTS idx_relations_belief ON relations(belief_id);

-- Wave 31: additive, self-maintaining incidence-degree cache. One row per
-- entity that has at least one relation, maintained incrementally by every
-- gateway relation write and rebuilt lazily / on demand
-- (recomputeScopeDegrees). The covering index makes "top-degree entities of
-- a scope" an index scan instead of a 500k-row GROUP BY over relations.
CREATE TABLE IF NOT EXISTS entity_degrees (
  scope_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  degree INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_degrees_rank
  ON entity_degrees(scope_id, degree DESC, entity_id);

CREATE TABLE IF NOT EXISTS tombstones (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  value_hash TEXT NOT NULL,
  target_id TEXT,
  reason TEXT NOT NULL,
  signed_by TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(scope_id, value_hash)
);
CREATE INDEX IF NOT EXISTS idx_tombstones_scope ON tombstones(scope_id);

CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_id TEXT NOT NULL,
  entry_type TEXT NOT NULL,
  target_id TEXT,
  payload_hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL UNIQUE,
  signature TEXT NOT NULL,
  signed_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  operation_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  result_json TEXT,
  updated_at INTEGER NOT NULL,
  -- Spec 27 §90 recovery state. Defaults preserve legacy rows; older files
  -- gain these through ensureColumn() in initSchema().
  generation INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0,
  next_eligible_at INTEGER NOT NULL DEFAULT 0,
  failure_code TEXT,
  input_revision TEXT,
  effect_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_work_orders_scope ON work_orders(scope_id, status);

-- Spec 27 §92 learning questions: definitions, indexed selector membership and
-- per-section publication ledger. Additive and idempotent on every open.
CREATE TABLE IF NOT EXISTS learning_questions (
  scope_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  revision TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (scope_id, slug)
);
CREATE TABLE IF NOT EXISTS learning_selectors (
  scope_id TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  slug TEXT NOT NULL,
  section_key TEXT NOT NULL,
  PRIMARY KEY (scope_id, claim_key, slug, section_key)
);
CREATE INDEX IF NOT EXISTS idx_learning_selectors_scope_claim
  ON learning_selectors(scope_id, claim_key);
CREATE TABLE IF NOT EXISTS learning_sections (
  scope_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  section_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  belief_id TEXT,
  PRIMARY KEY (scope_id, slug, section_key)
);

-- Spec 28 §101 lane 6: scheduled question validity sweep. Per-question clock
-- watermark plus an additive per-scope due index maintained by triggers on
-- belief/evidence writes. Sweep reads seek (scope_id, due_at) and write
-- nothing when no clock boundary is due.
CREATE TABLE IF NOT EXISTS learning_question_deadline_state (
  scope_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, slug)
);
CREATE TABLE IF NOT EXISTS learning_question_dues (
  scope_id TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  source_table TEXT NOT NULL,
  source_id TEXT NOT NULL,
  clock_column TEXT NOT NULL,
  PRIMARY KEY (scope_id, claim_key, source_table, source_id, clock_column, due_at)
);
CREATE INDEX IF NOT EXISTS idx_learning_question_dues_scope_due
  ON learning_question_dues(scope_id, due_at, claim_key);
CREATE INDEX IF NOT EXISTS idx_learning_question_dues_source
  ON learning_question_dues(scope_id, source_table, source_id);

CREATE TRIGGER IF NOT EXISTS trg_learning_due_beliefs_ins
AFTER INSERT ON beliefs
BEGIN
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.valid_at, 'belief', NEW.id, 'valid_at'
  WHERE NEW.valid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.invalid_at, 'belief', NEW.id, 'invalid_at'
  WHERE NEW.invalid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.expired_at, 'belief', NEW.id, 'expired_at'
  WHERE NEW.expired_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.recorded_at, 'belief', NEW.id, 'recorded_at'
  WHERE NEW.recorded_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
END;

CREATE TRIGGER IF NOT EXISTS trg_learning_due_beliefs_upd
AFTER UPDATE ON beliefs
BEGIN
  DELETE FROM learning_question_dues
   WHERE scope_id = OLD.scope_id AND claim_key = OLD.claim_key
     AND source_table = 'belief' AND source_id = OLD.id;
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.valid_at, 'belief', NEW.id, 'valid_at'
  WHERE NEW.valid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.invalid_at, 'belief', NEW.id, 'invalid_at'
  WHERE NEW.invalid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.expired_at, 'belief', NEW.id, 'expired_at'
  WHERE NEW.expired_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT NEW.scope_id, NEW.claim_key, NEW.recorded_at, 'belief', NEW.id, 'recorded_at'
  WHERE NEW.recorded_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = NEW.scope_id AND s.claim_key = NEW.claim_key);
END;

CREATE TRIGGER IF NOT EXISTS trg_learning_due_beliefs_del
AFTER DELETE ON beliefs
BEGIN
  DELETE FROM learning_question_dues
   WHERE scope_id = OLD.scope_id AND claim_key = OLD.claim_key
     AND source_table = 'belief' AND source_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_learning_due_evidence_ins
AFTER INSERT ON evidence
BEGIN
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, NEW.valid_at, 'evidence', NEW.id, 'valid_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  WHERE d.scope_id = NEW.scope_id AND d.parent_type = 'evidence' AND d.parent_id = NEW.id
    AND NEW.valid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, NEW.recorded_at, 'evidence', NEW.id, 'recorded_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  WHERE d.scope_id = NEW.scope_id AND d.parent_type = 'evidence' AND d.parent_id = NEW.id
    AND NEW.recorded_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, NEW.expired_at, 'evidence', NEW.id, 'expired_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  WHERE d.scope_id = NEW.scope_id AND d.parent_type = 'evidence' AND d.parent_id = NEW.id
    AND NEW.expired_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
END;

CREATE TRIGGER IF NOT EXISTS trg_learning_due_evidence_upd
AFTER UPDATE ON evidence
BEGIN
  DELETE FROM learning_question_dues
   WHERE scope_id = OLD.scope_id AND source_table = 'evidence' AND source_id = OLD.id;
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, NEW.valid_at, 'evidence', NEW.id, 'valid_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  WHERE d.scope_id = NEW.scope_id AND d.parent_type = 'evidence' AND d.parent_id = NEW.id
    AND NEW.valid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, NEW.recorded_at, 'evidence', NEW.id, 'recorded_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  WHERE d.scope_id = NEW.scope_id AND d.parent_type = 'evidence' AND d.parent_id = NEW.id
    AND NEW.recorded_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, NEW.expired_at, 'evidence', NEW.id, 'expired_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  WHERE d.scope_id = NEW.scope_id AND d.parent_type = 'evidence' AND d.parent_id = NEW.id
    AND NEW.expired_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
END;

CREATE TRIGGER IF NOT EXISTS trg_learning_due_evidence_del
AFTER DELETE ON evidence
BEGIN
  DELETE FROM learning_question_dues
   WHERE scope_id = OLD.scope_id AND source_table = 'evidence' AND source_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_learning_due_derivations_ins
AFTER INSERT ON derivations
WHEN NEW.parent_type = 'evidence'
BEGIN
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, e.valid_at, 'evidence', e.id, 'valid_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  JOIN evidence e ON e.scope_id = d.scope_id AND e.id = d.parent_id
  WHERE d.scope_id = NEW.scope_id AND d.child_id = NEW.child_id
    AND d.parent_type = 'evidence' AND d.parent_id = NEW.parent_id
    AND e.valid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, e.recorded_at, 'evidence', e.id, 'recorded_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  JOIN evidence e ON e.scope_id = d.scope_id AND e.id = d.parent_id
  WHERE d.scope_id = NEW.scope_id AND d.child_id = NEW.child_id
    AND d.parent_type = 'evidence' AND d.parent_id = NEW.parent_id
    AND e.recorded_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, e.expired_at, 'evidence', e.id, 'expired_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  JOIN evidence e ON e.scope_id = d.scope_id AND e.id = d.parent_id
  WHERE d.scope_id = NEW.scope_id AND d.child_id = NEW.child_id
    AND d.parent_type = 'evidence' AND d.parent_id = NEW.parent_id
    AND e.expired_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
END;

CREATE TRIGGER IF NOT EXISTS trg_learning_due_derivations_del
AFTER DELETE ON derivations
WHEN OLD.parent_type = 'evidence'
BEGIN
  DELETE FROM learning_question_dues
   WHERE scope_id = OLD.scope_id AND source_table = 'evidence' AND source_id = OLD.parent_id
     AND claim_key IN (SELECT b.claim_key FROM beliefs b WHERE b.scope_id = OLD.scope_id AND b.id = OLD.child_id);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, e.valid_at, 'evidence', e.id, 'valid_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  JOIN evidence e ON e.scope_id = d.scope_id AND e.id = d.parent_id
  WHERE d.scope_id = OLD.scope_id AND d.parent_type = 'evidence' AND d.parent_id = OLD.parent_id
    AND e.valid_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, e.recorded_at, 'evidence', e.id, 'recorded_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  JOIN evidence e ON e.scope_id = d.scope_id AND e.id = d.parent_id
  WHERE d.scope_id = OLD.scope_id AND d.parent_type = 'evidence' AND d.parent_id = OLD.parent_id
    AND e.recorded_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
  INSERT OR IGNORE INTO learning_question_dues
    (scope_id, claim_key, due_at, source_table, source_id, clock_column)
  SELECT b.scope_id, b.claim_key, e.expired_at, 'evidence', e.id, 'expired_at'
  FROM derivations d
  JOIN beliefs b ON b.scope_id = d.scope_id AND b.id = d.child_id
  JOIN evidence e ON e.scope_id = d.scope_id AND e.id = d.parent_id
  WHERE d.scope_id = OLD.scope_id AND d.parent_type = 'evidence' AND d.parent_id = OLD.parent_id
    AND e.expired_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM learning_selectors s
                WHERE s.scope_id = b.scope_id AND s.claim_key = b.claim_key);
END;

CREATE TABLE IF NOT EXISTS watches (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  query TEXT NOT NULL,
  active INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_seq INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_watches_scope ON watches(scope_id, active);

CREATE TABLE IF NOT EXISTS watch_events (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_events_watch ON watch_events(watch_id, seq);

CREATE TABLE IF NOT EXISTS intents (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  content TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  active INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intents_scope ON intents(scope_id, active);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  from_principal TEXT NOT NULL,
  to_principal TEXT NOT NULL,
  belief_ids_json TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  signature TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS replica_heads (
  scope_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  request_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active, created_at);

CREATE TABLE IF NOT EXISTS git_connections (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  globs_json TEXT NOT NULL,
  token_ciphertext TEXT,
  token_iv TEXT,
  token_tag TEXT,
  auto_sync_minutes INTEGER NOT NULL DEFAULT 0,
  last_commit_sha TEXT,
  last_synced_at INTEGER,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  document_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_git_connections_scope ON git_connections(scope_id, created_at);

-- Wave 5 (perf): per-(scope, table) change epochs.
--
-- The scoped live-visibility maps and the known-entity dictionary are keyed by
-- a watermark. A connection-wide counter (total_changes) would be busted by
-- unrelated writes on the same connection — most importantly the
-- "UPDATE api_keys SET request_count = request_count + 1" the daemon runs on
-- every authenticated request right before recall, and the per-request
-- traversal_traces insert. These triggers bump a per-scope counter only for the
-- four tables the visibility/dictionary memos actually read, so an api_keys or
-- traversal_traces write cannot invalidate a warm recall, and a write to
-- scope A cannot invalidate scope B. Triggers also fire for raw SQL and for
-- external connections, so every mutation channel is still covered.
CREATE TABLE IF NOT EXISTS scope_change_epochs (
  scope_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, table_name)
);

CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_evidence_ins
AFTER INSERT ON evidence BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (NEW.scope_id, 'evidence', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_evidence_upd
AFTER UPDATE ON evidence BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (NEW.scope_id, 'evidence', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_evidence_del
AFTER DELETE ON evidence BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (OLD.scope_id, 'evidence', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_beliefs_ins
AFTER INSERT ON beliefs BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (NEW.scope_id, 'beliefs', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_beliefs_upd
AFTER UPDATE ON beliefs BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (NEW.scope_id, 'beliefs', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_beliefs_del
AFTER DELETE ON beliefs BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (OLD.scope_id, 'beliefs', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_entities_ins
AFTER INSERT ON entities BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (NEW.scope_id, 'entities', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_entities_upd
AFTER UPDATE ON entities BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (NEW.scope_id, 'entities', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_scope_epoch_entities_del
AFTER DELETE ON entities BEGIN
  INSERT INTO scope_change_epochs (scope_id, table_name, epoch)
  VALUES (OLD.scope_id, 'entities', 1)
  ON CONFLICT(scope_id, table_name) DO UPDATE SET epoch = epoch + 1;
END;
`;

const CORE_SCHEMA_OBJECTS = extractSchemaObjectNames(SCHEMA);
const CONTESTED_SURFACE_INDEX_NAMES = [
  "idx_beliefs_scope_contested",
  "idx_beliefs_scope_contradicts",
] as const;
const CORE_OPS_INDEX_NAMES = [
  "idx_relations_scope_predicate_ci",
  "idx_entities_scope_provenance",
] as const;


/**
 * Spec 27 §90 scope eligibility indexes for work-order claims and reclaims.
 * They reference columns that a pre-existing `work_orders` table only gains
 * through `ensureColumn()`, so they cannot live in `SCHEMA` (whose DDL runs
 * before the additive columns exist on old files). `initSchema()` builds them
 * after the migration columns, probing sqlite_master first so a warm open
 * issues no index DDL.
 */
export const WORK_ORDER_RECOVERY_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_work_orders_scope_eligible
  ON work_orders(scope_id, status, next_eligible_at, created_at, id);
CREATE INDEX IF NOT EXISTS idx_work_orders_scope_lease_expiry
  ON work_orders(scope_id, status, lease_expires_at, created_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_scope_effect_key
  ON work_orders(scope_id, effect_key) WHERE effect_key IS NOT NULL;
`;
const WORK_ORDER_RECOVERY_INDEX_NAMES = [
  "idx_work_orders_scope_eligible",
  "idx_work_orders_scope_lease_expiry",
  "idx_work_orders_scope_effect_key",
] as const;

/** Audit entry types that always express a correction, never a fresh claim. */
const CORRECTION_ENTRY_TYPES: ReadonlySet<AuditEntryType> = new Set<AuditEntryType>([
  "evidence.supersede",
  "belief.retract",
  "forget",
]);

/**
 * `belief.assert` operations that correct an existing belief instead of adding
 * one. `retract` is listed even though `BeliefOperation` does not carry it
 * today: a caller that spells a retraction this way must still be counted.
 */
const CORRECTION_BELIEF_OPERATIONS: ReadonlySet<string> = new Set(["supersede", "contest", "retract"]);

/**
 * Whether one audit append is a *correction* rather than an ordinary write.
 *
 * Pure predicate over the already-built `AuditInput` — no SQL, no read of the
 * database, so it costs nothing on the write path.
 */
export function isCorrectionAudit(input: AuditInput): boolean {
  if (CORRECTION_ENTRY_TYPES.has(input.entryType)) return true;
  if (input.entryType !== "belief.assert") return false;
  const operation = input.metadata?.operation;
  return typeof operation === "string" && CORRECTION_BELIEF_OPERATIONS.has(operation);
}

/** In-process operational counters, read straight from the gateway (no SQL). */
export interface GatewayOperationalCounters {
  /** Every audit append this gateway performed since the process started. */
  writes: number;
  /** The subset that corrected (superseded / contested / retracted / forgot). */
  corrections: number;
  /** `corrections / writes * 100`, two decimals (doc 08 §12.1). */
  correctionsPer100Writes: number;
}

export type FtsMutationEvent =
  | {
      table: "evidence_fts" | "belief_fts";
      kind: "upsert";
      scopeId: string;
      id: string;
      content: string;
      rowid?: number;
      isNew?: boolean;
    }
  | {
      table: "evidence_fts" | "belief_fts";
      kind: "delete";
      scopeId?: string;
      id: string;
    }
  | {
      table: "evidence_fts" | "belief_fts";
      kind: "clear";
      scopeId?: string;
    };

export interface FtsMutationListener {
  onBegin?: () => void;
  onCommit: (events: readonly FtsMutationEvent[]) => void;
  onRollback?: () => void;
}

export type VectorMutationEvent =
  | { kind: "upsert"; row: VectorIndexRow }
  | { kind: "remove"; ownerId: string }
  | { kind: "clear"; scopeId?: string };

export interface VectorMutationListener {
  onBegin?: () => void;
  onCommit: (events: readonly VectorMutationEvent[]) => void;
  onRollback?: () => void;
}

export class WriteGateway {
  readonly db: DatabaseHandle;
  private readonly nowFn: () => number;
  private readonly vectorIndex?: InMemoryVectorIndex;
  private schemaReady = false;
  private ftsTxDepth = 0;
  private ftsTxEvents: FtsMutationEvent[] = [];
  private ftsListener?: FtsMutationListener;
  private vectorTxEvents: VectorMutationEvent[] = [];
  private vectorListener?: VectorMutationListener;
  private readonly vectorWriterId: string;
  private readonly vectorCoveragePendingScopes = new Set<string>();
  private vectorCoverageClearAll = false;
  /**
   * Zero-syscall `corrections_per_100_writes` (doc 08 §12.1, the single most
   * important instrumented number, and doc 11 §8.5's "no counter may be added
   * to the write path if it costs a syscall").
   *
   * Both are plain in-process integers bumped inside {@link appendAudit}:
   * zero SQL, zero syscalls, zero schema change, zero extra `CORTEX_*` env var.
   * They are per-gateway (per-process) counters, not persisted state, exactly
   * like the doc's "in-process counters flushed with the audit checkpoint".
   */
  private auditWrites = 0;
  private auditCorrections = 0;

  constructor(options: GatewayOptions) {
    this.db = options.db;
    this.nowFn = options.now ?? (() => Date.now());
    this.vectorIndex = options.vectorIndex;
    this.vectorWriterId =
      typeof options.writerId === "string" && options.writerId.length > 0
        ? options.writerId
        : defaultVectorWriterId();
  }

  now(): number {
    return this.nowFn();
  }

  /** Registers an atomic commit/rollback listener for `evidence_fts` / `belief_fts` writes. */
  setFtsMutationListener(listener: FtsMutationListener | undefined): void {
    this.ftsListener = listener;
  }

  /** Registers an atomic commit/rollback listener for vector index mutations. */
  setVectorMutationListener(listener: VectorMutationListener | undefined): void {
    this.vectorListener = listener;
  }

  private applyVectorEvents(events: readonly VectorMutationEvent[]): void {
    for (const event of events) {
      if (event.kind === "upsert") this.vectorIndex?.upsert(event.row);
      else if (event.kind === "remove") this.vectorIndex?.remove(event.ownerId);
      else this.vectorIndex?.clear(event.scopeId);
    }
  }

  private runWithVectorEvent(
    sql: string,
    params: unknown[],
    buildEvent?: () => VectorMutationEvent | undefined,
  ): { changes: number; lastInsertRowid: number | bigint } {
    if (this.ftsTxDepth > 0) {
      const res = this.run(sql, params);
      const ev = buildEvent?.();
      if (ev) this.vectorTxEvents.push(ev);
      return res;
    }
    this.vectorListener?.onBegin?.();
    let res: { changes: number; lastInsertRowid: number | bigint };
    try {
      res = this.run(sql, params);
    } catch (error) {
      this.vectorListener?.onRollback?.();
      throw error;
    }
    const ev = buildEvent?.();
    const events = ev ? [ev] : [];
    this.applyVectorEvents(events);
    this.vectorListener?.onCommit(events);
    return res;
  }

  private withVectorLogTx<T>(fn: () => T): T {
    if (this.ftsTxDepth > 0) return fn();
    return this.transaction(fn);
  }

  private vectorIndexGen(scopeId: string): number {
    try {
      const row = this.get<{ g: number | bigint | null }>(
        "SELECT MAX(index_gen) AS g FROM vector_change_log WHERE scope_id = ?",
        [scopeId],
      );
      const n = Number(row?.g ?? 1);
      return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : 1;
    } catch {
      return 1;
    }
  }

  private appendVectorChangeLog(spec: {
    scopeId: string;
    embedderId: string;
    dim: number;
    op: VectorChangeOp;
    targetId: string;
    targetKind: VectorChangeTargetKind;
    coverage: "row" | "scope" | "global";
    newGeneration?: boolean;
  }): void {
    try {
      let indexGen = spec.newGeneration
        ? this.vectorIndexGen(spec.scopeId) + 1
        : this.vectorIndexGen(spec.scopeId);
      if (spec.newGeneration) {
        try {
          bumpVectorIndexGeneration(this.db, spec.scopeId, this.nowFn());
        } catch {
          // Generation table is additive; log row remains authoritative.
        }
      }
      const seqRow = this.get<{ m: number | bigint | null }>(
        "SELECT MAX(seq) AS m FROM vector_change_log WHERE scope_id = ? AND index_gen = ?",
        [spec.scopeId, indexGen],
      );
      const seq = Number(seqRow?.m ?? 0) + 1;
      if (spec.newGeneration && seq === 1) indexGen = indexGen;
      this.run(
        `INSERT INTO vector_change_log
           (scope_id, index_gen, gen, seq, embedder_id, dim, writer_id, op,
            target_id, owner_id, target_kind, coverage, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          spec.scopeId,
          indexGen,
          indexGen,
          seq,
          spec.embedderId,
          Math.max(0, Math.trunc(spec.dim)),
          this.vectorWriterId,
          spec.op,
          spec.targetId,
          spec.targetId,
          spec.targetKind,
          spec.coverage,
          this.nowFn(),
        ],
      );
      // Bounded reference-only retention: keep the newest N rows per scope.
      this.run(
        `DELETE FROM vector_change_log
          WHERE scope_id = ?
            AND rowid NOT IN (
              SELECT rowid FROM vector_change_log
               WHERE scope_id = ?
               ORDER BY index_gen DESC, seq DESC
               LIMIT ?
            )`,
        [spec.scopeId, spec.scopeId, VECTOR_CHANGE_LOG_DEFAULT_MAX_ROWS],
      );
    } catch {
      // A legacy/read-only handle without the additive log keeps prior behavior.
    }
  }

  private flushVectorCoverageMarkers(): void {
    if (this.vectorCoverageClearAll) {
      try {
        deleteVectorCoverageMarker(this.db);
      } catch {
        // ignore
      }
      this.vectorCoverageClearAll = false;
    }
    for (const scopeId of this.vectorCoveragePendingScopes) {
      try {
        const epochs = { vectors: 0, evidence: 0, beliefs: 0 };
        for (const row of this.all<{ table_name: string; epoch: number | bigint }>(
          `SELECT table_name, epoch FROM scope_change_epochs
            WHERE scope_id = ? AND table_name IN ('vectors','evidence','beliefs')`,
          [scopeId],
        )) {
          if (row.table_name === "vectors") epochs.vectors = Number(row.epoch ?? 0);
          else if (row.table_name === "evidence") epochs.evidence = Number(row.epoch ?? 0);
          else if (row.table_name === "beliefs") epochs.beliefs = Number(row.epoch ?? 0);
        }
        const generation = String(this.vectorIndexGen(scopeId));
        upsertVectorCoverageMarker(this.db, {
          scopeId,
          generation,
          vectorsEpoch: epochs.vectors,
          evidenceEpoch: epochs.evidence,
          beliefsEpoch: epochs.beliefs,
          updatedAt: this.nowFn(),
        });
      } catch {
        // Marker table may be absent on legacy read-only handles.
      }
    }
    this.vectorCoveragePendingScopes.clear();
  }

  private runWithFtsEvent(
    sql: string,
    params: unknown[],
    buildEvent: (result: { changes: number; lastInsertRowid: number | bigint }) => FtsMutationEvent,
  ): { changes: number; lastInsertRowid: number | bigint } {
    if (this.ftsTxDepth > 0) {
      const res = this.run(sql, params);
      this.ftsTxEvents.push(buildEvent(res));
      return res;
    }
    this.ftsListener?.onBegin?.();
    let res: { changes: number; lastInsertRowid: number | bigint };
    try {
      res = this.run(sql, params);
    } catch (error) {
      this.ftsListener?.onRollback?.();
      throw error;
    }
    this.ftsListener?.onCommit([buildEvent(res)]);
    return res;
  }

  /**
   * Installs the additive Wave 70 scale covering/partial indexes through the
   * shared fast-path helper. Idempotent; callable after `initSchema()`.
   */
  ensureScaleFastpathIndexes(): ScaleFastpathIndexReport {
    return ensureScaleFastpathIndexes(this.db);
  }

  initSchema(): void {
    if (this.schemaReady) return;
    const schemaObjects = CORE_SCHEMA_OBJECTS;
    ensureSchemaOnce(
      this.db,
      "gateway:core-schema",
      () => schemaObjectsPresent(this.db, schemaObjects),
      () => this.db.exec(SCHEMA),
    );
    try {
      ensureVectorChangeLogSchema(this.db);
    } catch {
      // Read-only handles tolerate the additive log probe.
    }
    try {
      ensureVectorCoverageSchema(this.db);
    } catch {
      // Read-only handles tolerate the additive coverage probe.
    }
    // Wave P1: extend the transactional per-(scope, table) epochs to every
    // table this schema owns (including the scope-move-safe `_upd_old`
    // triggers for pre-existing `_upd` triggers).
    ensureScopeEpochTriggers(this.db, [
      "evidence",
      "beliefs",
      "entities",
      "vectors",
      "relations",
    ]);
    // Additive, migration-safe columns for databases created before v2.
    this.ensureColumn("evidence", "media_json", "TEXT");
    // Wave D: the signed payload preimage columns. `attached_after_sign` marks
    // support edges added after a belief was signed; `signed_invalid_at*`
    // preserves the temporal boundary the author signed even after a later
    // `supersede` mutates `invalid_at` as an edit marker. Existing rows keep
    // the defaults (0 / NULL / 0) and are handled by the legacy compatibility
    // path in `verifyAuditChain()`.
    this.ensureColumn("derivations", "attached_after_sign", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("beliefs", "signed_invalid_at", "INTEGER");
    this.ensureColumn("beliefs", "signed_invalid_at_set", "INTEGER NOT NULL DEFAULT 0");
    // Spec 27 §90: additive durable recovery state for work orders. Existing
    // claimed rows are backfilled to attempt=1 so a reassigned legacy order
    // cannot be completed by an unversioned submission; indexes are built
    // only after the columns exist.
    this.ensureColumn("work_orders", "generation", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("work_orders", "attempt", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("work_orders", "next_eligible_at", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("work_orders", "failure_code", "TEXT");
    this.ensureColumn("work_orders", "input_revision", "TEXT");
    this.ensureColumn("work_orders", "effect_key", "TEXT");
    this.ensureWorkOrderRecoveryState();
    this.ensureFtsTokenizer();
    // Additive, migration-safe indexes for databases created before Wave 7.
    this.ensureContestedSurfaceIndexes();
    // Wave 60: strictly additive rebuildable graph projection tables/triggers.
    try {
      ensureProjectedEdgeTables(this.db);
    } catch {
      // Read-only or legacy handles keep the identical core schema semantics.
    }
    this.schemaReady = true;
  }

  /**
   * The two contested-surface partial indexes, applied on every open.
   *
   * `SCHEMA` already carries them, so a fresh database gets them from the
   * `CREATE TABLE` pass. A database file written by an older build keeps its
   * tables and rows, so the same idempotent `CREATE INDEX IF NOT EXISTS`
   * statements run here as an additive migration: opening the file through the
   * gateway backfills the indexes once, and every later open is a no-op. No
   * schema version bump and no table rewrite.
   */
  private ensureContestedSurfaceIndexes(): void {
    try {
      ensureSchemaOnce(
        this.db,
        "gateway:contested-indexes",
        () => schemaObjectsPresent(this.db, CONTESTED_SURFACE_INDEX_NAMES),
        () => this.db.exec(CONTESTED_SURFACE_PARTIAL_INDEXES_SQL),
      );
    } catch {
      // Read-only or pre-beliefs handles can proceed without the partial index;
      // the query predicates remain semantically identical either way.
    }
  }

  /**
   * Rebuild FTS5 tables that predate the `porter` tokenizer. Stemming must be
   * part of the index, and SQLite has no `ALTER` for a tokenizer. Rows are
   * copied straight from the legacy table — never re-derived from the source
   * tables — so crypto-shredded evidence keeps the lexical index it was
   * recorded with while its plaintext column stays NULL.
   */
  private ensureFtsTokenizer(): void {
    for (const name of ["evidence_fts", "belief_fts"] as const) {
      const row = this.get<{ sql: string | null }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        [name],
      );
      if (!row?.sql || row.sql.includes("porter")) continue;
      const staging = `${name}_porter_staging`;
      this.db.exec(`DROP TABLE IF EXISTS ${staging}`);
      this.db.exec(ftsTableDDL(staging));
      this.run(
        `INSERT INTO ${staging} (id, scope_id, content)
         SELECT id, scope_id, content FROM ${name}`,
      );
      this.db.exec(`DROP TABLE ${name}`);
      this.db.exec(`ALTER TABLE ${staging} RENAME TO ${name}`);
    }
  }

  /**
   * Adds a column when an older database file lacks it. Re-probes after a
   * failed ALTER so two connections bootstrapping the same file concurrently
   * converge on the same additive schema instead of raising duplicate column.
   */
  private ensureColumn(table: string, column: string, type: string): void {
    if (this.hasColumn(table, column)) return;
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    } catch (error) {
      if (!this.hasColumn(table, column)) throw error;
    }
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.all<{ name: string }>(`PRAGMA table_info(${table})`);
    return rows.some((row) => row.name === column);
  }

  /**
   * Idempotent Spec 27 §90 migration tail. Probes before each write so a warm
   * open performs none, and tolerates a concurrent bootstrap that finished
   * the same additive DDL or backfill first.
   */
  private ensureWorkOrderRecoveryState(): void {
    if (!this.workOrderRecoveryIndexesReady()) {
      try {
        this.db.exec(WORK_ORDER_RECOVERY_INDEXES_SQL);
      } catch (error) {
        if (!this.workOrderRecoveryIndexesReady()) throw error;
      }
    }
    const legacy = this.get<{ present: number }>(
      "SELECT 1 AS present FROM work_orders WHERE status = 'claimed' AND attempt = 0 LIMIT 1",
    );
    if (!legacy) return;
    try {
      this.run("UPDATE work_orders SET attempt = 1 WHERE status = 'claimed' AND attempt = 0");
    } catch (error) {
      const remaining = this.get<{ present: number }>(
        "SELECT 1 AS present FROM work_orders WHERE status = 'claimed' AND attempt = 0 LIMIT 1",
      );
      if (remaining) throw error;
    }
  }

  private workOrderRecoveryIndexesReady(): boolean {
    const placeholders = WORK_ORDER_RECOVERY_INDEX_NAMES.map(() => "?").join(", ");
    const row = this.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM sqlite_master
       WHERE type = 'index' AND tbl_name = 'work_orders'
         AND name IN (${placeholders})`,
      [...WORK_ORDER_RECOVERY_INDEX_NAMES],
    );
    return Number(row?.count ?? 0) === WORK_ORDER_RECOVERY_INDEX_NAMES.length;
  }

  transaction<T>(fn: () => T): T {
    const outermost = this.ftsTxDepth === 0;
    if (outermost) {
      this.ftsTxEvents = [];
      this.vectorTxEvents = [];
      this.ftsListener?.onBegin?.();
      this.vectorListener?.onBegin?.();
    }
    const ftsMark = this.ftsTxEvents.length;
    const vectorMark = this.vectorTxEvents.length;
    this.ftsTxDepth += 1;
    let committed = false;
    const pendingScopesSnapshot = outermost ? undefined : new Set(this.vectorCoveragePendingScopes);
    const clearAllSnapshot = outermost ? undefined : this.vectorCoverageClearAll;
    if (outermost) {
      this.vectorCoveragePendingScopes.clear();
      this.vectorCoverageClearAll = false;
    }
    try {
      const result = this.db.transaction(() => {
        const out = fn();
        if (outermost) this.flushVectorCoverageMarkers();
        return out;
      });
      committed = true;
      return result;
    } finally {
      this.ftsTxDepth -= 1;
      if (outermost) {
        const events = this.ftsTxEvents;
        this.ftsTxEvents = [];
        const vectorEvents = this.vectorTxEvents;
        this.vectorTxEvents = [];
        if (committed) {
          // Always notify on commit (even when `events` is empty) so warm FTS
          // and lexical caches can advance their table epoch across governed
          // non-FTS column updates (e.g. belief standing/metadata or evidence
          // status updates) without triggering full-scope rebuilds.
          this.applyVectorEvents(vectorEvents);
          this.ftsListener?.onCommit(events);
          this.vectorListener?.onCommit(vectorEvents);
        } else {
          this.vectorCoveragePendingScopes.clear();
          this.vectorCoverageClearAll = false;
          this.ftsListener?.onRollback?.();
          this.vectorListener?.onRollback?.();
        }
      } else if (!committed) {
        // Nested savepoint rolled back: drop its queued events so they never
        // leak into the outer transaction's commit.
        this.ftsTxEvents.length = ftsMark;
        this.vectorTxEvents.length = vectorMark;
        if (pendingScopesSnapshot !== undefined) {
          this.vectorCoveragePendingScopes.clear();
          for (const id of pendingScopesSnapshot) this.vectorCoveragePendingScopes.add(id);
          this.vectorCoverageClearAll = clearAllSnapshot === true;
        }
      }
    }
  }

  async transactionAsync<T>(fn: () => Promise<T>): Promise<T> {
    const outermost = this.ftsTxDepth === 0;
    if (outermost) {
      this.ftsTxEvents = [];
      this.vectorTxEvents = [];
      this.ftsListener?.onBegin?.();
      this.vectorListener?.onBegin?.();
    }
    const ftsMark = this.ftsTxEvents.length;
    const vectorMark = this.vectorTxEvents.length;
    this.ftsTxDepth += 1;
    let committed = false;
    const pendingScopesSnapshot = outermost ? undefined : new Set(this.vectorCoveragePendingScopes);
    const clearAllSnapshot = outermost ? undefined : this.vectorCoverageClearAll;
    if (outermost) {
      this.vectorCoveragePendingScopes.clear();
      this.vectorCoverageClearAll = false;
    }
    const wrapped = async (): Promise<T> => {
      const out = await fn();
      if (outermost) this.flushVectorCoverageMarkers();
      return out;
    };
    try {
      const result =
        typeof this.db.transactionAsync === "function"
          ? await this.db.transactionAsync(wrapped)
          : await (async () => {
              this.db.exec("BEGIN IMMEDIATE");
              try {
                const out = await wrapped();
                this.db.exec("COMMIT");
                return out;
              } catch (error) {
                try {
                  this.db.exec("ROLLBACK");
                } catch {
                  /* ignore */
                }
                throw error;
              }
            })();
      committed = true;
      return result;
    } finally {
      this.ftsTxDepth -= 1;
      if (outermost) {
        const events = this.ftsTxEvents;
        this.ftsTxEvents = [];
        const vectorEvents = this.vectorTxEvents;
        this.vectorTxEvents = [];
        if (committed) {
          this.applyVectorEvents(vectorEvents);
          this.ftsListener?.onCommit(events);
          this.vectorListener?.onCommit(vectorEvents);
        } else {
          this.vectorCoveragePendingScopes.clear();
          this.vectorCoverageClearAll = false;
          this.ftsListener?.onRollback?.();
          this.vectorListener?.onRollback?.();
        }
      } else if (!committed) {
        this.ftsTxEvents.length = ftsMark;
        this.vectorTxEvents.length = vectorMark;
        if (pendingScopesSnapshot !== undefined) {
          this.vectorCoveragePendingScopes.clear();
          for (const id of pendingScopesSnapshot) this.vectorCoveragePendingScopes.add(id);
          this.vectorCoverageClearAll = clearAllSnapshot === true;
        }
      }
    }
  }

  // ---- low-level helpers (reads + bound mutation runner) ----

  get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
    return this.db.prepare(sql).get<T>(...this.bind(params));
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    return this.db.prepare(sql).all<T>(...this.bind(params));
  }

  run(sql: string, params: unknown[] = []): { changes: number; lastInsertRowid: number | bigint } {
    return this.db.prepare(sql).run(...this.bind(params));
  }

  private bind(params: unknown[]): SqlValue[] {
    return params.map((value) => {
      if (value === undefined || value === null) return null;
      if (typeof value === "boolean") return value ? 1 : 0;
      if (typeof value === "number" || typeof value === "string" || typeof value === "bigint") {
        return value;
      }
      if (value instanceof Uint8Array) return value;
      if (value instanceof Date) return value.getTime();
      return JSON.stringify(value);
    });
  }

  // ---- scopes & principals ----

  insertScope(scope: ScopeRecord): void {
    this.run(
      `INSERT INTO scopes (id, name, kind, policy_json, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        scope.id,
        scope.name,
        scope.kind,
        canonicalize(scope),
        scope.createdAt,
        scope.createdBy,
      ],
    );
  }

  getScope(id: string): ScopeRecord | undefined {
    const row = this.get<{
      id: string;
      name: string;
      kind: string;
      policy_json: string;
      created_at: number;
      created_by: string;
    }>("SELECT * FROM scopes WHERE id = ?", [id]);
    if (!row) return undefined;
    const parsed = JSON.parse(row.policy_json) as ScopeRecord;
    return { ...parsed, createdAt: row.created_at, createdBy: row.created_by };
  }

  listScopes(): ScopeRecord[] {
    return this.all<{ policy_json: string; created_at: number; created_by: string }>(
      "SELECT * FROM scopes ORDER BY created_at ASC, id ASC",
    ).map((row) => {
      const parsed = JSON.parse(row.policy_json) as ScopeRecord;
      return { ...parsed, createdAt: row.created_at, createdBy: row.created_by };
    });
  }

  /**
   * Persists an edited scope (name + full policy row, including an optional
   * `ontology`). The `scopes` table is the single source of policy truth, so a
   * policy change is one UPDATE — never a delete/re-insert — and the
   * `policy_json` blob stays the exact `ScopeRecord` a reader reconstructs.
   */
  updateScope(scope: ScopeRecord): void {
    this.run("UPDATE scopes SET name = ?, policy_json = ? WHERE id = ?", [
      scope.name,
      canonicalize(scope),
      scope.id,
    ]);
  }

  insertPrincipal(principal: PrincipalRecord): void {
    this.run(
      `INSERT OR REPLACE INTO principals
       (principal_id, kind, public_key_pem, private_key_pem, key_id, machine_id, owner_principal_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        principal.principalId,
        principal.kind,
        principal.publicKeyPem,
        principal.privateKeyPem,
        principal.keyId,
        principal.machineId ?? null,
        principal.ownerPrincipalId ?? null,
        principal.createdAt,
      ],
    );
  }

  getPrincipal(principalId: string): PrincipalRecord | undefined {
    const row = this.get<{
      principal_id: string;
      kind: string;
      public_key_pem: string;
      private_key_pem: string;
      key_id: string;
      machine_id: string | null;
      owner_principal_id: string | null;
      created_at: number;
    }>("SELECT * FROM principals WHERE principal_id = ?", [principalId]);
    if (!row) return undefined;
    return {
      principalId: row.principal_id,
      kind: row.kind as PrincipalRecord["kind"],
      publicKeyPem: row.public_key_pem,
      privateKeyPem: row.private_key_pem,
      keyId: row.key_id,
      ...(row.machine_id ? { machineId: row.machine_id } : {}),
      ...(row.owner_principal_id ? { ownerPrincipalId: row.owner_principal_id } : {}),
      createdAt: row.created_at,
    };
  }

  listPrincipals(): PrincipalRecord[] {
    return this.all<{ principal_id: string }>(
      "SELECT principal_id FROM principals ORDER BY principal_id",
    )
      .map((row) => this.getPrincipal(row.principal_id))
      .filter((row): row is PrincipalRecord => Boolean(row));
  }

  /** Resolve the accountable human/owner principal (Sybil resistance). */
  resolveOwnerPrincipal(principal: PrincipalKeypair | PrincipalRecord): string {
    return principal.ownerPrincipalId ?? principal.principalId;
  }

  // ---- audit chain ----

  lastAudit(): AuditEntry | undefined {
    const row = this.get<{
      seq: number;
      scope_id: string;
      entry_type: string;
      target_id: string | null;
      payload_hash: string;
      prev_hash: string;
      entry_hash: string;
      signature: string;
      signed_by: string;
      created_at: number;
      metadata_json: string | null;
    }>("SELECT * FROM audit_log ORDER BY seq DESC LIMIT 1");
    if (!row) return undefined;
    return {
      seq: row.seq,
      scopeId: row.scope_id,
      entryType: row.entry_type as AuditEntryType,
      ...(row.target_id ? { targetId: row.target_id } : {}),
      payloadHash: row.payload_hash,
      prevHash: row.prev_hash,
      entryHash: row.entry_hash,
      signature: row.signature,
      signedBy: row.signed_by,
      createdAt: row.created_at,
      ...(row.metadata_json
        ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> }
        : {}),
    };
  }

  appendAudit(signer: PrincipalKeypair, input: AuditInput): AuditEntry {
    const previousGlobal = this.lastAudit();
    const scopePrevious = this.get<{ entry_hash: string }>(
      "SELECT entry_hash FROM audit_log WHERE scope_id = ? ORDER BY seq DESC LIMIT 1",
      [input.scopeId],
    );
    const prevHash = scopePrevious?.entry_hash ?? ZERO_HASH;
    const createdAt = input.createdAt ?? this.now();
    const nextSeq = (previousGlobal?.seq ?? 0) + 1;
    const body = {
      seq: nextSeq,
      scopeId: input.scopeId,
      entryType: input.entryType,
      targetId: input.targetId ?? null,
      payloadHash: input.payloadHash,
      prevHash,
      signedBy: signer.principalId,
      createdAt,
    };
    const entryHash = sha256Hex(canonicalize(body));
    const signature = signPayload(entryHash, signer.privateKeyPem);
    this.run(
      `INSERT INTO audit_log
       (scope_id, entry_type, target_id, payload_hash, prev_hash, entry_hash, signature, signed_by, created_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.scopeId,
        input.entryType,
        input.targetId ?? null,
        input.payloadHash,
        prevHash,
        entryHash,
        signature,
        signer.principalId,
        createdAt,
        input.metadata ? JSON.stringify(input.metadata) : null,
      ],
    );
    // Zero-syscall operational telemetry (doc 08 §12.1): the counters move only
    // after the row landed, so a failed append never inflates the rate.
    this.auditWrites += 1;
    if (isCorrectionAudit(input)) this.auditCorrections += 1;
    return {
      seq: nextSeq,
      scopeId: input.scopeId,
      entryType: input.entryType,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      payloadHash: input.payloadHash,
      prevHash,
      entryHash,
      signature,
      signedBy: signer.principalId,
      createdAt,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
  }

  /**
   * The zero-syscall operational counters of this gateway.
   *
   * Reads two in-process integers — no SQL, no syscall, no schema — so
   * `GET /health` can report `corrections_per_100_writes` on every probe
   * without moving the store watermark contract (`health-perf.test.ts`).
   */
  operationalCounters(): GatewayOperationalCounters {
    const writes = this.auditWrites;
    const corrections = this.auditCorrections;
    return {
      writes,
      corrections,
      correctionsPer100Writes:
        writes > 0 ? Math.round((corrections / writes) * 10_000) / 100 : 0,
    };
  }

  auditEntries(scopeId?: string): AuditEntry[] {
    const rows = scopeId
      ? this.all<Record<string, unknown>>(
          "SELECT * FROM audit_log WHERE scope_id = ? ORDER BY seq ASC",
          [scopeId],
        )
      : this.all<Record<string, unknown>>("SELECT * FROM audit_log ORDER BY seq ASC");
    return rows.map((row) => ({
      seq: Number(row.seq),
      scopeId: String(row.scope_id),
      entryType: String(row.entry_type) as AuditEntryType,
      ...(row.target_id ? { targetId: String(row.target_id) } : {}),
      payloadHash: String(row.payload_hash),
      prevHash: String(row.prev_hash),
      entryHash: String(row.entry_hash),
      signature: String(row.signature),
      signedBy: String(row.signed_by),
      createdAt: Number(row.created_at),
      ...(row.metadata_json
        ? { metadata: JSON.parse(String(row.metadata_json)) as Record<string, unknown> }
        : {}),
    }));
  }

  // ---- tombstones ----

  insertTombstone(signer: PrincipalKeypair, input: TombstoneInput): TombstoneRecord {
    const createdAt = input.createdAt ?? this.now();
    const valueHash =
      input.valueHash ?? normalizeValueKey(input.valueText ?? input.targetId ?? "");
    const existing = this.get<{ seq: number; id: string }>(
      "SELECT seq, id FROM tombstones WHERE scope_id = ? AND value_hash = ?",
      [input.scopeId, valueHash],
    );
    const maxRow = this.get<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM tombstones WHERE scope_id = ?",
      [input.scopeId],
    );
    const requestedSeq = (maxRow?.seq ?? 0) + 1;
    const seq = existing ? Math.max(existing.seq + 1, requestedSeq) : requestedSeq;
    const id =
      existing?.id ??
      `ts_${sha256Hex(`${input.scopeId}:${valueHash}:${seq}`).slice(0, 24)}`;
    const body = {
      id,
      scopeId: input.scopeId,
      valueHash,
      targetId: input.targetId ?? null,
      reason: input.reason,
      signedBy: signer.principalId,
      createdAt,
      seq,
    };
    const signature = signPayload(canonicalize(body), signer.privateKeyPem);
    this.run(
      `INSERT INTO tombstones (id, scope_id, value_hash, target_id, reason, signed_by, signature, created_at, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, value_hash) DO UPDATE SET
         target_id = excluded.target_id,
         reason = excluded.reason,
         signed_by = excluded.signed_by,
         signature = excluded.signature,
         created_at = excluded.created_at,
         seq = excluded.seq`,
      [
        id,
        input.scopeId,
        valueHash,
        input.targetId ?? null,
        input.reason,
        signer.principalId,
        signature,
        createdAt,
        seq,
      ],
    );
    return {
      id,
      scopeId: input.scopeId,
      valueHash,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      reason: input.reason,
      signedBy: signer.principalId,
      signature,
      createdAt,
      seq,
    };
  }

  findTombstone(scopeId: string, valueHash: string): TombstoneRecord | undefined {
    const row = this.get<{
      id: string;
      scope_id: string;
      value_hash: string;
      target_id: string | null;
      reason: string;
      signed_by: string;
      signature: string;
      created_at: number;
      seq: number;
    }>("SELECT * FROM tombstones WHERE scope_id = ? AND value_hash = ?", [scopeId, valueHash]);
    if (!row) return undefined;
    return {
      id: row.id,
      scopeId: row.scope_id,
      valueHash: row.value_hash,
      ...(row.target_id ? { targetId: row.target_id } : {}),
      reason: row.reason,
      signedBy: row.signed_by,
      signature: row.signature,
      createdAt: row.created_at,
      seq: row.seq,
    };
  }

  tombstoneForValue(scopeId: string, value: string): TombstoneRecord | undefined {
    return this.findTombstone(scopeId, normalizeValueKey(value));
  }

  /**
   * Finds a tombstone that explicitly targets one record id. `forget()`
   * writes `target_id` alongside the value key, so an archived row must check
   * both before it is ever reactivated (OB-09).
   */
  tombstoneForTarget(scopeId: string, targetId: string): TombstoneRecord | undefined {
    const row = this.get<{ value_hash: string }>(
      "SELECT value_hash FROM tombstones WHERE scope_id = ? AND target_id = ? ORDER BY seq DESC LIMIT 1",
      [scopeId, targetId],
    );
    return row ? this.findTombstone(scopeId, row.value_hash) : undefined;
  }

  listTombstones(scopeId: string): TombstoneRecord[] {
    return this.all<{
      id: string;
      scope_id: string;
      value_hash: string;
      target_id: string | null;
      reason: string;
      signed_by: string;
      signature: string;
      created_at: number;
      seq: number;
    }>("SELECT * FROM tombstones WHERE scope_id = ? ORDER BY seq ASC", [scopeId]).map((row) => ({
      id: row.id,
      scopeId: row.scope_id,
      valueHash: row.value_hash,
      ...(row.target_id ? { targetId: row.target_id } : {}),
      reason: row.reason,
      signedBy: row.signed_by,
      signature: row.signature,
      createdAt: row.created_at,
      seq: row.seq,
    }));
  }

  upsertImportedTombstone(record: TombstoneRecord): boolean {
    const existing = this.get<{ seq: number }>(
      "SELECT seq FROM tombstones WHERE scope_id = ? AND value_hash = ?",
      [record.scopeId, record.valueHash],
    );
    if (existing && existing.seq >= record.seq) return false;
    this.run(
      `INSERT INTO tombstones (id, scope_id, value_hash, target_id, reason, signed_by, signature, created_at, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, value_hash) DO UPDATE SET
         id = excluded.id, target_id = excluded.target_id, reason = excluded.reason,
         signed_by = excluded.signed_by, signature = excluded.signature,
         created_at = excluded.created_at, seq = excluded.seq`,
      [
        record.id,
        record.scopeId,
        record.valueHash,
        record.targetId ?? null,
        record.reason,
        record.signedBy,
        record.signature,
        record.createdAt,
        record.seq,
      ],
    );
    return true;
  }

  // ---- evidence / beliefs / vectors / fts ----

  nextSeq(table: "evidence" | "beliefs", scopeId: string): number {
    const row = this.get<{ seq: number | null }>(
      `SELECT MAX(seq) AS seq FROM ${table} WHERE scope_id = ?`,
      [scopeId],
    );
    return (row?.seq ?? 0) + 1;
  }

  insertEvidence(record: EvidenceRecord, ftsContent: string, persistMedia = true): void {
    const searchableContent = multilingualFtsContent(ftsContent);
    this.runWithVectorEvent(
      `INSERT INTO evidence
       (id, scope_id, content_hash, content, source_uri, source_class, recorded_by, asserted_by,
        retrieved_at, valid_at, recorded_at, expired_at, status, integrity, embedder_id, dim,
        crypto_shred, key_id, signature, seq, metadata_json, media_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.scopeId,
        record.contentHash,
        record.content,
        record.sourceUri ?? null,
        record.sourceClass,
        record.recordedBy,
        record.assertedBy,
        record.retrievedAt,
        record.validAt ?? null,
        record.recordedAt,
        record.expiredAt ?? null,
        record.status,
        record.integrity,
        record.embedderId,
        record.dim,
        record.cryptoShred,
        record.keyId ?? null,
        record.signature,
        record.seq,
        record.metadata ? JSON.stringify(record.metadata) : null,
        persistMedia && record.media ? JSON.stringify(record.media) : null,
      ],
    );
    this.insertEvidenceFts(record.id, record.scopeId, searchableContent, { isNew: true });
  }

  insertEvidenceFts(
    evidenceId: string,
    scopeId: string,
    searchableContent: string,
    options?: { isNew?: boolean },
  ): void {
    this.runWithFtsEvent(
      "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?, ?, ?)",
      [evidenceId, scopeId, searchableContent],
      (res) => ({
        table: "evidence_fts",
        kind: "upsert",
        scopeId,
        id: evidenceId,
        content: searchableContent,
        rowid: Number(res.lastInsertRowid),
        ...(options?.isNew ? { isNew: true } : {}),
      }),
    );
  }

  setEvidenceRetracted(evidenceId: string, expiredAt: number): void {
    this.withVectorLogTx(() => {
      const meta =
        this.get<{ scope_id: string; embedder_id: string; dim: number | bigint; owner_type: string }>(
          "SELECT scope_id, embedder_id, dim, owner_type FROM vectors WHERE owner_id = ?",
          [evidenceId],
        ) ??
        this.get<{ scope_id: string; embedder_id: string; dim: number | bigint }>(
          "SELECT scope_id, embedder_id, dim FROM evidence WHERE id = ?",
          [evidenceId],
        );
      const res = this.runWithVectorEvent(
        "UPDATE evidence SET status = 'retracted', expired_at = ? WHERE id = ?",
        [expiredAt, evidenceId],
        () => ({ kind: "remove", ownerId: evidenceId }),
      );
      if (res.changes > 0 && meta?.scope_id) {
        this.vectorCoveragePendingScopes.add(meta.scope_id);
        this.appendVectorChangeLog({
          scopeId: meta.scope_id,
          embedderId: meta.embedder_id ?? "",
          dim: Number(meta.dim ?? 0),
          op: "retract",
          targetId: evidenceId,
          targetKind: "evidence",
          coverage: "row",
        });
      }
    });
  }

  /**
   * Parks one evidence row: it stops being a recall/index/listing candidate
   * but stays a valid citation anchor. Never touches `expired_at` or `content`
   * — archive is not deletion, and a later `setEvidenceActive()` restores the
   * exact row without re-ingesting.
   */
  setEvidenceArchived(evidenceId: string): void {
    this.withVectorLogTx(() => {
      const meta =
        this.get<{ scope_id: string; embedder_id: string; dim: number | bigint }>(
          "SELECT scope_id, embedder_id, dim FROM vectors WHERE owner_id = ?",
          [evidenceId],
        ) ??
        this.get<{ scope_id: string; embedder_id: string; dim: number | bigint }>(
          "SELECT scope_id, embedder_id, dim FROM evidence WHERE id = ?",
          [evidenceId],
        );
      const res = this.runWithVectorEvent(
        "UPDATE evidence SET status = 'archived' WHERE id = ?",
        [evidenceId],
        () => ({ kind: "remove", ownerId: evidenceId }),
      );
      if (res.changes > 0 && meta?.scope_id) {
        this.vectorCoveragePendingScopes.add(meta.scope_id);
        this.appendVectorChangeLog({
          scopeId: meta.scope_id,
          embedderId: meta.embedder_id ?? "",
          dim: Number(meta.dim ?? 0),
          op: "retract",
          targetId: evidenceId,
          targetKind: "evidence",
          coverage: "row",
        });
      }
    });
  }

  /** Restores an archived row. A retracted row is never resurrected here. */
  setEvidenceActive(evidenceId: string): void {
    this.runWithVectorEvent(
      "UPDATE evidence SET status = 'active' WHERE id = ? AND status = 'archived'",
      [evidenceId],
    );
  }

  wipeEvidencePayload(
    evidenceId: string,
    descriptor?: { mimeType: string; sha256: string } | null,
  ): void {
    // Preserve ONLY the minimal already-signed non-payload media descriptor
    // `{ mimeType, sha256 }` (the exact fields bound by `mediaSigningBody`),
    // so verifyAuditChain() can still verify the original evidence signature
    // after crypto-shredding without keeping any payload, caption or URI.
    let preserved: { mimeType: string; sha256: string } | null | undefined = descriptor;
    if (preserved === undefined) {
      const row = this.get<{ media_json: string | null }>(
        "SELECT media_json FROM evidence WHERE id = ?",
        [evidenceId],
      );
      if (row?.media_json) {
        try {
          const parsed = JSON.parse(row.media_json) as {
            mimeType?: unknown;
            sha256?: unknown;
            dataBase64?: unknown;
            uri?: unknown;
            caption?: unknown;
          };
          if (typeof parsed.mimeType === "string" && parsed.mimeType.length > 0) {
            const digest =
              typeof parsed.sha256 === "string" && parsed.sha256.length > 0
                ? parsed.sha256
                : sha256Hex(
                    `${parsed.mimeType}:${
                      typeof parsed.dataBase64 === "string"
                        ? parsed.dataBase64
                        : typeof parsed.uri === "string"
                          ? parsed.uri
                          : typeof parsed.caption === "string"
                            ? parsed.caption
                            : ""
                    }`,
                  );
            preserved = { mimeType: parsed.mimeType, sha256: digest };
          } else {
            preserved = null;
          }
        } catch {
          preserved = null;
        }
      } else {
        preserved = null;
      }
    }
    const mediaJson = preserved ? JSON.stringify(preserved) : null;
    this.runWithVectorEvent(
      "UPDATE evidence SET content = NULL, media_json = ?, metadata_json = NULL, expired_at = COALESCE(expired_at, ?) WHERE id = ?",
      [mediaJson, this.now(), evidenceId],
    );
    this.run("DELETE FROM encryption_keys WHERE evidence_id = ?", [evidenceId]);
  }

  deleteEvidenceFts(evidenceId: string, scopeId?: string): void {
    this.runWithFtsEvent(
      "DELETE FROM evidence_fts WHERE id = ?",
      [evidenceId],
      () => ({
        table: "evidence_fts",
        kind: "delete",
        id: evidenceId,
        ...(scopeId !== undefined ? { scopeId } : {}),
      }),
    );
  }

  insertBelief(record: BeliefRecord): void {
    this.runWithVectorEvent(
      `INSERT INTO beliefs
       (id, scope_id, kind, claim_key, content, content_hash, normalized_content, normalized_claim,
        integrity, standing, author_principal_id, owner_principal_id, builder_model, builder_endpoint,
        valid_at, invalid_at, recorded_at, expired_at, superseded_by, payload_hash, signature, seq,
        signed_invalid_at, signed_invalid_at_set, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.scopeId,
        record.kind,
        record.claimKey,
        record.content,
        record.contentHash,
        record.normalizedContent,
        record.normalizedClaim,
        record.integrity,
        record.standing,
        record.authorPrincipalId,
        record.ownerPrincipalId,
        record.builderModel ?? null,
        record.builderEndpoint ?? null,
        record.validAt ?? null,
        record.invalidAt ?? null,
        record.recordedAt,
        record.expiredAt ?? null,
        record.supersededBy ?? null,
        record.payloadHash,
        record.signature,
        record.seq,
        record.invalidAt ?? null,
        1,
        record.metadata ? JSON.stringify(record.metadata) : null,
      ],
    );
    const ftsContent = multilingualFtsContent(beliefFtsText(record.claimKey, record.content));
    this.insertBeliefFts(record.id, record.scopeId, ftsContent, { isNew: true });
  }

  insertBeliefFts(
    beliefId: string,
    scopeId: string,
    searchableContent: string,
    options?: { isNew?: boolean },
  ): void {
    this.runWithFtsEvent(
      "INSERT INTO belief_fts (id, scope_id, content) VALUES (?, ?, ?)",
      [beliefId, scopeId, searchableContent],
      (res) => ({
        table: "belief_fts",
        kind: "upsert",
        scopeId,
        id: beliefId,
        content: searchableContent,
        rowid: Number(res.lastInsertRowid),
        ...(options?.isNew ? { isNew: true } : {}),
      }),
    );
  }

  updateBelief(
    beliefId: string,
    patch: Partial<
      Pick<
        BeliefRecord,
        "standing" | "invalidAt" | "expiredAt" | "supersededBy" | "integrity"
      >
    >,
  ): void {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.standing !== undefined) {
      sets.push("standing = ?");
      params.push(patch.standing);
    }
    if (patch.invalidAt !== undefined) {
      sets.push("invalid_at = ?");
      params.push(patch.invalidAt);
    }
    if (patch.expiredAt !== undefined) {
      sets.push("expired_at = ?");
      params.push(patch.expiredAt);
    }
    if (patch.supersededBy !== undefined) {
      sets.push("superseded_by = ?");
      params.push(patch.supersededBy);
    }
    if (patch.integrity !== undefined) {
      sets.push("integrity = ?");
      params.push(patch.integrity);
    }
    if (sets.length === 0) return;
    params.push(beliefId);
    const retireVector =
      patch.standing === "retracted" ||
      patch.standing === "superseded" ||
      (patch.expiredAt !== undefined && patch.expiredAt !== null);
    if (retireVector) {
      this.withVectorLogTx(() => {
        const meta =
          this.get<{ scope_id: string; embedder_id: string; dim: number | bigint }>(
            "SELECT scope_id, embedder_id, dim FROM vectors WHERE owner_id = ?",
            [beliefId],
          ) ??
          this.get<{ scope_id: string }>("SELECT scope_id FROM beliefs WHERE id = ?", [beliefId]);
        this.runWithVectorEvent(
          `UPDATE beliefs SET ${sets.join(", ")} WHERE id = ?`,
          params,
          () => ({ kind: "remove", ownerId: beliefId }),
        );
        if (meta?.scope_id) {
          this.vectorCoveragePendingScopes.add(meta.scope_id);
          this.appendVectorChangeLog({
            scopeId: meta.scope_id,
            embedderId:
              (meta as { embedder_id?: string }).embedder_id ?? "",
            dim: Number((meta as { dim?: number | bigint }).dim ?? 0),
            op: "retract",
            targetId: beliefId,
            targetKind: "belief",
            coverage: "row",
          });
        }
      });
      return;
    }
    this.runWithVectorEvent(
      `UPDATE beliefs SET ${sets.join(", ")} WHERE id = ?`,
      params,
      undefined,
    );
  }

  deleteBeliefFts(beliefId: string, scopeId?: string): void {
    this.runWithFtsEvent(
      "DELETE FROM belief_fts WHERE id = ?",
      [beliefId],
      () => ({
        table: "belief_fts",
        kind: "delete",
        id: beliefId,
        ...(scopeId !== undefined ? { scopeId } : {}),
      }),
    );
  }

  insertVector(input: VectorInput): void {
    this.withVectorLogTx(() => {
      this.runWithVectorEvent(
        `INSERT OR REPLACE INTO vectors
         (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.ownerId,
          input.ownerType,
          input.scopeId,
          input.embedderId,
          input.dim,
          input.binary,
          input.int8,
          input.float,
        ],
        () => ({
          kind: "upsert",
          row: {
            ownerId: input.ownerId,
            ownerType: input.ownerType,
            scopeId: input.scopeId,
            embedderId: input.embedderId,
            dim: input.dim,
            binary: bytesToUint32(input.binary),
            int8: input.int8,
          },
        }),
      );
      this.vectorCoveragePendingScopes.add(input.scopeId);
      this.appendVectorChangeLog({
        scopeId: input.scopeId,
        embedderId: input.embedderId,
        dim: input.dim,
        op: "upsert",
        targetId: input.ownerId,
        targetKind: input.ownerType,
        coverage: "row",
      });
    });
  }

  deleteVector(ownerId: string): void {
    this.withVectorLogTx(() => {
      const meta = this.get<{
        owner_type: string;
        scope_id: string;
        embedder_id: string;
        dim: number | bigint;
      }>(
        "SELECT owner_type, scope_id, embedder_id, dim FROM vectors WHERE owner_id = ?",
        [ownerId],
      );
      this.runWithVectorEvent(
        "DELETE FROM vectors WHERE owner_id = ?",
        [ownerId],
        () => ({ kind: "remove", ownerId }),
      );
      if (meta) {
        this.vectorCoveragePendingScopes.add(meta.scope_id);
        this.appendVectorChangeLog({
          scopeId: meta.scope_id,
          embedderId: meta.embedder_id,
          dim: Number(meta.dim ?? 0),
          op: "delete",
          targetId: ownerId,
          targetKind: meta.owner_type === "belief" ? "belief" : "evidence",
          coverage: "row",
        });
      }
    });
  }

  clearIndexes(scopeId?: string): void {
    this.withVectorLogTx(() => {
      if (scopeId) {
        const stamps = this.all<{
          embedder_id: string;
          dim: number | bigint;
        }>(
          "SELECT DISTINCT embedder_id, dim FROM vectors WHERE scope_id = ?",
          [scopeId],
        );
        this.runWithFtsEvent("DELETE FROM evidence_fts WHERE scope_id = ?", [scopeId], () => ({
          table: "evidence_fts",
          kind: "clear",
          scopeId,
        }));
        this.runWithFtsEvent("DELETE FROM belief_fts WHERE scope_id = ?", [scopeId], () => ({
          table: "belief_fts",
          kind: "clear",
          scopeId,
        }));
        this.runWithVectorEvent(
          "DELETE FROM vectors WHERE scope_id = ?",
          [scopeId],
          () => ({ kind: "clear", scopeId }),
        );
        // The degree cache is derived from `relations`; a rebuild drops it and
        // the next `queryGraphCore` repopulates it lazily.
        this.run("DELETE FROM entity_degrees WHERE scope_id = ?", [scopeId]);
        this.deleteAutoEntityLinksForScope(scopeId);
        const primary = stamps[0];
        this.vectorCoveragePendingScopes.add(scopeId);
        this.appendVectorChangeLog({
          scopeId,
          embedderId: primary?.embedder_id ?? "",
          dim: Number(primary?.dim ?? 0),
          op: "rebuild",
          targetId: scopeId,
          targetKind: "scope",
          coverage: "scope",
          newGeneration: true,
        });
      } else {
        const scopes = this.all<{ scope_id: string }>(
          "SELECT DISTINCT scope_id FROM vectors",
        ).map((row) => row.scope_id);
        this.runWithFtsEvent("DELETE FROM evidence_fts", [], () => ({
          table: "evidence_fts",
          kind: "clear",
        }));
        this.runWithFtsEvent("DELETE FROM belief_fts", [], () => ({
          table: "belief_fts",
          kind: "clear",
        }));
        this.runWithVectorEvent("DELETE FROM vectors", [], () => ({ kind: "clear" }));
        this.run("DELETE FROM auto_entity_links");
        this.run("DELETE FROM auto_entity_stats");
        this.run("DELETE FROM entity_degrees");
        this.vectorCoverageClearAll = true;
        for (const touched of scopes) {
          this.appendVectorChangeLog({
            scopeId: touched,
            embedderId: "",
            dim: 0,
            op: "rebuild",
            targetId: touched,
            targetKind: "scope",
            coverage: "global",
            newGeneration: true,
          });
        }
      }
    });
  }

  insertDerivation(edge: DerivationEdge): void {
    // A repeated idempotent replay of the same parent must never promote an
    // original creation edge to "attached": the signed payload preimage has to
    // stay exactly what the author signed. `MIN` keeps an existing 0 sticky.
    this.run(
      `INSERT INTO derivations
       (child_id, parent_type, parent_id, edge_strength, scope_id, created_at, attached_after_sign)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(child_id, parent_id) DO UPDATE SET
         attached_after_sign = MIN(derivations.attached_after_sign, excluded.attached_after_sign)`,
      [
        edge.childId,
        edge.parentType,
        edge.parentId,
        edge.edgeStrength,
        edge.scopeId,
        edge.createdAt,
        edge.attachedAfterSign ? 1 : 0,
      ],
    );
  }

  deleteDerivationsByChild(childId: string): void {
    this.run("DELETE FROM derivations WHERE child_id = ?", [childId]);
  }

  upsertEntity(entity: EntityNode): EntityNode {
    const existing = this.get<{ id: string }>(
      "SELECT id FROM entities WHERE scope_id = ? AND normalized_name = ? AND COALESCE(kind, '') = ?",
      [entity.scopeId, entity.normalizedName, entity.kind ?? ""],
    );
    if (existing) {
      return { ...entity, id: existing.id };
    }
    this.run(
      `INSERT INTO entities (id, scope_id, name, normalized_name, kind, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        entity.id,
        entity.scopeId,
        entity.name,
        entity.normalizedName,
        entity.kind ?? null,
        entity.createdAt,
        entity.createdBy,
      ],
    );
    return entity;
  }

  insertEntityLink(link: EntityLink): void {
    this.run(
      `INSERT OR IGNORE INTO entity_links
       (id, scope_id, subject_type, subject_id, entity_id, relation, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [link.id, link.scopeId, link.subjectType, link.subjectId, link.entityId, link.relation, link.createdAt],
    );
  }

  deleteEntityLinksBySubject(scopeId: string, subjectType: string, subjectId: string): void {
    this.run(
      "DELETE FROM entity_links WHERE scope_id = ? AND subject_type = ? AND subject_id = ?",
      [scopeId, subjectType, subjectId],
    );
  }

  /**
   * Writes the auto-extracted entity mentions for one owner (an evidence id).
   *
   * Called from inside the caller's write transaction; the statement is cached
   * by the database wrapper, so N mentions cost N prepared binds and no SQL
   * parsing. `owner_id` is the only deletion key, which is what makes
   * `forget()` exact for derived links.
   */
  insertAutoEntityLinks(
    scopeId: string,
    ownerId: string,
    mentions: readonly AutoEntityMention[],
  ): void {
    if (mentions.length === 0) return;
    const insertLink = this.db.prepare(
      `INSERT INTO auto_entity_links
       (scope_id, normalized_name, display_name, owner_id, weight, is_title)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, normalized_name, owner_id) DO UPDATE SET
         display_name = excluded.display_name,
         weight = excluded.weight,
         is_title = excluded.is_title`,
    );
    // Document frequency is maintained incrementally so recall never runs a
    // COUNT over a hub name's full posting list (which is what made a
    // 5,183-document scope pay ~50 ms per query).
    const bumpStat = this.db.prepare(
      `INSERT INTO auto_entity_stats (scope_id, normalized_name, doc_freq)
       VALUES (?, ?, 1)
       ON CONFLICT(scope_id, normalized_name) DO UPDATE SET doc_freq = doc_freq + 1`,
    );
    const existing = this.db.prepare(
      "SELECT 1 AS present FROM auto_entity_links WHERE scope_id = ? AND normalized_name = ? AND owner_id = ?",
    );
    for (const mention of mentions) {
      if (mention.normalizedName.length < 2) continue;
      const isNew = !existing.get(scopeId, mention.normalizedName, ownerId);
      insertLink.run(
        scopeId,
        mention.normalizedName,
        mention.displayName,
        ownerId,
        Number.isFinite(mention.weight) ? mention.weight : 1,
        mention.isTitle ? 1 : 0,
      );
      if (isNew) bumpStat.run(scopeId, mention.normalizedName);
    }
  }

  /** Removes every derived entity link owned by one evidence / belief id. */
  deleteAutoEntityLinksForOwner(ownerId: string): void {
    const names = this.all<{ scope_id: string; normalized_name: string }>(
      "SELECT scope_id, normalized_name FROM auto_entity_links WHERE owner_id = ?",
      [ownerId],
    );
    const decrement = this.db.prepare(
      "UPDATE auto_entity_stats SET doc_freq = doc_freq - 1 WHERE scope_id = ? AND normalized_name = ?",
    );
    const drop = this.db.prepare(
      "DELETE FROM auto_entity_stats WHERE scope_id = ? AND normalized_name = ? AND doc_freq <= 0",
    );
    for (const row of names) {
      decrement.run(row.scope_id, row.normalized_name);
      drop.run(row.scope_id, row.normalized_name);
    }
    this.run("DELETE FROM auto_entity_links WHERE owner_id = ?", [ownerId]);
  }

  /** Drops every derived entity link of a scope (used by index rebuilds). */
  deleteAutoEntityLinksForScope(scopeId: string): void {
    this.run("DELETE FROM auto_entity_links WHERE scope_id = ?", [scopeId]);
    this.run("DELETE FROM auto_entity_stats WHERE scope_id = ?", [scopeId]);
  }

  insertRelation(relation: RelationEdge): void {
    const result = this.run(
      `INSERT OR IGNORE INTO relations
       (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        relation.id,
        relation.scopeId,
        relation.fromEntityId,
        relation.toEntityId,
        relation.predicate,
        relation.beliefId ?? null,
        relation.weight ?? 1,
        relation.createdAt,
      ],
    );
    // `INSERT OR IGNORE` can be a no-op on a UNIQUE(scope, from, to, predicate)
    // collision; the degree cache must only move when a row was really written.
    if (Number(result.changes) > 0) {
      this.adjustEntityDegrees(relation.scopeId, [
        { entityId: relation.fromEntityId, delta: 1 },
        { entityId: relation.toEntityId, delta: 1 },
      ]);
    }
  }

  deleteRelationsByBelief(beliefId: string): void {
    const doomed = this.all<{ scope_id: string; from_entity_id: string; to_entity_id: string }>(
      "SELECT scope_id, from_entity_id, to_entity_id FROM relations WHERE belief_id = ?",
      [beliefId],
    );
    this.run("DELETE FROM relations WHERE belief_id = ?", [beliefId]);
    if (doomed.length === 0) return;
    const deltasByScope = new Map<string, Array<{ entityId: string; delta: number }>>();
    for (const row of doomed) {
      let deltas = deltasByScope.get(row.scope_id);
      if (!deltas) {
        deltas = [];
        deltasByScope.set(row.scope_id, deltas);
      }
      deltas.push({ entityId: row.from_entity_id, delta: -1 });
      deltas.push({ entityId: row.to_entity_id, delta: -1 });
    }
    for (const [scopeId, deltas] of deltasByScope) this.adjustEntityDegrees(scopeId, deltas);
  }

  // ---- entity degrees (Wave 31 large-graph cache) ----

  /**
   * Atomically applies incidence-degree deltas to `entity_degrees`.
   *
   * Positive deltas upsert; a row whose degree drops to `<= 0` is deleted, so
   * the cache only ever holds connected entities (an absent row means degree
   * 0). The update runs inside a transaction, so a relation insert and its two
   * degree bumps are one atomic unit.
   */
  adjustEntityDegrees(
    scopeId: string,
    deltas: ReadonlyArray<{ entityId: string; delta: number }>,
  ): void {
    if (deltas.length === 0) return;
    this.transaction(() => {
      const upsert = this.db.prepare(
        `INSERT INTO entity_degrees (scope_id, entity_id, degree) VALUES (?, ?, ?)
         ON CONFLICT(scope_id, entity_id) DO UPDATE SET degree = degree + excluded.degree`,
      );
      const drop = this.db.prepare(
        "DELETE FROM entity_degrees WHERE scope_id = ? AND entity_id = ? AND degree <= 0",
      );
      for (const entry of deltas) {
        if (!Number.isFinite(entry.delta) || entry.delta === 0) continue;
        upsert.run(scopeId, entry.entityId, Math.trunc(entry.delta));
        if (entry.delta < 0) drop.run(scopeId, entry.entityId);
      }
    });
  }

  /**
   * Rebuilds the `entity_degrees` cache for one scope from `relations` in a
   * single `INSERT ... SELECT`: one `UNION ALL` incidence pass (`from` + `to`,
   * so a self-loop counts twice) grouped per entity. Used by the lazy
   * population, by the enricher after bulk promotion, and by the enricher
   * worker after an entity merge. Returns the number of cached entities.
   */
  recomputeScopeDegrees(scopeId: string): number {
    return this.transaction(() => {
      this.run("DELETE FROM entity_degrees WHERE scope_id = ?", [scopeId]);
      const result = this.run(
        `INSERT INTO entity_degrees (scope_id, entity_id, degree)
         SELECT scope_id, entity_id, COUNT(*) AS degree FROM (
           SELECT scope_id, from_entity_id AS entity_id FROM relations WHERE scope_id = ?
           UNION ALL
           SELECT scope_id, to_entity_id AS entity_id FROM relations WHERE scope_id = ?
         )
         GROUP BY entity_id`,
        [scopeId, scopeId],
      );
      return Number(result.changes);
    });
  }

  /** True when `entity_degrees` already holds at least one row for the scope (O(1) probe). */
  hasEntityDegrees(scopeId: string): boolean {
    const row = this.get<{ present: number }>(
      "SELECT 1 AS present FROM entity_degrees WHERE scope_id = ? LIMIT 1",
      [scopeId],
    );
    return Boolean(row);
  }

  // ---- coordination ----

  insertWorkOrder(order: WorkOrder): void {
    this.run(
      `INSERT INTO work_orders
       (id, scope_id, kind, operation_json, status, created_by, created_at,
        lease_owner, lease_expires_at, result_json, updated_at,
        input_revision, effect_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        order.id,
        order.scopeId,
        order.kind,
        JSON.stringify(order.operation),
        order.status,
        order.createdBy,
        order.createdAt,
        order.leaseOwner ?? null,
        order.leaseExpiresAt ?? null,
        order.result ? JSON.stringify(order.result) : null,
        order.updatedAt,
        order.inputRevision ?? null,
        order.effectKey ?? null,
      ],
    );
  }

  tryClaimWorkOrder(
    workOrderId: string,
    scopeId: string,
    leaseOwner: string,
    leaseExpiresAt: number,
    now: number,
  ): boolean {
    // Spec 27 §90 claim/reclaim fencing: one conditional UPDATE takes an
    // eligible open order (scheduled retry due) or reclaims an expired claimed
    // lease, advancing generation and attempt atomically while attempt < 3.
    // Migrated legacy claimed rows have attempt=1, so a reclaim yields
    // generation 1 / attempt 2; a fresh claim yields generation 1 / attempt 1.
    const result = this.run(
      `UPDATE work_orders
       SET status = 'claimed',
           lease_owner = ?,
           lease_expires_at = ?,
           updated_at = ?,
           generation = generation + 1,
           attempt = CASE
             WHEN status = 'claimed' AND attempt = 0 THEN 2
             ELSE attempt + 1
           END,
           next_eligible_at = 0,
           failure_code = NULL
       WHERE id = ? AND scope_id = ? AND attempt < 3
         AND (
           (status = 'open'
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
             AND (next_eligible_at IS NULL OR next_eligible_at <= ?))
           OR (status = 'claimed'
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= ?)
         )`,
      [leaseOwner, leaseExpiresAt, now, workOrderId, scopeId, now, now, now],
    );
    return result.changes === 1;
  }

  updateWorkOrderStatus(
    workOrderId: string,
    patch: {
      status: WorkOrderStatus;
      result?: Record<string, unknown>;
      updatedAt: number;
    },
  ): void {
    this.run(
      `UPDATE work_orders
       SET status = ?, result_json = ?, updated_at = ?
       WHERE id = ?`,
      [
        patch.status,
        patch.result ? JSON.stringify(patch.result) : null,
        patch.updatedAt,
        workOrderId,
      ],
    );
  }

  insertWatch(watch: WatchRecord): void {
    this.run(
      `INSERT INTO watches (id, scope_id, query, active, created_by, created_at, last_seen_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [watch.id, watch.scopeId, watch.query, watch.active, watch.createdBy, watch.createdAt, watch.lastSeenSeq],
    );
  }

  insertWatchEvent(delta: WatchDelta): void {
    this.run(
      `INSERT INTO watch_events (id, watch_id, scope_id, event_type, target_id, summary, seq, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `we_${sha256Hex(`${delta.watchId}:${delta.targetId}:${delta.seq}`).slice(0, 24)}`,
        delta.watchId,
        delta.scopeId,
        delta.eventType,
        delta.targetId,
        delta.summary,
        delta.seq,
        delta.createdAt,
      ],
    );
  }

  updateWatchLastSeen(watchId: string, seq: number): void {
    this.run("UPDATE watches SET last_seen_seq = ? WHERE id = ?", [seq, watchId]);
  }

  insertIntent(intent: IntentRecord): void {
    this.run(
      `INSERT INTO intents (id, scope_id, subject, content, created_by, created_at, expires_at, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        intent.id,
        intent.scopeId,
        intent.subject,
        intent.content,
        intent.createdBy,
        intent.createdAt,
        intent.expiresAt,
        intent.active,
      ],
    );
  }

  insertHandoff(handoff: HandoffRecord): void {
    this.run(
      `INSERT INTO handoffs (id, scope_id, from_principal, to_principal, belief_ids_json, note, created_at, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        handoff.id,
        handoff.scopeId,
        handoff.fromPrincipal,
        handoff.toPrincipal,
        JSON.stringify(handoff.beliefIds),
        handoff.note ?? null,
        handoff.createdAt,
        handoff.signature,
      ],
    );
  }

  setReplicaHead(scopeId: string, lastSeq: number, now: number): void {
    this.run(
      `INSERT INTO replica_heads (scope_id, last_seq, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(scope_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
      [scopeId, lastSeq, now],
    );
  }
}
