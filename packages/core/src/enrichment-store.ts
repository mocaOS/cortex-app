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
 * Wave 28 adds the additive proposition layer: sentence-level subject mentions,
 * semantic-gain edges between evidence chunks, evidence links, claim facets and
 * traversal traces. They are evidence-keyed rather than claim-keyed, so the
 * forget scrub deletes them outright when a retracted evidence id appears in
 * any of their endpoints, inside the same transaction as the claim trim.
 *
 * Wave 35 adds the rare cross-document join-key index (`join_key_mentions`),
 * the two new `evidence_links` kinds (`claim_algebra`, `join_key`) and the
 * additive readers the Track 35-4 bridge/context work consumes
 * (`listBridgeEntityIndex`, `listDeterministicContextTargets`,
 * `hasEvidenceContext`, `ensureDeterministicContext(s)`). The join-key index
 * follows the same atomic forget/rebuild rules as every other derived table.
 *
 * Everything here is additive and idempotent: `ensureEnrichmentSchema()` runs on
 * existing databases and only adds columns/tables that are missing.
 *
 * The vision layer (`vision-store.ts`) is additive in exactly the same way, and
 * `scrubEvidenceProvenance()` is where its deletion rule lives: a retracted
 * evidence row takes the `vision_images` rows it registered (as the parent
 * chunk or as the evidence its caption became) and drops a `vision_blobs` row
 * only once no remaining image row of the scope references that content hash.
 */

import { normalizeValueText, sha256Hex } from "./crypto.ts";
import { ensureCoreOpsIndexes, WriteGateway } from "./gateway.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";
import { VisionStore } from "./vision-store.ts";
import {
  ENRICHMENT_COUNT_EPOCH_TABLES,
  ensureScopeEpochTriggers,
  readScopeEpochTuple,
  registerScopeProjectionInvalidator,
} from "./scope-epochs.ts";
import {
  readScopeDocumentsCoverage,
  type ColdQuerySpec,
  type ScopeDocumentsCoverage,
} from "./graph-queries.ts";
import { isRetrievalStopword } from "./stopwords.ts";

const ENTITY_DESCRIPTION_LIMIT = 600;
const RELATION_DESCRIPTION_LIMIT = 600;
const MAX_ALIASES = 16;
const MAX_SOURCE_EVIDENCE_IDS = 200;
/**
 * Shortest normalized surface the bridge-entity index keeps (Wave 37, W37-1).
 * A two-character surface is a function word far more often than a name.
 */
const MIN_BRIDGE_SURFACE_CHARS = 3;
/**
 * Bare number words. A quantifier sentence ("two documents") leaves a mention
 * whose surface is the number word; live inspection of a Wave 35 snapshot found
 * `auto:two` (df = 5) indexed as a bridge. `one` already sits in the shared
 * retrieval stopword list; the rest are the same kind of non-name and stay local
 * so that list keeps its single review point for retrieval vocabulary. English
 * and German cardinals are both covered because the mention index is bilingual.
 */
const BRIDGE_NUMBER_WORDS: ReadonlySet<string> = new Set([
  // English
  "zero",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
  "hundred",
  "thousand",
  "million",
  "billion",
  "trillion",
  "dozen",
  // German
  "eins",
  "zwei",
  "drei",
  "vier",
  "fünf",
  "sechs",
  "sieben",
  "acht",
  "neun",
  "zehn",
  "elf",
  "zwölf",
  "zwanzig",
  "dreißig",
  "hundert",
  "tausend",
]);

/**
 * True when a normalized mention surface is junk rather than a bridge entity
 * name: too short, carrying no letter at all (a pure number/punctuation surface
 * is a join key), a bilingual retrieval stopword, or a bare number word.
 */
function isBridgeJunkSurface(normalized: string): boolean {
  if (normalized.length < MIN_BRIDGE_SURFACE_CHARS) return true;
  if (!/\p{L}/u.test(normalized)) return true;
  if (isRetrievalStopword(normalized)) return true;
  return BRIDGE_NUMBER_WORDS.has(normalized);
}

const DEFAULT_SUMMARY_LIMIT = 200;
const DEFAULT_TRACE_LIMIT = 200;
/**
 * Default page size of `listEvidenceContextIds`. Large enough for a standard
 * corpus, bounded so an omitted limit never scans every context row of a
 * 68k-chunk scope.
 */
const DEFAULT_EVIDENCE_CONTEXT_ID_LIMIT = 5_000;
const CONSOLIDATION_ROUNDS = 16;

const SUBJECT_MENTION_CLASSES: readonly SubjectMentionClass[] = [
  "primary",
  "explicit",
  "incidental",
];

const SEMANTIC_GAIN_LABELS: readonly SemanticGainLabel[] = [
  "Redundant",
  "Minor",
  "Significant",
  "Novel",
];

const EVIDENCE_LINK_KINDS: readonly EvidenceLinkKind[] = [
  "relation_grounded",
  "endpoint_alignment",
  // Wave 35 (W35-J2/J3): zero-token cross-document bridges derived from the
  // claim algebra and the rare join-key index. They are evidence links, not
  // claims: the same atomic forget scrub and the same I11 integrity rule apply.
  "claim_algebra",
  "join_key",
];

const DEFAULT_INTEGRITY = "verified_internal";
const UNTRUSTED_INTEGRITY = "untrusted_external";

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
  // Wave 28 additive columns: a relation remembers which schema revision
  // produced it, and a belief can point at the belief it replaced.
  ensureColumn(db, "relations", "schema_version", "TEXT");
  ensureColumn(db, "beliefs", "supersedes_belief_id", "TEXT");
  // Wave D: the derived-column indexes become available together with the
  // columns they cover, and are a no-op on every later open.
  ensureCoreOpsIndexes(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_aliases (
      scope_id TEXT NOT NULL,
      normalized_alias TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      alias_display TEXT NOT NULL,
      PRIMARY KEY (scope_id, normalized_alias)
    );
    CREATE INDEX IF NOT EXISTS idx_entity_aliases_entity ON entity_aliases(entity_id);

    -- Wave 5 (perf): the known-entity dictionary memo reads entity_aliases, so
    -- an alias write must bump this scope's table epoch (the table itself is
    -- created here, after the gateway schema, so the triggers live here).
    -- The epoch table is created here too so a bare enrichment-only database
    -- (tests, tooling) can still install the triggers. Wave P1 installs the
    -- unified epoch triggers (including the scope-move-safe _upd_old) at the
    -- end of this function via ensureScopeEpochTriggers.
    CREATE TABLE IF NOT EXISTS scope_change_epochs (
      scope_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (scope_id, table_name)
    );

    CREATE TABLE IF NOT EXISTS enrichment_state (
      evidence_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      model_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'enriched',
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
    -- Wave 4 (perf, doc 21 §1.1): the two-stage dense scan reads only
    -- (evidence_id, binary) over the whole scope/embedder/dim partition and
    -- fetches the 8 KiB float blob by PK for the shortlist. This covering
    -- index answers stage 1 without touching the row heap (and its blobs).
    CREATE INDEX IF NOT EXISTS idx_evidence_context_scan
      ON evidence_context(scope_id, embedder_id, dim, evidence_id);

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
    CREATE INDEX IF NOT EXISTS idx_entity_vectors_scan
      ON entity_vectors(scope_id, embedder_id, dim, entity_id);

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
    -- No separate idx_triple_vectors_scan: relation_id is the PRIMARY KEY, so
    -- the existing (scope_id, embedder_id, dim) index already seeks the
    -- partition and supplies the id; a fourth column would duplicate it.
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
    -- Wave 5 (perf): the PPR synonym arms read
    -- "WHERE scope_id = ? AND entity_a IN (...) AND cosine >= ?
    --  ORDER BY cosine DESC, entity_a ASC, entity_b ASC LIMIT n".
    -- These covering indexes carry the exact sort after the seek key, so the
    -- bounded arm stops after n rows instead of sorting every edge of the
    -- matching entities in a temp B-tree.
    CREATE INDEX IF NOT EXISTS idx_synonym_edges_a_cos
      ON synonym_edges(scope_id, entity_a, cosine DESC, entity_b ASC);
    CREATE INDEX IF NOT EXISTS idx_synonym_edges_b_cos
      ON synonym_edges(scope_id, entity_b, cosine DESC, entity_a ASC);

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

    -- Wave 28: additive proposition-layer tables. Every one of them is
    -- scope-partitioned and rebuildable from evidence plus the model, and every
    -- one of them participates in the atomic forget scrub below.

    CREATE TABLE IF NOT EXISTS subject_mentions (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      sentence_index INTEGER NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      entity_id TEXT NOT NULL,
      surface TEXT NOT NULL,
      normalized_surface TEXT NOT NULL,
      mention_class TEXT NOT NULL,
      sentence_text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subject_mentions_scope_entity ON subject_mentions(scope_id, entity_id, mention_class);
    CREATE INDEX IF NOT EXISTS idx_subject_mentions_scope_evidence ON subject_mentions(scope_id, evidence_id, sentence_index);
    -- Wave 5 (PPR perf): listSubjectMentionsByEntity orders by
    -- entity_id, sentence_index, start_offset, id. The sort columns sit between
    -- the seek key and the class column, so a two-class filter still reads the
    -- deterministic order straight off the index instead of sorting every
    -- mention of the requested entities in a temp B-tree. The v1 layout put
    -- mention_class before the sort columns, which broke that order; it is
    -- dropped so only one ordered index remains.
    DROP INDEX IF EXISTS idx_subject_mentions_entity_order;
    CREATE INDEX IF NOT EXISTS idx_subject_mentions_entity_order_v2
      ON subject_mentions(scope_id, entity_id, sentence_index, start_offset, id, mention_class);

    -- Wave 35 (W35-J3): the rare cross-document join-key index. One row per
    -- (evidence, family, normalized key, offset); the content_hash column is
    -- the idempotency witness, so re-extracting an unchanged chunk
    -- short-circuits instead of rewriting the rows. Scope-first indexes only.
    CREATE TABLE IF NOT EXISTS join_key_mentions (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      family TEXT NOT NULL,
      normalized_key TEXT NOT NULL,
      surface TEXT NOT NULL,
      start_offset INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_join_key_mentions_scope_key
      ON join_key_mentions(scope_id, normalized_key, family);
    CREATE INDEX IF NOT EXISTS idx_join_key_mentions_scope_evidence
      ON join_key_mentions(scope_id, evidence_id);

    CREATE TABLE IF NOT EXISTS semantic_gain_edges (
      scope_id TEXT NOT NULL,
      src_evidence_id TEXT NOT NULL,
      dst_evidence_id TEXT NOT NULL,
      gain REAL NOT NULL,
      label_forward TEXT NOT NULL,
      label_backward TEXT NOT NULL,
      model_id TEXT NOT NULL,
      src_content_hash TEXT NOT NULL,
      dst_content_hash TEXT NOT NULL,
      integrity TEXT NOT NULL DEFAULT 'verified_internal',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (scope_id, src_evidence_id, dst_evidence_id)
    );
    CREATE INDEX IF NOT EXISTS idx_semantic_gain_src ON semantic_gain_edges(scope_id, src_evidence_id);
    CREATE INDEX IF NOT EXISTS idx_semantic_gain_dst ON semantic_gain_edges(scope_id, dst_evidence_id);
    -- Wave 5 (perf): the split PPR gain arms order by
    -- "gain DESC, src_evidence_id ASC, dst_evidence_id ASC"; these covering
    -- indexes supply that order directly after the endpoint seek.
    CREATE INDEX IF NOT EXISTS idx_semantic_gain_src_gain
      ON semantic_gain_edges(scope_id, src_evidence_id, gain DESC, dst_evidence_id ASC);
    CREATE INDEX IF NOT EXISTS idx_semantic_gain_dst_gain
      ON semantic_gain_edges(scope_id, dst_evidence_id, gain DESC, src_evidence_id ASC);

    CREATE TABLE IF NOT EXISTS evidence_links (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      src_evidence_id TEXT NOT NULL,
      dst_evidence_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      relation_id TEXT,
      entity_id TEXT,
      predicate TEXT,
      sentence_offset INTEGER,
      confidence REAL NOT NULL,
      integrity TEXT NOT NULL DEFAULT 'verified_internal',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_evidence_links_src ON evidence_links(scope_id, src_evidence_id);
    CREATE INDEX IF NOT EXISTS idx_evidence_links_dst ON evidence_links(scope_id, dst_evidence_id);
    CREATE INDEX IF NOT EXISTS idx_evidence_links_entity ON evidence_links(scope_id, entity_id);

    CREATE TABLE IF NOT EXISTS claim_facets (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      belief_id TEXT,
      subject_entity_id TEXT NOT NULL,
      claim_key TEXT NOT NULL,
      attribute TEXT NOT NULL,
      value_summary TEXT,
      supersedes_claim_id TEXT,
      content_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_claim_facets_scope_subject ON claim_facets(scope_id, subject_entity_id, claim_key);
    CREATE INDEX IF NOT EXISTS idx_claim_facets_scope_evidence ON claim_facets(scope_id, evidence_id);

    CREATE TABLE IF NOT EXISTS traversal_traces (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      query_hash TEXT NOT NULL,
      confidence REAL NOT NULL,
      tau REAL NOT NULL,
      policy_json TEXT NOT NULL,
      reason_codes_json TEXT NOT NULL,
      rounds INTEGER NOT NULL DEFAULT 0,
      llm_calls INTEGER NOT NULL DEFAULT 0,
      evidence_ids_json TEXT NOT NULL,
      beyond_reachability INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_traversal_traces_scope_created ON traversal_traces(scope_id, created_at);

    -- Wave 31: additive incidence-degree cache shared with the WriteGateway
    -- schema. The enrichment write path routes every mutation through its own
    -- WriteGateway (adjustEntityDegrees / recomputeScopeDegrees), so the
    -- cache has exactly one owner: the gateway.
    CREATE TABLE IF NOT EXISTS entity_degrees (
      scope_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      degree INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (scope_id, entity_id)
    );
    CREATE INDEX IF NOT EXISTS idx_entity_degrees_rank
      ON entity_degrees(scope_id, degree DESC, entity_id);
  `);

  // Wave 33 (perf): the two graph lookups that had no index to seek into —
  // `mergeEntityInto`'s `UPDATE relations ... WHERE scope_id = ? AND
  // to_entity_id = ?`, the orphan-entity probes, and the scope-partitioned
  // `entity_links` readers — scanned whole tables (500k relations / 92k
  // entities on the live corpus). Purely additive and idempotent: no schema
  // version bump, no backfill; a bare database without the curated tables is
  // simply skipped because `ensureEnrichmentSchema` also runs on those.
  if (tableExists(db, "relations")) {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_relations_scope_to ON relations(scope_id, to_entity_id)`,
    );
  }
  if (tableExists(db, "entity_links")) {
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_entity_links_scope_entity ON entity_links(scope_id, entity_id)`,
    );
  }

  // Wave 33: `enrichment_state.status` ('enriched' | 'skipped_low_signal') is
  // what makes completion accounting honest. Additive and idempotent on every
  // existing v2 database: legacy rows default to `enriched`, so no schema
  // version bump and no backfill is needed.
  ensureColumn(db, "enrichment_state", "status", "TEXT NOT NULL DEFAULT 'enriched'");
  // The index must be created AFTER the column exists: on a pre-33B database
  // `CREATE INDEX ... (status)` would otherwise fail with `no such column:
  // status` — before `ensureColumn` ever got the chance to add it. It also
  // keeps the coverage watermark's skipped-count an index-only seek instead of
  // a per-call scan of every `enrichment_state` row in the scope.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_enrichment_state_status ON enrichment_state(scope_id, status)`,
  );

  // Wave 4 (perf, doc 21 §1.4): `/health` counted reason-code occurrences with
  // an unindexed `LIKE '%beyond_reachability%'` over every trace row. The flag
  // is now an indexed column, migrated additively here (idempotent on every
  // start) and backfilled once from the JSON it was derived from, so a legacy
  // database keeps answering the same count. `reason_codes_json` stays the
  // source of truth for the full reason list.
  ensureColumn(db, "traversal_traces", "beyond_reachability", "INTEGER NOT NULL DEFAULT 0");
  const needsBeyondBackfill = db
    .prepare(
      `SELECT 1 AS hit FROM traversal_traces
        WHERE beyond_reachability = 0
          AND reason_codes_json LIKE '%beyond_reachability%'
        LIMIT 1`,
    )
    .get<{ hit: number }>();
  if (needsBeyondBackfill !== undefined) {
    db.exec(
      `UPDATE traversal_traces SET beyond_reachability = 1
        WHERE beyond_reachability = 0
          AND reason_codes_json LIKE '%beyond_reachability%'`,
    );
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_traversal_traces_beyond
       ON traversal_traces(beyond_reachability)`,
  );
  // Keep `beyond_reachability` synchronized even when a legacy writer or test
  // fixture inserts into `traversal_traces` without specifying the column.
  // Normal writes through `recordTraversalTrace` already set the flag to 1, so
  // the `WHEN` predicate prevents the trigger from firing on hot-path writes.
  db.exec(
    `CREATE TRIGGER IF NOT EXISTS trg_traversal_traces_beyond_ins
     AFTER INSERT ON traversal_traces
     WHEN NEW.beyond_reachability = 0 AND instr(NEW.reason_codes_json, 'beyond_reachability') > 0
     BEGIN
       UPDATE traversal_traces SET beyond_reachability = 1 WHERE id = NEW.id;
     END;
     CREATE TRIGGER IF NOT EXISTS trg_traversal_traces_beyond_upd
     AFTER UPDATE OF reason_codes_json ON traversal_traces
     WHEN NEW.beyond_reachability = 0 AND instr(NEW.reason_codes_json, 'beyond_reachability') > 0
     BEGIN
       UPDATE traversal_traces SET beyond_reachability = 1 WHERE id = NEW.id;
     END;`,
  );

  // Wave P1: per-(scope, table) change epochs for every enrichment-owned
  // table so the document/coverage and status projections stay
  // transactionally fresh (including the old side of any scope move). The
  // legacy Wave 5 alias trigger names are replaced by the canonical set so an
  // alias mutation bumps its epoch exactly once.
  const hasLegacyAliasTrigger = db
    .prepare(
      `SELECT 1 AS hit FROM sqlite_master
        WHERE type = 'trigger'
          AND name IN (
            'trg_scope_epoch_aliases_ins',
            'trg_scope_epoch_aliases_upd',
            'trg_scope_epoch_aliases_del'
          )
        LIMIT 1`,
    )
    .get<{ hit: number }>();
  if (hasLegacyAliasTrigger !== undefined) {
    db.exec(
      `DROP TRIGGER IF EXISTS trg_scope_epoch_aliases_ins;
       DROP TRIGGER IF EXISTS trg_scope_epoch_aliases_upd;
       DROP TRIGGER IF EXISTS trg_scope_epoch_aliases_del;`,
    );
  }
  ensureScopeEpochTriggers(db, [
    "entity_aliases",
    "enrichment_state",
    "community_summaries",
    "evidence_context",
    "triple_vectors",
    "synonym_edges",
    "subject_mentions",
  ]);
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
  /**
   * Restrict the queue to these source documents (`sourceUri` values, with
   * evidence lacking a URI addressed as `evidence://<id>`). Omitted means the
   * whole scope, exactly as before.
   */
  sourceUris?: readonly string[];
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

/**
 * A stub chunk the extractor never paid a token for.
 *
 * Stamped as `status = 'skipped_low_signal'` with the sentinel model id
 * `system:low-signal`: it is not enrichment, so it must never be reported as
 * `enrichedEvidence` — but it *is* terminal, so `graphComplete` can be honest.
 */
export interface MarkEvidenceSkippedLowSignalInput {
  evidenceId: string;
  scopeId: string;
  contentHash: string;
  now?: number;
}

export interface EnrichmentProgress {
  activeEvidence: number;
  /** Active chunks whose `enrichment_state` row is `enriched` at this content hash. */
  enrichedEvidence: number;
  /**
   * Active chunks stamped `skipped_low_signal` at this content hash. Always
   * disjoint from `enrichedEvidence`; together they are what makes
   * `graphComplete` provable.
   */
  skippedLowSignalEvidence: number;
  enrichedEntities: number;
  typedRelations: number;
  communitySummaries: number;
  lastEnrichedAt?: number;
}

/**
 * Wave P3 — unified scope enrichment status aggregate.
 *
 * The evidence counters (`activeEvidence`, `enrichedEvidence`,
 * `skippedLowSignalEvidence`, `unenrichedEvidence`, `graphComplete`) come from
 * the SAME validated scope coverage the documents and graph core use, so the
 * three surfaces can never disagree. The graph/index counters are cached by
 * their own per-table epochs.
 */
export interface ScopeEnrichmentCounts {
  entities: number;
  /** Relations excluding `co_occurs` (the historic `counts.relations` key). */
  relations: number;
  /** Every relation in the scope (from the degree cache when populated). */
  totalRelations: number;
  /** Relations with the LLM id prefix (`rel_llm_%`), kept for status parity. */
  typedRelations: number;
  communitySummaries: number;
  evidenceContexts: number;
  tripleVectors: number;
  synonymEdges: number;
  activeEvidence: number;
  enrichedEvidence: number;
  skippedLowSignalEvidence: number;
  unenrichedEvidence: number;
  graphComplete: boolean;
}

export interface ReadScopeEnrichmentCountsOptions {
  /**
   * Live-job tolerance: while an enrich job is running, return the cached
   * snapshot when it is younger than this many milliseconds (the daemon passes
   * <= 2,000). Omitted or `0` always validates freshness immediately.
   */
  allowStaleMs?: number;
}

interface ScopeEnrichmentCountsCacheEntry {
  key: string;
  computedAt: number;
  value: ScopeEnrichmentCounts;
}

const SCOPE_ENRICHMENT_COUNTS_CACHE = new WeakMap<
  DatabaseHandle,
  Map<string, ScopeEnrichmentCountsCacheEntry>
>();
const SCOPE_ENRICHMENT_COUNTS_MAX_SCOPES = 256;

function scopeEnrichmentCountsCacheFor(
  db: DatabaseHandle,
): Map<string, ScopeEnrichmentCountsCacheEntry> {
  let cache = SCOPE_ENRICHMENT_COUNTS_CACHE.get(db);
  if (!cache) {
    cache = new Map();
    SCOPE_ENRICHMENT_COUNTS_CACHE.set(db, cache);
    const owned = cache;
    registerScopeProjectionInvalidator(db, (scopeId) => {
      if (scopeId === undefined) owned.clear();
      else owned.delete(scopeId);
    });
  }
  return cache;
}

function copyScopeEnrichmentCounts(counts: ScopeEnrichmentCounts): ScopeEnrichmentCounts {
  return { ...counts };
}

/**
 * Authoritative enrichment-count SQL (Wave P4). Shared by the synchronous
 * aggregate and the cold-reader worker plan so both execute byte-identical
 * query text and read failures map to the same `0` / fallback semantics.
 */
const SCOPE_ENRICHMENT_COUNT_QUERIES: ReadonlyArray<{ id: string; sql: string }> = [
  {
    id: "entities",
    sql: "SELECT COUNT(*) AS n FROM entities WHERE scope_id = ? AND kind IS NOT NULL AND kind <> ''",
  },
  {
    id: "relations",
    sql: "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND predicate <> 'co_occurs'",
  },
  {
    id: "typedRelations",
    sql: "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ? AND id LIKE 'rel_llm_%'",
  },
  {
    id: "degrees",
    sql: `SELECT COUNT(*) AS cached, COALESCE(SUM(degree), 0) AS total
           FROM entity_degrees WHERE scope_id = ?`,
  },
  {
    id: "totalRelations",
    sql: "SELECT COUNT(*) AS n FROM relations WHERE scope_id = ?",
  },
  {
    id: "communitySummaries",
    sql: "SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?",
  },
  {
    id: "evidenceContexts",
    sql: "SELECT COUNT(*) AS n FROM evidence_context WHERE scope_id = ?",
  },
  {
    id: "tripleVectors",
    sql: "SELECT COUNT(*) AS n FROM triple_vectors WHERE scope_id = ?",
  },
  {
    id: "synonymEdges",
    sql: "SELECT COUNT(*) AS n FROM synonym_edges WHERE scope_id = ?",
  },
];

type ScopeEnrichmentQueryResultMap = ReadonlyMap<
  string,
  readonly Record<string, unknown>[] | null
>;

function scopeEnrichmentCountQuerySpecs(scopeId: string): ColdQuerySpec[] {
  return SCOPE_ENRICHMENT_COUNT_QUERIES.map((query) => ({
    id: query.id,
    sql: query.sql,
    params: bindParams([scopeId]),
  }));
}

/**
 * Compute the exact scope aggregate from a coverage snapshot and raw query
 * rows (or `null` for a query that threw, matching the sync `0` fallback).
 */
export function computeScopeEnrichmentCountsFromQueryResults(
  coverage: ScopeDocumentsCoverage,
  results: ScopeEnrichmentQueryResultMap,
): ScopeEnrichmentCounts {
  const countFrom = (id: string): number | null => {
    const rows = results.get(id);
    if (rows === undefined || rows === null) return null;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return 0;
    const value = Number(row["n"] ?? 0);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const entities = countFrom("entities") ?? 0;
  const relations = countFrom("relations") ?? 0;
  const typedRelations = countFrom("typedRelations") ?? 0;
  let totalRelations: number | undefined;
  const degreeRows = results.get("degrees");
  if (degreeRows !== undefined && degreeRows !== null) {
    const row = degreeRows[0] as Record<string, unknown> | undefined;
    const cached = Number(row?.["cached"] ?? 0);
    const total = Number(row?.["total"] ?? 0);
    if (Number.isFinite(cached) && cached > 0) {
      totalRelations = Math.max(0, Math.floor((Number.isFinite(total) ? total : 0) / 2));
    }
  }
  if (totalRelations === undefined) totalRelations = countFrom("totalRelations") ?? 0;
  const communitySummaries = countFrom("communitySummaries") ?? 0;
  const evidenceContexts = countFrom("evidenceContexts") ?? 0;
  const tripleVectors = countFrom("tripleVectors") ?? 0;
  const synonymEdges = countFrom("synonymEdges") ?? 0;

  const activeEvidence = coverage.totalChunks;
  const enrichedEvidence = Math.min(activeEvidence, Math.max(0, coverage.enrichedChunks));
  const skippedLowSignalEvidence = Math.min(
    Math.max(0, activeEvidence - enrichedEvidence),
    Math.max(0, coverage.skippedLowSignalChunks),
  );
  const unenrichedEvidence = Math.max(
    0,
    activeEvidence - enrichedEvidence - skippedLowSignalEvidence,
  );
  return {
    entities,
    relations,
    totalRelations,
    typedRelations,
    communitySummaries,
    evidenceContexts,
    tripleVectors,
    synonymEdges,
    activeEvidence,
    enrichedEvidence,
    skippedLowSignalEvidence,
    unenrichedEvidence,
    graphComplete:
      activeEvidence > 0 && enrichedEvidence + skippedLowSignalEvidence >= activeEvidence,
  };
}

function computeScopeEnrichmentCounts(
  db: DatabaseHandle,
  scopeId: string,
): ScopeEnrichmentCounts {
  const coverage = readScopeDocumentsCoverage(db, scopeId);
  const results = new Map<string, readonly Record<string, unknown>[] | null>();
  for (const query of SCOPE_ENRICHMENT_COUNT_QUERIES) {
    try {
      const rows = db
        .prepare(query.sql)
        .all<Record<string, unknown>>(...bindParams([scopeId]));
      results.set(query.id, rows);
    } catch {
      results.set(query.id, null);
    }
  }
  return computeScopeEnrichmentCountsFromQueryResults(coverage, results);
}

export type ScopeEnrichmentCountsPlanState =
  | { state: "warm"; counts: ScopeEnrichmentCounts }
  | { state: "legacy" }
  | { state: "miss"; key: string; queries: ColdQuerySpec[] };

/** Cheap snapshot-state inspection for the cold-reader (Wave P4). */
export function planScopeEnrichmentCounts(
  db: DatabaseHandle,
  scopeId: string,
  options: ReadScopeEnrichmentCountsOptions = {},
): ScopeEnrichmentCountsPlanState {
  const allowStaleMs =
    typeof options.allowStaleMs === "number" &&
    Number.isFinite(options.allowStaleMs) &&
    options.allowStaleMs > 0
      ? options.allowStaleMs
      : 0;
  const cache = scopeEnrichmentCountsCacheFor(db);
  const now = Date.now();
  const existing = cache.get(scopeId);
  if (allowStaleMs > 0 && existing && now - existing.computedAt < allowStaleMs) {
    return { state: "warm", counts: copyScopeEnrichmentCounts(existing.value) };
  }
  const key = readScopeEpochTuple(db, scopeId, ENRICHMENT_COUNT_EPOCH_TABLES, "");
  if (key === null) return { state: "legacy" };
  if (existing && existing.key === key) {
    cache.delete(scopeId);
    cache.set(scopeId, existing);
    return { state: "warm", counts: copyScopeEnrichmentCounts(existing.value) };
  }
  return {
    state: "miss",
    key,
    queries: scopeEnrichmentCountQuerySpecs(scopeId),
  };
}

/** Re-sample the enrichment-counts epoch tuple after an off-thread read. */
export function readScopeEnrichmentCountsEpochKey(
  db: DatabaseHandle,
  scopeId: string,
): string | null {
  return readScopeEpochTuple(db, scopeId, ENRICHMENT_COUNT_EPOCH_TABLES, "");
}

/** Publish a validated aggregate into the handle's bounded cache. */
export function storeScopeEnrichmentCounts(
  db: DatabaseHandle,
  scopeId: string,
  key: string,
  value: ScopeEnrichmentCounts,
  computedAt = Date.now(),
): void {
  const cache = scopeEnrichmentCountsCacheFor(db);
  if (!cache.has(scopeId) && cache.size >= SCOPE_ENRICHMENT_COUNTS_MAX_SCOPES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.delete(scopeId);
  cache.set(scopeId, {
    key,
    computedAt,
    value: copyScopeEnrichmentCounts(value),
  });
}

/**
 * Validated, epoch-cached scope enrichment counts (Wave P3).
 *
 * Warm reads validate with a fixed number of indexed seeks (no corpus
 * grouping, no count scans). `allowStaleMs` bounds staleness only while a live
 * job polls; without it every changed epoch refreshes immediately.
 */
export function readScopeEnrichmentCounts(
  db: DatabaseHandle,
  scopeId: string,
  options: ReadScopeEnrichmentCountsOptions = {},
): ScopeEnrichmentCounts {
  const state = planScopeEnrichmentCounts(db, scopeId, options);
  if (state.state === "warm") return state.counts;
  const value = computeScopeEnrichmentCounts(db, scopeId);
  if (state.state === "miss") {
    storeScopeEnrichmentCounts(db, scopeId, state.key, value);
  }
  return copyScopeEnrichmentCounts(value);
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
  /** Wave 28 proposition-layer rows removed alongside the retracted evidence. */
  subjectMentionsRemoved?: number;
  semanticGainEdgesRemoved?: number;
  evidenceLinksRemoved?: number;
  claimFacetsRemoved?: number;
  traversalTracesRemoved?: number;
  /** Wave 35: join-key mentions removed with the evidence row that carried them. */
  joinKeyMentionsRemoved?: number;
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

// ---------------------------------------------------------------------------
// Wave 35 (W35-J3 / Track 35-4) additive readers
// ---------------------------------------------------------------------------

/** One join-key mention as the extractor and the caller produce it. */
export interface JoinKeyMentionInput {
  /** `date` | `code` | `quantity` | `identifier` (kept as a string by the store). */
  family: string;
  /** Canonical folded key (`2024-03-01`, `iso-27001`, `240 gb`, `55555`). */
  normalized: string;
  /** Text exactly as written in the chunk. */
  surface: string;
  startOffset: number;
}

export interface JoinKeyMentionRow {
  id: string;
  scopeId: string;
  evidenceId: string;
  family: string;
  normalizedKey: string;
  surface: string;
  startOffset: number;
  contentHash: string;
  createdAt: number;
}

export interface ListJoinKeyMentionsOptions {
  /** Restrict to these families (`date`, `code`, `quantity`, `identifier`). */
  families?: readonly string[];
  /** Restrict to these canonical keys. */
  normalizedKeys?: readonly string[];
  limit?: number;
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
// Wave 28 public shapes: subject mentions, semantic gain, evidence links,
// claim facets and traversal traces
// ---------------------------------------------------------------------------

/** How strongly a mention is bound to the sentence's subject. */
export type SubjectMentionClass = "primary" | "explicit" | "incidental";

export interface UpsertSubjectMentionInput {
  scopeId: string;
  evidenceId: string;
  sentenceIndex: number;
  startOffset: number;
  endOffset: number;
  entityId: string;
  /** Surface form exactly as written in the sentence. */
  surface: string;
  /** Folded form used for matching; defaults to `surface` when empty. */
  normalizedSurface: string;
  mentionClass: SubjectMentionClass;
  sentenceText: string;
  now?: number;
}

export interface SubjectMentionRow {
  id: string;
  scopeId: string;
  evidenceId: string;
  sentenceIndex: number;
  startOffset: number;
  endOffset: number;
  entityId: string;
  surface: string;
  normalizedSurface: string;
  mentionClass: SubjectMentionClass;
  sentenceText: string;
  createdAt: number;
}

/** Ordinal semantic-gain label for one direction of an evidence pair. */
export type SemanticGainLabel = "Redundant" | "Minor" | "Significant" | "Novel";

export interface UpsertSemanticGainEdgeInput {
  scopeId: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
  /** Symmetric gain in [0, 1]; stored once per unordered pair. */
  gain: number;
  labelForward: SemanticGainLabel;
  labelBackward: SemanticGainLabel;
  modelId: string;
  /** Content hash of `srcEvidenceId` at scoring time; validates the edge. */
  srcContentHash: string;
  /** Content hash of `dstEvidenceId` at scoring time; validates the edge. */
  dstContentHash: string;
  integrity?: string;
  now?: number;
}

export interface SemanticGainEdgeRow {
  scopeId: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
  gain: number;
  labelForward: SemanticGainLabel;
  labelBackward: SemanticGainLabel;
  modelId: string;
  srcContentHash: string;
  dstContentHash: string;
  integrity: string;
  createdAt: number;
}

export interface ListSemanticGainNeighborsOptions {
  /**
   * Validate both endpoints against the live `evidence` table (default true):
   * a stale content hash or a non-active endpoint drops the edge.
   */
  validateHashes?: boolean;
  /** Skip edges stamped `untrusted_external`. */
  excludeUntrusted?: boolean;
  limit?: number;
}

export type EvidenceLinkKind =
  | "relation_grounded"
  | "endpoint_alignment"
  | "claim_algebra"
  | "join_key";

export interface UpsertEvidenceLinkInput {
  scopeId: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
  kind: EvidenceLinkKind;
  relationId?: string;
  entityId?: string;
  predicate?: string;
  sentenceOffset?: number;
  confidence: number;
  integrity?: string;
  now?: number;
}

export interface EvidenceLinkRow {
  id: string;
  scopeId: string;
  srcEvidenceId: string;
  dstEvidenceId: string;
  kind: EvidenceLinkKind;
  relationId?: string;
  entityId?: string;
  predicate?: string;
  sentenceOffset?: number;
  confidence: number;
  integrity: string;
  createdAt: number;
}

export interface ListEvidenceLinksOptions {
  kind?: EvidenceLinkKind;
  excludeUntrusted?: boolean;
  limit?: number;
}

export interface UpsertClaimFacetInput {
  scopeId: string;
  evidenceId: string;
  beliefId?: string;
  subjectEntityId: string;
  claimKey: string;
  attribute: string;
  valueSummary?: string;
  supersedesClaimId?: string;
  /** Hash of the normalized claim value; part of the deterministic id. */
  contentHash: string;
  now?: number;
}

export interface ClaimFacetRow {
  id: string;
  scopeId: string;
  evidenceId: string;
  beliefId?: string;
  subjectEntityId: string;
  claimKey: string;
  attribute: string;
  valueSummary?: string;
  supersedesClaimId?: string;
  contentHash: string;
  createdAt: number;
}

export interface ListClaimFacetsOptions {
  evidenceIds?: readonly string[];
  subjectEntityId?: string;
  claimKey?: string;
}

/**
 * Wave 35 (Track 35-4) — the bridge-entity index GBR consumes.
 *
 * A `(entity, surface)` pair carried by a small number of distinct documents is
 * a cross-document bridge candidate; a pair carried by hundreds is a hub. The
 * defaults are deliberately narrow (`1..5` documents) and the query is
 * scope-leading, so a 68k-chunk scope answers from an index rather than a scan.
 *
 * `minDf = 1` is intentional and matches graph-based bridging (GBR): a pair that
 * appears in exactly one document is still a *unique entity bridge* for that
 * document, and GBR's `1 <= df <= 5` band keeps it. Only the caller's `maxDf`
 * decides where a repeated pair turns into a hub.
 */
export interface ListBridgeEntityIndexOptions {
  minDf?: number;
  maxDf?: number;
  limit?: number;
  /** Mention classes counted (default `primary` + `explicit`). */
  classes?: readonly SubjectMentionClass[];
}

export interface BridgeEntityIndexRow {
  entityId: string;
  /** Folded surface form the documents share. */
  normalizedSurface: string;
  /** Distinct documents carrying the pair (`COUNT(DISTINCT evidence_id)`). */
  documentFrequency: number;
  /** Total mention rows behind that frequency. */
  mentionCount: number;
  /** `primary` / `explicit` split is not exposed; classes are counted together. */
  surface: string;
}

export interface RecordTraversalTraceInput {
  scopeId: string;
  queryHash: string;
  confidence: number;
  /** Threshold the traversal stopped at. */
  tau: number;
  /** Serialized traversal policy blob; opaque to the store. */
  policyJson: string;
  reasonCodes: string[];
  rounds?: number;
  llmCalls?: number;
  /** Evidence ids the traversal touched; scrubbed on forget. */
  evidenceIds: string[];
  now?: number;
}

export interface TraversalTraceRow {
  id: string;
  scopeId: string;
  queryHash: string;
  confidence: number;
  tau: number;
  policyJson: string;
  reasonCodes: string[];
  rounds: number;
  llmCalls: number;
  evidenceIds: string[];
  createdAt: number;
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

interface SubjectMentionDbRow {
  id: string;
  scope_id: string;
  evidence_id: string;
  sentence_index: number;
  start_offset: number;
  end_offset: number;
  entity_id: string;
  surface: string;
  normalized_surface: string;
  mention_class: string;
  sentence_text: string;
  created_at: number;
}

interface JoinKeyMentionDbRow {
  id: string;
  scope_id: string;
  evidence_id: string;
  family: string;
  normalized_key: string;
  surface: string;
  start_offset: number;
  content_hash: string;
  created_at: number;
}

interface SemanticGainEdgeDbRow {
  scope_id: string;
  src_evidence_id: string;
  dst_evidence_id: string;
  gain: number;
  label_forward: string;
  label_backward: string;
  model_id: string;
  src_content_hash: string;
  dst_content_hash: string;
  integrity: string;
  created_at: number;
}

interface EvidenceLinkDbRow {
  id: string;
  scope_id: string;
  src_evidence_id: string;
  dst_evidence_id: string;
  kind: string;
  relation_id: string | null;
  entity_id: string | null;
  predicate: string | null;
  sentence_offset: number | null;
  confidence: number;
  integrity: string;
  created_at: number;
}

interface ClaimFacetDbRow {
  id: string;
  scope_id: string;
  evidence_id: string;
  belief_id: string | null;
  subject_entity_id: string;
  claim_key: string;
  attribute: string;
  value_summary: string | null;
  supersedes_claim_id: string | null;
  content_hash: string;
  created_at: number;
}

interface TraversalTraceDbRow {
  id: string;
  scope_id: string;
  query_hash: string;
  confidence: number;
  tau: number;
  policy_json: string;
  reason_codes_json: string;
  rounds: number;
  llm_calls: number;
  evidence_ids_json: string;
  created_at: number;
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

/** Bound on `IN (...)` source-document filters, well under SQLite's parameter cap. */
const MAX_SOURCE_URI_FILTERS = 500;

/**
 * Trims, dedupes and bounds a `sourceUris` filter. An empty result means the
 * queue is scope-wide, so callers can pass `[]` without narrowing anything.
 */
function normalizeSourceUris(values: readonly string[] | undefined): string[] {
  if (!Array.isArray(values) || values.length === 0) return [];
  return uniqueExact(values, MAX_SOURCE_URI_FILTERS);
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

/** `?, ?, ?` for an `IN (...)` list; callers guarantee `count > 0`. */
function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

function optionalText(value: string | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

function requireMentionClass(value: SubjectMentionClass, method: string): SubjectMentionClass {
  if (!SUBJECT_MENTION_CLASSES.includes(value)) {
    throw new Error(
      `${method}: mentionClass must be one of ${SUBJECT_MENTION_CLASSES.join(", ")}`,
    );
  }
  return value;
}

function requireSemanticGainLabel(
  value: SemanticGainLabel,
  method: string,
  field: string,
): SemanticGainLabel {
  if (!SEMANTIC_GAIN_LABELS.includes(value)) {
    throw new Error(`${method}: ${field} must be one of ${SEMANTIC_GAIN_LABELS.join(", ")}`);
  }
  return value;
}

function requireEvidenceLinkKind(value: EvidenceLinkKind, method: string): EvidenceLinkKind {
  if (!EVIDENCE_LINK_KINDS.includes(value)) {
    throw new Error(`${method}: kind must be one of ${EVIDENCE_LINK_KINDS.join(", ")}`);
  }
  return value;
}

function requireInteger(value: number, method: string, field: string): number {
  if (!Number.isFinite(value)) throw new Error(`${method}: ${field} must be a finite number`);
  return Math.floor(value);
}

/** Clamp a confidence/gain into [0, 1]; non-finite input becomes 0. */
function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class EnrichmentStore {
  readonly db: DatabaseHandle;
  /**
   * The store's own single write door (`OB-02`). Degree-cache mutations from
   * this module go through it so no SQL in `enrichment-store.ts` writes
   * `entity_degrees` directly.
   */
  private readonly writeGateway: WriteGateway;
  private readonly nowFn: () => number;
  /**
   * Additive vision provenance (`vision_images` / `vision_blobs` /
   * `vision_captions`). The forget scrub must remove the images of a retracted
   * evidence row inside the *same* transaction, so the store is a sibling over
   * the same handle rather than an engine-level field. Constructing it is
   * side-effect free: the tables are created by the first vision write.
   */
  private readonly visionStore: VisionStore;

  constructor(db: DatabaseHandle, options: { now?: () => number } = {}) {
    ensureEnrichmentSchema(db);
    this.db = db;
    this.nowFn = options.now ?? (() => Date.now());
    this.writeGateway = new WriteGateway({ db, now: this.nowFn });
    this.visionStore = new VisionStore(db, { now: this.nowFn });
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
      // Crypto-shredded chunks have `content = NULL`; their true size is the
      // `metadata.contentBytes` stamp written before encryption. Filtering on
      // `content IS NOT NULL` silently dropped every shredded chunk from the
      // enrichment queue.
      conditions.push(
        `COALESCE(LENGTH(e.content),
           CASE WHEN json_valid(e.metadata_json)
             THEN CAST(json_extract(e.metadata_json, '$.contentBytes') AS INTEGER)
             ELSE 0 END, 0) >= ?`,
      );
      params.push(options.minChars);
    }
    const modelId = options.modelId?.trim();
    // A chunk is done when `enrichment_state` records the *same* content hash,
    // whether it was enriched by a model or terminally stamped
    // `skipped_low_signal`. The model-switch re-queue only applies to real
    // enrichments: `skipped_low_signal` rows carry `model_id = 'system:low-signal'`
    // and must never be re-sent to every LLM model. Only a new content hash
    // (a repair) re-queues a skipped chunk.
    conditions.push(
      `(s.evidence_id IS NULL
        OR s.content_hash <> e.content_hash
        OR (COALESCE(s.status, 'enriched') = 'enriched' AND ? IS NOT NULL AND s.model_id <> ?))`,
    );
    params.push(modelId ?? null, modelId ?? null);

    const sourceUris = normalizeSourceUris(options.sourceUris);
    if (sourceUris.length > 0) {
      conditions.push(
        `COALESCE(NULLIF(e.source_uri, ''), 'evidence://' || e.id) IN (${placeholders(sourceUris.length)})`,
      );
      params.push(...sourceUris);
    }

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
       (evidence_id, scope_id, content_hash, model_id, status, entities_extracted, relations_extracted, beliefs_extracted, enriched_at)
       VALUES (?, ?, ?, ?, 'enriched', ?, ?, ?, ?)
       ON CONFLICT(evidence_id) DO UPDATE SET
         scope_id = excluded.scope_id,
         content_hash = excluded.content_hash,
         model_id = excluded.model_id,
         status = 'enriched',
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

  /**
   * Stamps a stub chunk as terminally `skipped_low_signal`.
   *
   * Zero entities, zero relations, zero beliefs, sentinel model
   * `system:low-signal`. The row is terminal (a re-run costs no LLM call), and
   * the same helper flips it back to `enriched` later only through
   * {@link markEvidenceEnriched} after a repair changed the content hash.
   */
  markEvidenceSkippedLowSignal(entry: MarkEvidenceSkippedLowSignalInput): void {
    this.run(
      `INSERT INTO enrichment_state
       (evidence_id, scope_id, content_hash, model_id, status, entities_extracted, relations_extracted, beliefs_extracted, enriched_at)
       VALUES (?, ?, ?, 'system:low-signal', 'skipped_low_signal', 0, 0, 0, ?)
       ON CONFLICT(evidence_id) DO UPDATE SET
         scope_id = excluded.scope_id,
         content_hash = excluded.content_hash,
         model_id = excluded.model_id,
         status = 'skipped_low_signal',
         entities_extracted = 0,
         relations_extracted = 0,
         beliefs_extracted = 0,
         enriched_at = excluded.enriched_at`,
      [
        entry.evidenceId,
        entry.scopeId,
        entry.contentHash,
        this.now(entry.now),
      ],
    );
  }

  enrichmentProgress(scopeId: string): EnrichmentProgress {
    const active = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND status = 'active' AND expired_at IS NULL",
      [scopeId],
    );
    // `enrichedEvidence` counts real enrichment only: a `skipped_low_signal`
    // row must never be reported as enriched. The skipped count is reported
    // separately and is what closes `graphComplete` honestly.
    //
    // The `enrichment_state.status` column is `NOT NULL DEFAULT 'enriched'` on
    // every schema this store creates; using `s.status = 'enriched'` directly
    // lets SQLite keep index statistics instead of wrapping the column in
    // COALESCE. A legacy nullable/missing column falls back to the honest
    // COALESCE / "every row enriched" variants.
    let hasStatusColumn = false;
    let statusNotNull = false;
    try {
      if (tableExists(this.db, "enrichment_state")) {
        const columns = this.db
          .prepare("PRAGMA table_info(enrichment_state)")
          .all<{ name: string; notnull: number }>();
        const statusColumn = columns.find((column) => column.name === "status");
        hasStatusColumn = statusColumn !== undefined;
        statusNotNull = statusColumn !== undefined && Number(statusColumn.notnull ?? 0) !== 0;
      }
    } catch {
      hasStatusColumn = false;
      statusNotNull = false;
    }
    const enrichedPredicate = !hasStatusColumn
      ? "s.evidence_id IS NOT NULL"
      : statusNotNull
        ? "s.status = 'enriched'"
        : "COALESCE(s.status, 'enriched') = 'enriched'";
    let enrichedCount = 0;
    let skippedCount = 0;
    let lastAt: number | undefined;
    if (tableExists(this.db, "enrichment_state")) {
      const enriched = this.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM evidence e
         JOIN enrichment_state s ON s.evidence_id = e.id
         WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
           AND s.content_hash = e.content_hash
           AND ${enrichedPredicate}`,
        [scopeId],
      );
      enrichedCount = Number(enriched?.n ?? 0);
      if (hasStatusColumn) {
        const skippedLowSignal = this.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM evidence e
           JOIN enrichment_state s ON s.evidence_id = e.id
           WHERE e.scope_id = ? AND e.status = 'active' AND e.expired_at IS NULL
             AND s.content_hash = e.content_hash
             AND s.status = 'skipped_low_signal'`,
          [scopeId],
        );
        skippedCount = Number(skippedLowSignal?.n ?? 0);
      }
      const lastFilter = !hasStatusColumn
        ? ""
        : statusNotNull
          ? " AND status = 'enriched'"
          : " AND COALESCE(status, 'enriched') = 'enriched'";
      const last = this.get<{ at: number | null }>(
        `SELECT MAX(enriched_at) AS at FROM enrichment_state
          WHERE scope_id = ?${lastFilter}`,
        [scopeId],
      );
      if (typeof last?.at === "number") lastAt = Number(last.at);
    }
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
    return {
      activeEvidence: Number(active?.n ?? 0),
      enrichedEvidence: enrichedCount,
      skippedLowSignalEvidence: skippedCount,
      enrichedEntities: Number(entities?.n ?? 0),
      typedRelations: Number(relations?.n ?? 0),
      communitySummaries: Number(summaries?.n ?? 0),
      ...(lastAt !== undefined ? { lastEnrichedAt: lastAt } : {}),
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

    // Set when a loose row is folded into a typed sibling: the merge rewires
    // and deletes relations, so the degree cache is rebuilt after the commit.
    let degreesDirty = false;
    const result = this.db.transaction(() => {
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
          degreesDirty = true;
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
    if (degreesDirty) this.writeGateway.recomputeScopeDegrees(scopeId);
    return result;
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
      // Wave 31: a *new* relation row (the update branch above never adds one)
      // raises both endpoints' cached incidence degree by exactly one.
      this.writeGateway.adjustEntityDegrees(scopeId, [
        { entityId: fromEntityId, delta: 1 },
        { entityId: toEntityId, delta: 1 },
      ]);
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
    const result = this.db.transaction(() => {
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

    // A merge rewires and folds relations (`mergeRelationRows` deletes the
    // loser's edge), so the cached incidence degrees are rebuilt once after the
    // commit instead of being patched per folded edge.
    if (result.mergedEntities > 0 || result.rewiredRelations > 0) {
      this.writeGateway.recomputeScopeDegrees(scopeId);
    }
    return result;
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
   *
   * Wave 28's proposition layer is evidence-keyed rather than claim-keyed, so
   * every row that points at a retracted evidence id is deleted inside the same
   * transaction: subject mentions, semantic-gain edges (either endpoint),
   * evidence links (either endpoint) and claim facets. A traversal trace is
   * deleted whole as soon as any evidence id it touched is retracted. Wave 35's
   * `join_key_mentions` index follows the same rule.
   */
  scrubEvidenceProvenance(
    scopeId: string,
    retractedEvidenceIds: string[],
    options: { deferDegrees?: boolean } = {},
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
      subjectMentionsRemoved: 0,
      semanticGainEdgesRemoved: 0,
      evidenceLinksRemoved: 0,
      claimFacetsRemoved: 0,
      traversalTracesRemoved: 0,
      joinKeyMentionsRemoved: 0,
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

        // Wave 28: the proposition layer is keyed by evidence, so it follows
        // the retraction directly instead of being rebuilt around it.
        result.subjectMentionsRemoved =
          (result.subjectMentionsRemoved ?? 0) +
          this.runChanges("DELETE FROM subject_mentions WHERE scope_id = ? AND evidence_id = ?", [
            scopeId,
            evidenceId,
          ]);
        result.semanticGainEdgesRemoved =
          (result.semanticGainEdgesRemoved ?? 0) +
          this.runChanges(
            `DELETE FROM semantic_gain_edges
             WHERE scope_id = ? AND (src_evidence_id = ? OR dst_evidence_id = ?)`,
            [scopeId, evidenceId, evidenceId],
          );
        result.evidenceLinksRemoved =
          (result.evidenceLinksRemoved ?? 0) +
          this.runChanges(
            `DELETE FROM evidence_links
             WHERE scope_id = ? AND (src_evidence_id = ? OR dst_evidence_id = ?)`,
            [scopeId, evidenceId, evidenceId],
          );
        result.claimFacetsRemoved =
          (result.claimFacetsRemoved ?? 0) +
          this.runChanges("DELETE FROM claim_facets WHERE scope_id = ? AND evidence_id = ?", [
            scopeId,
            evidenceId,
          ]);
        // Wave 35: the join-key index is evidence-keyed too, so a retracted
        // chunk takes its rare keys with it in the same transaction — a stale
        // key would otherwise keep bridging a document that no longer exists.
        result.joinKeyMentionsRemoved =
          (result.joinKeyMentionsRemoved ?? 0) +
          this.runChanges(
            "DELETE FROM join_key_mentions WHERE scope_id = ? AND evidence_id = ?",
            [scopeId, evidenceId],
          );
      }

      // A traversal trace is only meaningful while every evidence row it
      // touched still stands; one retracted id invalidates the whole trace.
      for (const row of this.all<{ id: string; evidence_ids_json: string }>(
        "SELECT id, evidence_ids_json FROM traversal_traces WHERE scope_id = ?",
        [scopeId],
      )) {
        const touched = parseStringArray(row.evidence_ids_json);
        if (!touched.some((id) => retracted.has(id))) continue;
        this.run("DELETE FROM traversal_traces WHERE scope_id = ? AND id = ?", [scopeId, row.id]);
        result.traversalTracesRemoved = (result.traversalTracesRemoved ?? 0) + 1;
      }

      // Vision provenance (additive `vision_images` / `vision_blobs`): a
      // retracted evidence row takes every image it registered with it — as the
      // parent chunk it was extracted from *and* as the evidence row its caption
      // became — while a content-addressed blob only disappears once no
      // remaining image row of this scope still references its hash. That is the
      // `OB-08` counterfactual at the blob level: forgetting one document never
      // destroys a figure another live document still needs. Runs inside this
      // transaction; on a database without the tables it is a no-op returning 0.
      this.visionStore.scrubEvidence(scopeId, [...retracted]);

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
      // Wave 31: any relation deletion moves the cached incidence degrees, and
      // the exact set is only known after the cascade below, so the degree
      // cache is rebuilt once at the end of this transaction.
      let degreesDirty = false;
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
          degreesDirty = true;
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
          const affectedRelations =
            this.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM relations
               WHERE scope_id = ? AND (from_entity_id = ? OR to_entity_id = ?)`,
              [scopeId, row.id, row.id],
            )?.n ?? 0;
          if (affectedRelations > 0) degreesDirty = true;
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

      // Wave 31: rebuild (never patch) the incidence-degree cache once the
      // relation/entity deletions above are final for this transaction. A
      // batch forget defers it so N evidence rows pay one rebuild, not N.
      if (degreesDirty && options.deferDegrees !== true) {
        this.writeGateway.recomputeScopeDegrees(scopeId);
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

  /**
   * Wave 35 (Track 35-4) — does this scope already hold a context for the row?
   *
   * Ingest and the engine use it to skip a deterministic context write that is
   * already there, so a re-run pays one indexed read instead of re-embedding
   * text whose vector has not changed.
   */
  hasEvidenceContext(scopeId: string, evidenceId: string): boolean {
    const method = "hasEvidenceContext";
    const scope = requireText(scopeId, method, "scopeId");
    const evidence = requireText(evidenceId, method, "evidenceId");
    const row = this.get<{ evidence_id: string }>(
      "SELECT evidence_id FROM evidence_context WHERE evidence_id = ? AND scope_id = ?",
      [evidence, scope],
    );
    return Boolean(row);
  }

  /**
   * Every evidence id of `scopeId` that already carries a context row.
   *
   * Bounded by default ({@link DEFAULT_EVIDENCE_CONTEXT_ID_LIMIT} `5,000`), so a
   * caller that omits `limit` never scans an unbounded 68k-row scope; a large
   * corpus can still ask for more, and callers that need the whole set should
   * page by evidence id.
   */
  listEvidenceContextIds(scopeId: string, limit = DEFAULT_EVIDENCE_CONTEXT_ID_LIMIT): string[] {
    const method = "listEvidenceContextIds";
    const scope = requireText(scopeId, method, "scopeId");
    const cap =
      typeof limit === "number" && Number.isFinite(limit) && limit > 0
        ? Math.floor(limit)
        : DEFAULT_EVIDENCE_CONTEXT_ID_LIMIT;
    return this.all<{ evidence_id: string }>(
      "SELECT evidence_id FROM evidence_context WHERE scope_id = ? ORDER BY evidence_id ASC LIMIT ?",
      [scope, cap],
    ).map((row) => row.evidence_id);
  }

  /**
   * Active evidence rows of `scopeId` that still have **no** context row.
   *
   * Deterministic and index-friendly: the anti-join runs against the primary
   * key of `evidence_context`, so a 68k-chunk scope answers without a scan of
   * the context table. A database without an `evidence` table yields `[]`
   * (there is nothing to target).
   */
  listDeterministicContextTargets(scopeId: string, limit = 500): string[] {
    const method = "listDeterministicContextTargets";
    const scope = requireText(scopeId, method, "scopeId");
    if (!tableExists(this.db, "evidence")) return [];
    const cap =
      typeof limit === "number" && Number.isFinite(limit) && limit > 0
        ? Math.floor(limit)
        : 500;
    return this.all<{ id: string }>(
      `SELECT e.id AS id FROM evidence e
        WHERE e.scope_id = ? AND e.status = 'active'
          AND (e.expired_at IS NULL OR e.expired_at > ?)
          AND NOT EXISTS (
            SELECT 1 FROM evidence_context c
            WHERE c.evidence_id = e.id AND c.scope_id = e.scope_id
          )
        ORDER BY e.id ASC
        LIMIT ?`,
      [scope, this.now(), cap],
    ).map((row) => row.id);
  }

  /**
   * Writes a deterministic context row only when the evidence has none.
   *
   * Returns `true` when a row was written. Byte-identical to
   * {@link upsertEvidenceContext} for a fresh row; on an existing row it is a
   * no-op, so a replay never churns `updated_at` or the vector it embedded.
   */
  ensureDeterministicContext(input: UpsertEvidenceContextInput): boolean {
    const method = "ensureDeterministicContext";
    const evidenceId = requireText(input.evidenceId, method, "evidenceId");
    const scopeId = requireText(input.scopeId, method, "scopeId");
    if (this.hasEvidenceContext(scopeId, evidenceId)) return false;
    this.upsertEvidenceContext({ ...input, evidenceId, scopeId });
    return true;
  }

  /** Batch form of {@link ensureDeterministicContext}; returns rows written. */
  ensureDeterministicContexts(inputs: readonly UpsertEvidenceContextInput[]): number {
    let written = 0;
    for (const input of inputs) {
      try {
        if (this.ensureDeterministicContext(input)) written += 1;
      } catch {
        // A malformed candidate never stops the batch.
      }
    }
    return written;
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
   *
   * Wave 28's proposition layer is derived too, so all five of its tables are
   * cleared for the same scope.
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
      this.run("DELETE FROM subject_mentions WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM semantic_gain_edges WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM evidence_links WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM claim_facets WHERE scope_id = ?", [scope]);
      this.run("DELETE FROM traversal_traces WHERE scope_id = ?", [scope]);
      // Wave 35: the rare join-key index is derived from evidence content, so a
      // rebuild drops it with the other additive indices.
      this.run("DELETE FROM join_key_mentions WHERE scope_id = ?", [scope]);
    });
  }

  // ---- wave 28 additive proposition layer ----

  /**
   * Replaces every subject mention extracted for one evidence row.
   *
   * The delete-then-insert pair runs in one transaction, and each id is a
   * deterministic `sm_<sha256_16>` over the mention identity, so replaying the
   * same extraction writes exactly the same rows instead of growing the table.
   */
  upsertSubjectMentions(
    scopeId: string,
    evidenceId: string,
    mentions: readonly Omit<UpsertSubjectMentionInput, "scopeId" | "evidenceId">[],
    now?: number,
  ): number {
    const method = "upsertSubjectMentions";
    const scope = requireText(scopeId, method, "scopeId");
    const evidence = requireText(evidenceId, method, "evidenceId");
    const timestamp = this.now(now);
    return this.db.transaction(() => {
      this.run("DELETE FROM subject_mentions WHERE scope_id = ? AND evidence_id = ?", [
        scope,
        evidence,
      ]);
      const written = new Set<string>();
      for (const mention of mentions) {
        const sentenceIndex = requireInteger(mention.sentenceIndex, method, "sentenceIndex");
        const startOffset = requireInteger(mention.startOffset, method, "startOffset");
        const endOffset = requireInteger(mention.endOffset, method, "endOffset");
        const entityId = requireText(mention.entityId, method, "entityId");
        const surface = requireText(mention.surface, method, "surface");
        const mentionClass = requireMentionClass(mention.mentionClass, method);
        const providedNormalized =
          typeof mention.normalizedSurface === "string" ? mention.normalizedSurface.trim() : "";
        const normalizedSurface =
          providedNormalized.length > 0
            ? providedNormalized
            : normalizeValueText(surface) || surface.toLowerCase();
        const sentenceText =
          typeof mention.sentenceText === "string" ? mention.sentenceText : "";
        const id = `sm_${sha256Hex(
          [
            scope,
            evidence,
            String(sentenceIndex),
            String(startOffset),
            String(endOffset),
            entityId,
            mentionClass,
          ].join("\u0000"),
        ).slice(0, 16)}`;
        this.run(
          `INSERT INTO subject_mentions
           (id, scope_id, evidence_id, sentence_index, start_offset, end_offset, entity_id,
            surface, normalized_surface, mention_class, sentence_text, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             surface = excluded.surface,
             normalized_surface = excluded.normalized_surface,
             sentence_text = excluded.sentence_text,
             created_at = excluded.created_at`,
          [
            id,
            scope,
            evidence,
            sentenceIndex,
            startOffset,
            endOffset,
            entityId,
            surface,
            normalizedSurface,
            mentionClass,
            sentenceText,
            timestamp,
          ],
        );
        written.add(id);
      }
      return written.size;
    });
  }

  listSubjectMentionsByEntity(
    scopeId: string,
    entityIds: readonly string[],
    classes?: readonly SubjectMentionClass[],
    limit?: number,
  ): SubjectMentionRow[] {
    const method = "listSubjectMentionsByEntity";
    const scope = requireText(scopeId, method, "scopeId");
    const entities = uniqueExact(entityIds, Number.MAX_SAFE_INTEGER);
    if (entities.length === 0) return [];
    const conditions = [`scope_id = ?`, `entity_id IN (${placeholders(entities.length)})`];
    const params: unknown[] = [scope, ...entities];
    const classFilter = (classes ?? []).filter((value) =>
      SUBJECT_MENTION_CLASSES.includes(value),
    );
    if (classFilter.length > 0) {
      conditions.push(`mention_class IN (${placeholders(classFilter.length)})`);
      params.push(...classFilter);
    }
    // Wave 4 (perf, doc 21 §1.2): the bridge census only ever needs a bounded
    // head of the deterministic order, so the cap belongs in SQL (an index-only
    // seek that stops early) instead of materializing every mention row of the
    // entities and slicing in JavaScript. `undefined` keeps the legacy
    // unbounded read for callers that genuinely want the whole set.
    const bounded =
      typeof limit === "number" && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : undefined;
    if (bounded === 0) return [];
    const limitClause = bounded === undefined ? "" : " LIMIT ?";
    if (bounded !== undefined) params.push(bounded);
    return this.all<SubjectMentionDbRow>(
      // Wave 5 perf: the deterministic order is `entity_id, sentence_index,
      // start_offset, id`; `idx_subject_mentions_entity_order_v2` carries those
      // columns directly after the seek key, so a bounded read stops early
      // instead of sorting every mention of the requested entities. The plan is
      // left to SQLite (no INDEXED BY) so a database where the index was
      // dropped still answers instead of throwing "no such index".
      `SELECT * FROM subject_mentions
       WHERE ${conditions.join(" AND ")}
       ORDER BY entity_id ASC, sentence_index ASC, start_offset ASC, id ASC${limitClause}`,
      params,
    ).map((row) => this.toSubjectMention(row));
  }

  listSubjectMentionsByEvidence(
    scopeId: string,
    evidenceIds: readonly string[],
  ): SubjectMentionRow[] {
    const method = "listSubjectMentionsByEvidence";
    const scope = requireText(scopeId, method, "scopeId");
    const evidence = uniqueExact(evidenceIds, Number.MAX_SAFE_INTEGER);
    if (evidence.length === 0) return [];
    return this.all<SubjectMentionDbRow>(
      `SELECT * FROM subject_mentions
       WHERE scope_id = ? AND evidence_id IN (${placeholders(evidence.length)})
       ORDER BY evidence_id ASC, sentence_index ASC, start_offset ASC, id ASC`,
      [scope, ...evidence],
    ).map((row) => this.toSubjectMention(row));
  }

  /**
   * Wave 35 (Track 35-4) — the bridge-entity index for graph-based bridging.
   *
   * Counts, per `(entity_id, normalized_surface)`, the number of **distinct
   * documents** (`evidence_id`) carrying it and keeps only the pairs inside
   * `[minDf, maxDf]`. The default band is GBR's (`1 <= df <= 5`): `df = 1` is a
   * *unique* entity bridge for its document, while a pair shared by hundreds is
   * a hub the caller's `maxDf` cuts. `primary`/`explicit` mentions are the
   * default because an incidental mention of a common word is not a bridge
   * signal.
   *
   * Wave 37 (W37-1): junk surfaces — shorter than three characters, letterless,
   * a bilingual retrieval stopword or a bare number word — are filtered out
   * before the `limit` cap, so a stopword mention can never be grounded as a
   * bridge entity.
   *
   * The cap stays a bound on the *scan*, not only on the answer: the SQL layer
   * keeps `Math.max(4·limit, 2_000)` ordered rows and the junk filter plus the
   * caller's `limit` are applied to that oversample in JavaScript. The fourfold
   * oversample leaves room for rejected surfaces (a huge scope's `df = 1` band
   * is mostly unique names, and a stopword row can outrank a real bridge), while
   * `2_000` is the floor a small `limit` never drops below. Without it a
   * `68k`-chunk scope would materialize hundreds of thousands of `df = 1`
   * groups per recall; with it, memory stays bounded and the answer is exact
   * whenever the rejected share of the top oversample is under `75%`.
   */
  listBridgeEntityIndex(
    scopeId: string,
    options: ListBridgeEntityIndexOptions = {},
  ): BridgeEntityIndexRow[] {
    const method = "listBridgeEntityIndex";
    const scope = requireText(scopeId, method, "scopeId");
    const minDf =
      typeof options.minDf === "number" && Number.isFinite(options.minDf)
        ? Math.max(0, Math.floor(options.minDf))
        : 1;
    const maxDf =
      typeof options.maxDf === "number" && Number.isFinite(options.maxDf)
        ? Math.max(minDf, Math.floor(options.maxDf))
        : Math.max(minDf, 5);
    const limit =
      typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : 500;
    const classFilter = (options.classes ?? ["primary", "explicit"]).filter((value) =>
      SUBJECT_MENTION_CLASSES.includes(value),
    );
    if (classFilter.length === 0) return [];
    /**
     * Bounded oversample: the SQL scan keeps `Math.max(4·limit, 2_000)` ordered
     * groups so a huge `df = 1` band is never materialized in memory, and the
     * junk filter below still runs before the caller's `limit` is applied.
     */
    const sqlLimit = Math.max(limit * 4, 2_000);
    /**
     * Wave 37 (W37-1) — junk surfaces never reach the bridge index.
     *
     * Live SQLite inspection of Wave 35 snapshots found `subject_mentions`
     * carrying stopword entities (`auto:the`, df 132; `auto:two`, df 5, `"a"`
     * with df 3) inside this reader, so a grounded bridge name could be a
     * function word. {@link isBridgeJunkSurface} rejects them: a surface is a
     * bridge candidate only when it is at least three characters, carries a
     * letter, is not a bilingual retrieval stopword and is not a bare number
     * word. The structural length test runs in SQL; the rest runs here, and the
     * caller's `limit` is applied *after* the filter so a rejected row never
     * consumes a slot.
     */
    const rows = this.all<{
      entity_id: string;
      normalized_surface: string;
      surface: string;
      document_frequency: number;
      mention_count: number;
    }>(
      `SELECT entity_id, normalized_surface, MIN(surface) AS surface,
              COUNT(DISTINCT evidence_id) AS document_frequency,
              COUNT(*) AS mention_count
         FROM subject_mentions
        WHERE scope_id = ?
          AND mention_class IN (${placeholders(classFilter.length)})
          AND length(normalized_surface) >= ?
        GROUP BY entity_id, normalized_surface
       HAVING COUNT(DISTINCT evidence_id) BETWEEN ? AND ?
        ORDER BY COUNT(DISTINCT evidence_id) DESC, entity_id ASC, normalized_surface ASC
        LIMIT ?`,
      [scope, ...classFilter, MIN_BRIDGE_SURFACE_CHARS, minDf, maxDf, sqlLimit],
    );
    return rows
      .filter((row) => !isBridgeJunkSurface(row.normalized_surface))
      .slice(0, limit)
      .map((row) => ({
        entityId: row.entity_id,
        normalizedSurface: row.normalized_surface,
        documentFrequency: Number(row.document_frequency),
        mentionCount: Number(row.mention_count),
        surface: row.surface,
      }));
  }

  // ---- wave 35 join-key index (W35-J3) ----

  /**
   * Replaces every join-key mention extracted for one evidence row.
   *
   * Idempotent by construction: a row whose stored `content_hash` is already
   * the one the caller passed short-circuits with `0` before any write, so a
   * re-run of an unchanged chunk costs one indexed read and never churns
   * `created_at`. A changed hash deletes and re-inserts inside one
   * transaction, exactly like the subject-mention writer.
   */
  upsertJoinKeyMentions(
    scopeId: string,
    evidenceId: string,
    contentHash: string,
    mentions: readonly JoinKeyMentionInput[],
    now?: number,
  ): number {
    const method = "upsertJoinKeyMentions";
    const scope = requireText(scopeId, method, "scopeId");
    const evidence = requireText(evidenceId, method, "evidenceId");
    const hash = requireText(contentHash, method, "contentHash");
    const existing = this.get<{ content_hash: string }>(
      `SELECT content_hash FROM join_key_mentions
        WHERE scope_id = ? AND evidence_id = ? LIMIT 1`,
      [scope, evidence],
    );
    // `get()` yields `null` for a missing row, so the guard is truthiness, not
    // an `undefined` comparison.
    if (existing !== null && existing !== undefined && existing.content_hash === hash) return 0;
    const timestamp = this.now(now);
    return this.db.transaction(() => {
      this.run("DELETE FROM join_key_mentions WHERE scope_id = ? AND evidence_id = ?", [
        scope,
        evidence,
      ]);
      const written = new Set<string>();
      for (const mention of mentions) {
        const family = requireText(mention.family, method, "family").toLowerCase();
        const normalized = requireText(mention.normalized, method, "normalized");
        const surface = typeof mention.surface === "string" ? mention.surface.trim() : normalized;
        const startOffset = requireInteger(mention.startOffset, method, "startOffset");
        const id = `jk_${sha256Hex(
          [scope, evidence, family, normalized, String(startOffset)].join("\u0000"),
        ).slice(0, 16)}`;
        if (written.has(id)) continue;
        this.run(
          `INSERT INTO join_key_mentions
           (id, scope_id, evidence_id, family, normalized_key, surface, start_offset,
            content_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             surface = excluded.surface,
             content_hash = excluded.content_hash,
             created_at = excluded.created_at`,
          [id, scope, evidence, family, normalized, surface, startOffset, hash, timestamp],
        );
        written.add(id);
      }
      return written.size;
    });
  }

  listJoinKeyMentions(
    scopeId: string,
    options: ListJoinKeyMentionsOptions = {},
  ): JoinKeyMentionRow[] {
    const method = "listJoinKeyMentions";
    const scope = requireText(scopeId, method, "scopeId");
    const conditions = ["scope_id = ?"];
    const params: unknown[] = [scope];
    const families = uniqueExact(options.families ?? [], 8);
    if (families.length > 0) {
      conditions.push(`family IN (${placeholders(families.length)})`);
      params.push(...families.map((family) => family.toLowerCase()));
    }
    const keys = uniqueExact(options.normalizedKeys ?? [], Number.MAX_SAFE_INTEGER);
    if (keys.length > 0) {
      conditions.push(`normalized_key IN (${placeholders(keys.length)})`);
      params.push(...keys);
    }
    let sql = `SELECT * FROM join_key_mentions
       WHERE ${conditions.join(" AND ")}
       ORDER BY scope_id ASC, evidence_id ASC, family ASC, normalized_key ASC, start_offset ASC, id ASC`;
    if (typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0) {
      sql += " LIMIT ?";
      params.push(Math.floor(options.limit));
    }
    return this.all<JoinKeyMentionDbRow>(sql, params).map((row) => this.toJoinKeyMention(row));
  }

  countJoinKeyMentions(scopeId: string): number {
    const scope = requireText(scopeId, "countJoinKeyMentions", "scopeId");
    const row = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM join_key_mentions WHERE scope_id = ?",
      [scope],
    );
    return Number(row?.n ?? 0);
  }

  /**
   * Stores one symmetric semantic-gain edge.
   *
   * The pair is canonicalized to `src < dst` (the directional labels swap with
   * it), so scoring `A->B` and then `B->A` collides on the same primary key and
   * updates in place instead of double-counting. A self-edge is meaningless and
   * skipped.
   */
  upsertSemanticGainEdge(input: UpsertSemanticGainEdgeInput): void {
    const method = "upsertSemanticGainEdge";
    const scopeId = requireText(input.scopeId, method, "scopeId");
    const src = requireText(input.srcEvidenceId, method, "srcEvidenceId");
    const dst = requireText(input.dstEvidenceId, method, "dstEvidenceId");
    if (src === dst) return;
    const modelId = requireText(input.modelId, method, "modelId");
    const srcHash = requireText(input.srcContentHash, method, "srcContentHash");
    const dstHash = requireText(input.dstContentHash, method, "dstContentHash");
    const gain = clampUnit(input.gain);
    const forward = requireSemanticGainLabel(input.labelForward, method, "labelForward");
    const backward = requireSemanticGainLabel(input.labelBackward, method, "labelBackward");
    const integrity = optionalText(input.integrity) ?? DEFAULT_INTEGRITY;
    const reversed = src > dst;
    this.run(
      `INSERT INTO semantic_gain_edges
       (scope_id, src_evidence_id, dst_evidence_id, gain, label_forward, label_backward,
        model_id, src_content_hash, dst_content_hash, integrity, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_id, src_evidence_id, dst_evidence_id) DO UPDATE SET
         gain = excluded.gain,
         label_forward = excluded.label_forward,
         label_backward = excluded.label_backward,
         model_id = excluded.model_id,
         src_content_hash = excluded.src_content_hash,
         dst_content_hash = excluded.dst_content_hash,
         integrity = excluded.integrity,
         created_at = excluded.created_at`,
      [
        scopeId,
        reversed ? dst : src,
        reversed ? src : dst,
        gain,
        reversed ? backward : forward,
        reversed ? forward : backward,
        modelId,
        reversed ? dstHash : srcHash,
        reversed ? srcHash : dstHash,
        integrity,
        this.now(input.now),
      ],
    );
  }

  /**
   * Neighbours reachable out of `srcEvidenceIds`.
   *
   * By default each endpoint is validated against the live `evidence` table: an
   * edge is dropped when either stored content hash no longer matches the
   * current row, or when either endpoint is no longer `active`. When the
   * database has no `evidence` table at all there is nothing to validate
   * against, so the edges are returned as stored.
   */
  listSemanticGainNeighbors(
    scopeId: string,
    srcEvidenceIds: readonly string[],
    options: ListSemanticGainNeighborsOptions = {},
  ): SemanticGainEdgeRow[] {
    const method = "listSemanticGainNeighbors";
    const scope = requireText(scopeId, method, "scopeId");
    const sources = uniqueExact(srcEvidenceIds, Number.MAX_SAFE_INTEGER);
    if (sources.length === 0) return [];
    const conditions = [
      `g.scope_id = ?`,
      `g.src_evidence_id IN (${placeholders(sources.length)})`,
    ];
    const params: unknown[] = [scope, ...sources];
    if (options.excludeUntrusted === true) {
      conditions.push(`g.integrity <> ?`);
      params.push(UNTRUSTED_INTEGRITY);
    }
    if (options.validateHashes !== false && tableExists(this.db, "evidence")) {
      conditions.push(
        `EXISTS (SELECT 1 FROM evidence s
                 WHERE s.id = g.src_evidence_id AND s.scope_id = g.scope_id
                   AND s.status = 'active' AND s.content_hash = g.src_content_hash)`,
      );
      conditions.push(
        `EXISTS (SELECT 1 FROM evidence d
                 WHERE d.id = g.dst_evidence_id AND d.scope_id = g.scope_id
                   AND d.status = 'active' AND d.content_hash = g.dst_content_hash)`,
      );
    }
    let sql = `SELECT g.* FROM semantic_gain_edges g
       WHERE ${conditions.join(" AND ")}
       ORDER BY g.src_evidence_id ASC, g.gain DESC, g.dst_evidence_id ASC`;
    if (typeof options.limit === "number" && options.limit > 0) {
      sql += " LIMIT ?";
      params.push(Math.floor(options.limit));
    }
    return this.all<SemanticGainEdgeDbRow>(sql, params).map((row) => this.toSemanticGainEdge(row));
  }

  countSemanticGainEdges(scopeId: string): number {
    const scope = requireText(scopeId, "countSemanticGainEdges", "scopeId");
    const row = this.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM semantic_gain_edges WHERE scope_id = ?",
      [scope],
    );
    return Number(row?.n ?? 0);
  }

  /**
   * Stores one evidence-to-evidence link and returns its deterministic
   * `el2_<sha256_16>` id. A self-link is skipped and returns `""` because no
   * row was written.
   */
  upsertEvidenceLink(input: UpsertEvidenceLinkInput): string {
    const method = "upsertEvidenceLink";
    const scopeId = requireText(input.scopeId, method, "scopeId");
    const src = requireText(input.srcEvidenceId, method, "srcEvidenceId");
    const dst = requireText(input.dstEvidenceId, method, "dstEvidenceId");
    const kind = requireEvidenceLinkKind(input.kind, method);
    if (src === dst) return "";
    const relationId = optionalText(input.relationId);
    const entityId = optionalText(input.entityId);
    const confidence = clampUnit(input.confidence);
    const integrity = optionalText(input.integrity) ?? DEFAULT_INTEGRITY;
    const predicate = optionalText(input.predicate);
    const sentenceOffset =
      typeof input.sentenceOffset === "number" && Number.isFinite(input.sentenceOffset)
        ? Math.floor(input.sentenceOffset)
        : null;
    const id = `el2_${sha256Hex(
      [scopeId, src, dst, kind, relationId ?? "", entityId ?? ""].join("\u0000"),
    ).slice(0, 16)}`;
    this.run(
      `INSERT INTO evidence_links
       (id, scope_id, src_evidence_id, dst_evidence_id, kind, relation_id, entity_id,
        predicate, sentence_offset, confidence, integrity, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         predicate = excluded.predicate,
         sentence_offset = excluded.sentence_offset,
         confidence = excluded.confidence,
         integrity = excluded.integrity,
         created_at = excluded.created_at`,
      [
        id,
        scopeId,
        src,
        dst,
        kind,
        relationId,
        entityId,
        predicate,
        sentenceOffset,
        confidence,
        integrity,
        this.now(input.now),
      ],
    );
    return id;
  }

  listEvidenceLinksFrom(
    scopeId: string,
    srcEvidenceIds: readonly string[],
    options: ListEvidenceLinksOptions = {},
  ): EvidenceLinkRow[] {
    const method = "listEvidenceLinksFrom";
    const scope = requireText(scopeId, method, "scopeId");
    const sources = uniqueExact(srcEvidenceIds, Number.MAX_SAFE_INTEGER);
    if (sources.length === 0) return [];
    const conditions = [`scope_id = ?`, `src_evidence_id IN (${placeholders(sources.length)})`];
    const params: unknown[] = [scope, ...sources];
    if (options.kind !== undefined) {
      conditions.push("kind = ?");
      params.push(requireEvidenceLinkKind(options.kind, method));
    }
    if (options.excludeUntrusted === true) {
      conditions.push("integrity <> ?");
      params.push(UNTRUSTED_INTEGRITY);
    }
    let sql = `SELECT * FROM evidence_links
       WHERE ${conditions.join(" AND ")}
       ORDER BY src_evidence_id ASC, dst_evidence_id ASC, kind ASC, id ASC`;
    if (typeof options.limit === "number" && options.limit > 0) {
      sql += " LIMIT ?";
      params.push(Math.floor(options.limit));
    }
    return this.all<EvidenceLinkDbRow>(sql, params).map((row) => this.toEvidenceLink(row));
  }

  /**
   * Stores one claim facet under a deterministic `cf_<sha256_16>` id derived
   * from `(scopeId, subjectEntityId, claimKey, contentHash)`.
   *
   * Re-upserting the same claim value updates the row in place and keeps a
   * previously recorded `supersedesClaimId` (and `beliefId`) when the replay
   * omits it, so a replayed extraction never erases the supersession chain.
   */
  upsertClaimFacet(input: UpsertClaimFacetInput): ClaimFacetRow {
    const method = "upsertClaimFacet";
    const scopeId = requireText(input.scopeId, method, "scopeId");
    const evidenceId = requireText(input.evidenceId, method, "evidenceId");
    const subjectEntityId = requireText(input.subjectEntityId, method, "subjectEntityId");
    const claimKey = requireText(input.claimKey, method, "claimKey");
    const attribute = requireText(input.attribute, method, "attribute");
    const contentHash = requireText(input.contentHash, method, "contentHash");
    const beliefId = optionalText(input.beliefId);
    const valueSummary = optionalText(input.valueSummary);
    const supersedesClaimId = optionalText(input.supersedesClaimId);
    const now = this.now(input.now);
    const id = `cf_${sha256Hex(
      [scopeId, subjectEntityId, claimKey, contentHash].join("\u0000"),
    ).slice(0, 16)}`;
    this.run(
      `INSERT INTO claim_facets
       (id, scope_id, evidence_id, belief_id, subject_entity_id, claim_key, attribute,
        value_summary, supersedes_claim_id, content_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         evidence_id = excluded.evidence_id,
         belief_id = COALESCE(excluded.belief_id, claim_facets.belief_id),
         attribute = excluded.attribute,
         value_summary = excluded.value_summary,
         supersedes_claim_id = COALESCE(excluded.supersedes_claim_id, claim_facets.supersedes_claim_id)`,
      [
        id,
        scopeId,
        evidenceId,
        beliefId,
        subjectEntityId,
        claimKey,
        attribute,
        valueSummary,
        supersedesClaimId,
        contentHash,
        now,
      ],
    );
    const row = this.get<ClaimFacetDbRow>("SELECT * FROM claim_facets WHERE id = ?", [id]);
    if (!row) throw new Error(`${method}: insert failed`);
    return this.toClaimFacet(row);
  }

  listClaimFacets(
    scopeId: string,
    options: ListClaimFacetsOptions = {},
  ): ClaimFacetRow[] {
    const scope = requireText(scopeId, "listClaimFacets", "scopeId");
    const conditions = ["scope_id = ?"];
    const params: unknown[] = [scope];
    if (options.evidenceIds !== undefined) {
      const evidence = uniqueExact(options.evidenceIds, Number.MAX_SAFE_INTEGER);
      if (evidence.length === 0) return [];
      conditions.push(`evidence_id IN (${placeholders(evidence.length)})`);
      params.push(...evidence);
    }
    const subjectEntityId = optionalText(options.subjectEntityId);
    if (subjectEntityId) {
      conditions.push("subject_entity_id = ?");
      params.push(subjectEntityId);
    }
    const claimKey = optionalText(options.claimKey);
    if (claimKey) {
      conditions.push("claim_key = ?");
      params.push(claimKey);
    }
    return this.all<ClaimFacetDbRow>(
      `SELECT * FROM claim_facets
       WHERE ${conditions.join(" AND ")}
       ORDER BY subject_entity_id ASC, claim_key ASC, created_at DESC, id ASC`,
      params,
    ).map((row) => this.toClaimFacet(row));
  }

  /** The most recently recorded facet for one subject/claim pair. */
  findStandingClaimFacet(
    scopeId: string,
    subjectEntityId: string,
    claimKey: string,
  ): ClaimFacetRow | undefined {
    const method = "findStandingClaimFacet";
    const scope = requireText(scopeId, method, "scopeId");
    const subject = requireText(subjectEntityId, method, "subjectEntityId");
    const key = requireText(claimKey, method, "claimKey");
    const row = this.get<ClaimFacetDbRow>(
      `SELECT * FROM claim_facets
       WHERE scope_id = ? AND subject_entity_id = ? AND claim_key = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [scope, subject, key],
    );
    return row ? this.toClaimFacet(row) : undefined;
  }

  /**
   * Records one traversal trace. The id is deterministic over the query, the
   * policy, the touched evidence set and the timestamp, so replaying the same
   * measurement updates the row instead of double-counting the audit trail.
   */
  recordTraversalTrace(input: RecordTraversalTraceInput): TraversalTraceRow {
    const method = "recordTraversalTrace";
    const scopeId = requireText(input.scopeId, method, "scopeId");
    const queryHash = requireText(input.queryHash, method, "queryHash");
    const policyJson = requireText(input.policyJson, method, "policyJson");
    const evidenceIds = uniqueExact(input.evidenceIds, Number.MAX_SAFE_INTEGER);
    const reasonCodes = uniqueExact(input.reasonCodes, Number.MAX_SAFE_INTEGER);
    const now = this.now(input.now);
    const confidence = clampUnit(input.confidence);
    const tau = Number.isFinite(input.tau) ? input.tau : 0;
    const rounds =
      typeof input.rounds === "number" && Number.isFinite(input.rounds)
        ? Math.max(0, Math.floor(input.rounds))
        : 0;
    const llmCalls =
      typeof input.llmCalls === "number" && Number.isFinite(input.llmCalls)
        ? Math.max(0, Math.floor(input.llmCalls))
        : 0;
    const id = `tt_${sha256Hex(
      [
        scopeId,
        queryHash,
        policyJson,
        reasonCodes.join("\u0001"),
        evidenceIds.join("\u0001"),
        String(now),
      ].join("\u0000"),
    ).slice(0, 16)}`;
    const reasonCodesJson = JSON.stringify(reasonCodes);
    const evidenceIdsJson = JSON.stringify(evidenceIds);
    const beyondReachability = reasonCodes.includes("beyond_reachability") ? 1 : 0;
    this.run(
      `INSERT INTO traversal_traces
       (id, scope_id, query_hash, confidence, tau, policy_json, reason_codes_json, rounds,
        llm_calls, evidence_ids_json, beyond_reachability, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         confidence = excluded.confidence,
         tau = excluded.tau,
         rounds = excluded.rounds,
         llm_calls = excluded.llm_calls,
         beyond_reachability = excluded.beyond_reachability`,
      [
        id,
        scopeId,
        queryHash,
        confidence,
        tau,
        policyJson,
        reasonCodesJson,
        rounds,
        llmCalls,
        evidenceIdsJson,
        beyondReachability,
        now,
      ],
    );
    return {
      id,
      scopeId,
      queryHash,
      confidence,
      tau,
      policyJson,
      reasonCodes,
      rounds,
      llmCalls,
      evidenceIds,
      createdAt: now,
    };
  }

  listTraversalTraces(scopeId: string, limit = DEFAULT_TRACE_LIMIT): TraversalTraceRow[] {
    const scope = requireText(scopeId, "listTraversalTraces", "scopeId");
    const bounded = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_TRACE_LIMIT;
    return this.all<TraversalTraceDbRow>(
      `SELECT * FROM traversal_traces
       WHERE scope_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      [scope, bounded],
    ).map((row) => this.toTraversalTrace(row));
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
    // Wave 28 rows that name the entity dangle once it is gone.
    this.run("DELETE FROM subject_mentions WHERE scope_id = ? AND entity_id = ?", [
      row.scope_id,
      row.id,
    ]);
    this.run("DELETE FROM evidence_links WHERE scope_id = ? AND entity_id = ?", [
      row.scope_id,
      row.id,
    ]);
    this.run("DELETE FROM claim_facets WHERE scope_id = ? AND subject_entity_id = ?", [
      row.scope_id,
      row.id,
    ]);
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

  private toSubjectMention(row: SubjectMentionDbRow): SubjectMentionRow {
    return {
      id: row.id,
      scopeId: row.scope_id,
      evidenceId: row.evidence_id,
      sentenceIndex: Number(row.sentence_index),
      startOffset: Number(row.start_offset),
      endOffset: Number(row.end_offset),
      entityId: row.entity_id,
      surface: row.surface,
      normalizedSurface: row.normalized_surface,
      mentionClass: row.mention_class as SubjectMentionClass,
      sentenceText: row.sentence_text,
      createdAt: Number(row.created_at),
    };
  }

  private toJoinKeyMention(row: JoinKeyMentionDbRow): JoinKeyMentionRow {
    return {
      id: row.id,
      scopeId: row.scope_id,
      evidenceId: row.evidence_id,
      family: row.family,
      normalizedKey: row.normalized_key,
      surface: row.surface,
      startOffset: Number(row.start_offset),
      contentHash: row.content_hash,
      createdAt: Number(row.created_at),
    };
  }

  private toSemanticGainEdge(row: SemanticGainEdgeDbRow): SemanticGainEdgeRow {
    return {
      scopeId: row.scope_id,
      srcEvidenceId: row.src_evidence_id,
      dstEvidenceId: row.dst_evidence_id,
      gain: Number(row.gain),
      labelForward: row.label_forward as SemanticGainLabel,
      labelBackward: row.label_backward as SemanticGainLabel,
      modelId: row.model_id,
      srcContentHash: row.src_content_hash,
      dstContentHash: row.dst_content_hash,
      integrity: row.integrity,
      createdAt: Number(row.created_at),
    };
  }

  private toEvidenceLink(row: EvidenceLinkDbRow): EvidenceLinkRow {
    const relationId = row.relation_id ?? undefined;
    const entityId = row.entity_id ?? undefined;
    const predicate = row.predicate ?? undefined;
    const sentenceOffset =
      typeof row.sentence_offset === "number" ? Number(row.sentence_offset) : undefined;
    return {
      id: row.id,
      scopeId: row.scope_id,
      srcEvidenceId: row.src_evidence_id,
      dstEvidenceId: row.dst_evidence_id,
      kind: row.kind as EvidenceLinkKind,
      ...(relationId ? { relationId } : {}),
      ...(entityId ? { entityId } : {}),
      ...(predicate ? { predicate } : {}),
      ...(sentenceOffset !== undefined ? { sentenceOffset } : {}),
      confidence: Number(row.confidence),
      integrity: row.integrity,
      createdAt: Number(row.created_at),
    };
  }

  private toClaimFacet(row: ClaimFacetDbRow): ClaimFacetRow {
    const beliefId = row.belief_id ?? undefined;
    const valueSummary = row.value_summary ?? undefined;
    const supersedesClaimId = row.supersedes_claim_id ?? undefined;
    return {
      id: row.id,
      scopeId: row.scope_id,
      evidenceId: row.evidence_id,
      ...(beliefId ? { beliefId } : {}),
      subjectEntityId: row.subject_entity_id,
      claimKey: row.claim_key,
      attribute: row.attribute,
      ...(valueSummary ? { valueSummary } : {}),
      ...(supersedesClaimId ? { supersedesClaimId } : {}),
      contentHash: row.content_hash,
      createdAt: Number(row.created_at),
    };
  }

  private toTraversalTrace(row: TraversalTraceDbRow): TraversalTraceRow {
    return {
      id: row.id,
      scopeId: row.scope_id,
      queryHash: row.query_hash,
      confidence: Number(row.confidence),
      tau: Number(row.tau),
      policyJson: row.policy_json,
      reasonCodes: parseStringArray(row.reason_codes_json),
      rounds: Number(row.rounds),
      llmCalls: Number(row.llm_calls),
      evidenceIds: parseStringArray(row.evidence_ids_json),
      createdAt: Number(row.created_at),
    };
  }
}
