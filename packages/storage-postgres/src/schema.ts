/**
 * Normative Postgres 16+ DDL for the Cortex v2 institutional hub.
 *
 * The schema mirrors the embedded SQLite schema of `@mocaos/cortex-core` 1:1
 * on names and semantics; only the physical types change (`INTEGER` epoch-ms →
 * `bigint`, `BLOB` → `bytea`, `0/1` → `boolean`, FTS5 → generated `tsvector`)
 * exactly as `docs/v2/11-HUB-SCALE-AND-RUST-CORE.md` §3.1 prescribes.
 *
 * That parity is not only the doc 02 core tables: the additive Wave 27-38
 * derived surfaces (`subject_mentions`, `semantic_gain_edges`, `evidence_links`,
 * `claim_facets`, `traversal_traces`, `enrichment_state`, `entity_degrees`,
 * `evidence_context`, `triple_vectors`, `entity_vectors`, `synonym_edges`,
 * `community_summaries`, `community_summary_vectors`, `join_key_mentions`,
 * `entity_aliases`, `import_checkpoints`) and the Wave 4/Wave 7 covering and
 * partial belief indexes are part of the same 1:1 mapping, because a hub scope
 * that cannot scrub them is not an erasure-complete hub
 * (`hub.export_roundtrip`, `adapter.deletion_13`).
 *
 * Every statement is idempotent (`IF NOT EXISTS` / `CREATE OR REPLACE`), so
 * `migrate()` may run on every boot. The only interpolated value is a
 * validated integer embedding dimension (`vector(dim)` cannot be bound as a
 * parameter in Postgres); every user-supplied value is bound as `$n`.
 */

import { normalizeValueKey } from "@mocaos/cortex-core";

/** Default embedding dimension for the canonical 384-d institutional store. */
export const DEFAULT_EMBEDDING_DIM = 384;

/**
 * Additive Wave 27-38 derived tables the hub must create, scrub and export in
 * lockstep with the embedded store. Enumerated once so `forget()` and the
 * parity tests cannot drift from the DDL below.
 */
export const ADDITIVE_DERIVED_TABLES = [
  "enrichment_state",
  "evidence_context",
  "entity_vectors",
  "triple_vectors",
  "synonym_edges",
  "community_summaries",
  "community_summary_vectors",
  "join_key_mentions",
  "entity_aliases",
  "subject_mentions",
  "semantic_gain_edges",
  "evidence_links",
  "claim_facets",
  "traversal_traces",
  "entity_degrees",
  "import_checkpoints",
] as const;

export type AdditiveDerivedTable = (typeof ADDITIVE_DERIVED_TABLES)[number];

/**
 * pgvector refuses HNSW indexes above 2,000 dimensions; dimensions above that
 * still work for exact scans, so the ceiling is only enforced for the index.
 */
export const MAX_INDEXABLE_DIM = 2000;

export class PostgresSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostgresSchemaError";
  }
}

/** Validate an embedding dimension before it is interpolated into DDL. */
export function assertEmbeddingDim(dim: number): number {
  if (!Number.isInteger(dim) || dim < 1 || dim > 16000) {
    throw new PostgresSchemaError(
      `embedding dim must be an integer in [1, 16000]; received ${String(dim)}`,
    );
  }
  return dim;
}

const DDL = String.raw`
CREATE EXTENSION IF NOT EXISTS vector;

-- Folded lexemes: mirrors doc 02 §6.2 steps 1-7 well enough for rank agreement.
CREATE OR REPLACE FUNCTION cortex_fold(input text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $fold$
  SELECT lower(translate(coalesce(input, ''), 'äöüÄÖÜß', 'aousAOUS'));
$fold$;

-- Append-only guard shared by audit_log / audit_checkpoints.
CREATE OR REPLACE FUNCTION cortex_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $guard$
BEGIN
  RAISE EXCEPTION 'cortex: % is append-only', TG_TABLE_NAME;
END;
$guard$;

CREATE TABLE IF NOT EXISTS scopes (
  scope_id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('private', 'team', 'org')),
  parent_scope_id text REFERENCES scopes(scope_id),
  policy_json text NOT NULL,
  created_at bigint NOT NULL,
  created_by text NOT NULL
);

CREATE TABLE IF NOT EXISTS principals (
  principal_id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('human', 'agent', 'curator', 'service')),
  public_key_pem text NOT NULL,
  private_key_pem text NOT NULL,
  key_id text NOT NULL,
  machine_id text,
  owner_principal_id text,
  revoked_at bigint,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS principals_owner_idx ON principals(owner_principal_id);

CREATE TABLE IF NOT EXISTS evidence (
  evidence_id text PRIMARY KEY,
  scope_id text NOT NULL REFERENCES scopes(scope_id),
  content_sha256 text NOT NULL,
  content text,
  source_uri text,
  source_class text NOT NULL,
  recorded_by text NOT NULL,
  asserted_by text NOT NULL,
  retrieved_at bigint NOT NULL,
  valid_at bigint,
  recorded_at bigint NOT NULL,
  expired_at bigint,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retracted')),
  integrity_level text NOT NULL,
  embedder_id text NOT NULL,
  dim integer NOT NULL,
  crypto_shred boolean NOT NULL DEFAULT true,
  key_id text,
  signature text NOT NULL,
  seq bigint NOT NULL,
  metadata_json text,
  media_json text,
  -- App-computed normalizeValueKey(content): the hub-side tombstone join key.
  value_hash text,
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig, cortex_fold(coalesce(content, ''))), 'B')
  ) STORED,
  UNIQUE (scope_id, seq)
);
CREATE INDEX IF NOT EXISTS evidence_scope_seq_idx ON evidence(scope_id, seq);
CREATE INDEX IF NOT EXISTS evidence_scope_status_idx ON evidence(scope_id, status);
CREATE INDEX IF NOT EXISTS evidence_scope_value_idx ON evidence(scope_id, value_hash);
CREATE INDEX IF NOT EXISTS evidence_tsv_gin ON evidence USING gin (tsv);
-- Postgres has no default GIN operator class for text, so a composite
-- gin (scope_id, tsv) index is not creatable without btree_gin/pg_trgm. The
-- planner bitmap-ANDs this partial tsv GIN with the btree evidence_scope_*
-- indexes instead, keeping the package dependent on pgvector only.
CREATE INDEX IF NOT EXISTS evidence_tsv_active_gin
  ON evidence USING gin (tsv) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS encryption_keys (
  key_id text PRIMARY KEY,
  scope_id text NOT NULL,
  evidence_id text NOT NULL,
  key_hex text NOT NULL,
  ciphertext_b64 text NOT NULL,
  iv_b64 text NOT NULL,
  tag_b64 text NOT NULL,
  destroyed_at bigint,
  destroyed_by text,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS encryption_keys_evidence_idx ON encryption_keys(evidence_id);
CREATE INDEX IF NOT EXISTS encryption_keys_scope_idx ON encryption_keys(scope_id);

CREATE TABLE IF NOT EXISTS vectors (
  owner_id text PRIMARY KEY,
  owner_type text NOT NULL CHECK (owner_type IN ('evidence', 'belief')),
  scope_id text NOT NULL,
  embedder_id text NOT NULL,
  dim integer NOT NULL,
  vec vector(__CORTEX_DIM__),
  binary_bits bytea NOT NULL,
  int8_bits bytea,
  float_bits bytea
);
CREATE INDEX IF NOT EXISTS vectors_scope_embedder_idx ON vectors(scope_id, embedder_id);
CREATE INDEX IF NOT EXISTS vectors_scope_binary_idx
  ON vectors(scope_id, embedder_id) WHERE binary_bits IS NOT NULL;
CREATE INDEX IF NOT EXISTS vectors_vec_hnsw_idx
  ON vectors USING hnsw (vec vector_cosine_ops)
  WITH (m = 16, ef_construction = 200)
  WHERE vec IS NOT NULL;

CREATE TABLE IF NOT EXISTS beliefs (
  belief_id text PRIMARY KEY,
  scope_id text NOT NULL REFERENCES scopes(scope_id),
  kind text NOT NULL,
  claim_key text NOT NULL,
  content text NOT NULL,
  content_hash text NOT NULL,
  normalized_content text NOT NULL,
  normalized_claim text NOT NULL,
  integrity_level text NOT NULL,
  standing text NOT NULL CHECK (
    standing IN ('proposed', 'corroborated', 'accepted', 'contested', 'superseded', 'retracted')
  ),
  author_principal_id text NOT NULL,
  owner_principal_id text NOT NULL,
  builder_model text,
  builder_endpoint text,
  valid_at bigint,
  invalid_at bigint,
  recorded_at bigint NOT NULL,
  expired_at bigint,
  superseded_by text,
  payload_hash text NOT NULL,
  signature text NOT NULL,
  seq bigint NOT NULL,
  metadata_json text,
  -- normalizeValueKey(content) and normalizeClaimValueKey(claimKey, content).
  value_hash text,
  claim_value_hash text,
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple'::regconfig, cortex_fold(coalesce(claim_key, ''))), 'A')
    || setweight(to_tsvector('simple'::regconfig, cortex_fold(coalesce(content, ''))), 'B')
  ) STORED,
  UNIQUE (scope_id, seq)
);
CREATE INDEX IF NOT EXISTS beliefs_scope_claim_idx ON beliefs(scope_id, claim_key);
CREATE INDEX IF NOT EXISTS beliefs_scope_standing_idx ON beliefs(scope_id, standing);
CREATE INDEX IF NOT EXISTS beliefs_scope_seq_idx ON beliefs(scope_id, seq);
CREATE INDEX IF NOT EXISTS beliefs_scope_value_idx ON beliefs(scope_id, value_hash, claim_value_hash);
-- Wave 4 (perf): the per-assertion idempotency and supersede lookups read the
-- live rows of one claim key in seq order. The covering trailing seq keeps
-- that ORDER BY an index scan instead of a per-claim sort.
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_claim_seq ON beliefs(scope_id, claim_key, seq);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_normclaim_seq
  ON beliefs(scope_id, normalized_claim, seq);
-- Wave 7 (perf): partial indexes for contested-surface dispute discovery,
-- mirroring the embedded SQLite predicates verbatim. strpos() is immutable,
-- so Postgres accepts it in a partial-index predicate just as SQLite accepts
-- instr(); the planner can therefore prove the predicate on every probe.
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_contested
  ON beliefs(scope_id, belief_id)
  WHERE standing = 'contested' AND expired_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_contradicts
  ON beliefs(scope_id, belief_id)
  WHERE metadata_json IS NOT NULL
    AND strpos(metadata_json, 'contradictsBeliefIds') > 0
    AND standing NOT IN ('retracted', 'superseded')
    AND expired_at IS NULL;
CREATE INDEX IF NOT EXISTS beliefs_tsv_gin ON beliefs USING gin (tsv);
CREATE INDEX IF NOT EXISTS beliefs_tsv_live_gin
  ON beliefs USING gin (tsv) WHERE standing NOT IN ('retracted', 'superseded');

CREATE TABLE IF NOT EXISTS derivations (
  child_id text NOT NULL,
  parent_type text NOT NULL CHECK (parent_type IN ('evidence', 'belief')),
  parent_id text NOT NULL,
  edge_strength text NOT NULL CHECK (edge_strength IN ('strict', 'weak')),
  scope_id text NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (child_id, parent_id)
);
CREATE INDEX IF NOT EXISTS derivations_scope_child_idx ON derivations(scope_id, child_id);
CREATE INDEX IF NOT EXISTS derivations_parent_idx ON derivations(parent_type, parent_id);

CREATE TABLE IF NOT EXISTS entities (
  entity_id text PRIMARY KEY,
  scope_id text NOT NULL,
  name text NOT NULL,
  normalized_name text NOT NULL,
  kind text,
  created_at bigint NOT NULL,
  created_by text NOT NULL,
  UNIQUE (scope_id, normalized_name, kind)
);
CREATE INDEX IF NOT EXISTS entities_scope_name_idx ON entities(scope_id, normalized_name);

CREATE TABLE IF NOT EXISTS entity_links (
  link_id text PRIMARY KEY,
  scope_id text NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('evidence', 'belief')),
  subject_id text NOT NULL,
  entity_id text NOT NULL,
  relation text NOT NULL,
  created_at bigint NOT NULL,
  UNIQUE (scope_id, subject_id, entity_id, relation)
);
CREATE INDEX IF NOT EXISTS entity_links_subject_idx ON entity_links(scope_id, subject_type, subject_id);
CREATE INDEX IF NOT EXISTS entity_links_entity_idx ON entity_links(scope_id, entity_id);

CREATE TABLE IF NOT EXISTS auto_entity_links (
  scope_id text NOT NULL,
  normalized_name text NOT NULL,
  display_name text NOT NULL,
  owner_id text NOT NULL,
  weight real NOT NULL DEFAULT 1.0,
  is_title boolean NOT NULL DEFAULT false,
  PRIMARY KEY (scope_id, normalized_name, owner_id)
);
CREATE INDEX IF NOT EXISTS auto_entity_links_scope_name_idx ON auto_entity_links(scope_id, normalized_name);
CREATE INDEX IF NOT EXISTS auto_entity_links_owner_idx ON auto_entity_links(scope_id, owner_id);

CREATE TABLE IF NOT EXISTS auto_entity_stats (
  scope_id text NOT NULL,
  normalized_name text NOT NULL,
  doc_freq integer NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, normalized_name)
);

CREATE TABLE IF NOT EXISTS relations (
  relation_id text PRIMARY KEY,
  scope_id text NOT NULL,
  from_entity_id text NOT NULL,
  to_entity_id text NOT NULL,
  predicate text NOT NULL,
  belief_id text,
  weight real,
  created_at bigint NOT NULL,
  UNIQUE (scope_id, from_entity_id, to_entity_id, predicate)
);
CREATE INDEX IF NOT EXISTS relations_scope_from_idx ON relations(scope_id, from_entity_id);
CREATE INDEX IF NOT EXISTS relations_belief_idx ON relations(belief_id);

CREATE TABLE IF NOT EXISTS tombstones (
  tombstone_id text PRIMARY KEY,
  scope_id text NOT NULL,
  value_hash text NOT NULL,
  target_id text,
  reason text NOT NULL,
  signed_by text NOT NULL,
  signature text NOT NULL,
  created_at bigint NOT NULL,
  seq bigint NOT NULL,
  UNIQUE (scope_id, value_hash)
);
CREATE INDEX IF NOT EXISTS tombstones_scope_seq_idx ON tombstones(scope_id, seq);

CREATE TABLE IF NOT EXISTS audit_log (
  seq bigint PRIMARY KEY,
  scope_id text NOT NULL,
  entry_type text NOT NULL,
  target_id text,
  payload_hash text NOT NULL,
  prev_hash text NOT NULL,
  entry_hash text NOT NULL UNIQUE,
  signature text NOT NULL,
  signed_by text NOT NULL,
  created_at bigint NOT NULL,
  metadata_json text
);
CREATE INDEX IF NOT EXISTS audit_log_scope_seq_idx ON audit_log(scope_id, seq);

CREATE TABLE IF NOT EXISTS audit_checkpoints (
  seq bigint PRIMARY KEY,
  scope_id text NOT NULL,
  head_hash text NOT NULL,
  signature text NOT NULL,
  signed_by text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS work_orders (
  work_order_id text PRIMARY KEY,
  scope_id text NOT NULL,
  kind text NOT NULL,
  operation_json text NOT NULL,
  status text NOT NULL CHECK (
    status IN ('open', 'claimed', 'done', 'cancelled', 'failed')
  ),
  created_by text NOT NULL,
  created_at bigint NOT NULL,
  lease_owner text,
  lease_expires_at bigint,
  heartbeat_at bigint,
  attempt integer NOT NULL DEFAULT 0,
  result_json text,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS work_orders_scope_status_idx
  ON work_orders(scope_id, status, created_at);
CREATE INDEX IF NOT EXISTS work_orders_lease_idx
  ON work_orders(scope_id, status, lease_expires_at);

CREATE TABLE IF NOT EXISTS watches (
  watch_id text PRIMARY KEY,
  scope_id text NOT NULL,
  query text NOT NULL,
  active boolean NOT NULL,
  created_by text NOT NULL,
  created_at bigint NOT NULL,
  last_seen_seq bigint NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS watches_scope_active_idx ON watches(scope_id, active);

CREATE TABLE IF NOT EXISTS watch_events (
  event_id text PRIMARY KEY,
  watch_id text NOT NULL,
  scope_id text NOT NULL,
  event_type text NOT NULL,
  target_id text NOT NULL,
  summary text NOT NULL,
  seq bigint NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS watch_events_watch_idx ON watch_events(watch_id, seq);

CREATE TABLE IF NOT EXISTS intents (
  intent_id text PRIMARY KEY,
  scope_id text NOT NULL,
  subject text NOT NULL,
  content text NOT NULL,
  created_by text NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  active boolean NOT NULL
);
CREATE INDEX IF NOT EXISTS intents_scope_active_idx ON intents(scope_id, active);

CREATE TABLE IF NOT EXISTS handoffs (
  handoff_id text PRIMARY KEY,
  scope_id text NOT NULL,
  from_principal text NOT NULL,
  to_principal text NOT NULL,
  belief_ids_json text NOT NULL,
  note text,
  created_at bigint NOT NULL,
  signature text NOT NULL
);

CREATE TABLE IF NOT EXISTS replica_heads (
  scope_id text PRIMARY KEY,
  last_seq bigint NOT NULL,
  region text,
  last_receipt_at bigint,
  updated_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS deletion_receipts (
  receipt_id text PRIMARY KEY,
  schema_version text NOT NULL DEFAULT 'cortex/erasure-receipt@1',
  scope_id text NOT NULL,
  requested_by text,
  subject text NOT NULL,
  targets_json text NOT NULL,
  normalized_keys_json text NOT NULL,
  tombstones_json text NOT NULL,
  retracted_json text NOT NULL,
  survivors_json text NOT NULL,
  crypto_shredded boolean NOT NULL,
  audit_seq bigint,
  audit_entry_hash text,
  replica text NOT NULL,
  receipt_at bigint NOT NULL,
  signature text NOT NULL,
  UNIQUE (scope_id, subject, replica)
);
CREATE INDEX IF NOT EXISTS deletion_receipts_subject_idx
  ON deletion_receipts(scope_id, subject, replica);

-- ---------------------------------------------------------------------------
-- Wave 27-38 additive tables.
--
-- These are derived, rebuildable rows (proposition layer, vector indices,
-- provenance edges, traversal traces, degree cache, import checkpoints). They
-- mirror the embedded SQLite schema column-for-column and keep the same
-- physical guard: scope_id leads every index, so one database stays one
-- tenant-safe scope predicate, and a forget transaction can scrub every
-- derived row for one scope without a cross-tenant scan.
-- ---------------------------------------------------------------------------

-- Wave 33: status ('enriched' | 'skipped_low_signal') makes completion
-- accounting honest; legacy rows default to enriched.
CREATE TABLE IF NOT EXISTS enrichment_state (
  evidence_id text PRIMARY KEY,
  scope_id text NOT NULL,
  content_hash text NOT NULL,
  model_id text NOT NULL,
  status text NOT NULL DEFAULT 'enriched',
  entities_extracted integer NOT NULL DEFAULT 0,
  relations_extracted integer NOT NULL DEFAULT 0,
  beliefs_extracted integer NOT NULL DEFAULT 0,
  enriched_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_enrichment_state_scope
  ON enrichment_state(scope_id, enriched_at);
CREATE INDEX IF NOT EXISTS idx_enrichment_state_status
  ON enrichment_state(scope_id, status);

-- Wave 27: per-chunk context window + its two-stage dense index.
CREATE TABLE IF NOT EXISTS evidence_context (
  evidence_id text PRIMARY KEY,
  scope_id text NOT NULL,
  context_text text NOT NULL,
  model_id text NOT NULL,
  embedder_id text,
  dim integer,
  -- binary/float are reserved words in Postgres, so the two blobs carry the
  -- same physical names as vectors: same bytes, same semantics.
  binary_bits bytea,
  float_bits bytea,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_context_scope ON evidence_context(scope_id);
-- Wave 4 (perf): stage 1 reads only (evidence_id, binary) across the
-- scope/embedder/dim partition; this covering index answers it without
-- touching the 8 KiB float blob in the row heap.
CREATE INDEX IF NOT EXISTS idx_evidence_context_scan
  ON evidence_context(scope_id, embedder_id, dim, evidence_id);

CREATE TABLE IF NOT EXISTS entity_vectors (
  entity_id text PRIMARY KEY,
  scope_id text NOT NULL,
  embedder_id text NOT NULL,
  dim integer NOT NULL,
  text_summary text NOT NULL,
  binary_bits bytea NOT NULL,
  float_bits bytea NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_vectors_scope
  ON entity_vectors(scope_id, embedder_id, dim);
CREATE INDEX IF NOT EXISTS idx_entity_vectors_scan
  ON entity_vectors(scope_id, embedder_id, dim, entity_id);

-- source_evidence_ids_json is the provenance list a forget trims; it is
-- stored as canonical text (never jsonb) so a survivor's bytes stay verifiable.
CREATE TABLE IF NOT EXISTS triple_vectors (
  relation_id text PRIMARY KEY,
  scope_id text NOT NULL,
  from_entity_id text NOT NULL,
  to_entity_id text NOT NULL,
  predicate text NOT NULL,
  triple_text text NOT NULL,
  source_evidence_ids_json text NOT NULL,
  embedder_id text NOT NULL,
  dim integer NOT NULL,
  binary_bits bytea NOT NULL,
  float_bits bytea NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_triple_vectors_scope
  ON triple_vectors(scope_id, embedder_id, dim);

CREATE TABLE IF NOT EXISTS synonym_edges (
  scope_id text NOT NULL,
  entity_a text NOT NULL,
  entity_b text NOT NULL,
  cosine real NOT NULL,
  embedder_id text NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (scope_id, entity_a, entity_b)
);
CREATE INDEX IF NOT EXISTS idx_synonym_edges_a ON synonym_edges(scope_id, entity_a);
CREATE INDEX IF NOT EXISTS idx_synonym_edges_b ON synonym_edges(scope_id, entity_b);
-- Wave 5 (perf): the PPR synonym arms sort by (cosine DESC, endpoint ASC)
-- after the endpoint seek, so the covering index carries the exact order.
CREATE INDEX IF NOT EXISTS idx_synonym_edges_a_cos
  ON synonym_edges(scope_id, entity_a, cosine DESC, entity_b ASC);
CREATE INDEX IF NOT EXISTS idx_synonym_edges_b_cos
  ON synonym_edges(scope_id, entity_b, cosine DESC, entity_a ASC);

CREATE TABLE IF NOT EXISTS community_summaries (
  scope_id text NOT NULL,
  community_id text NOT NULL,
  title text NOT NULL,
  summary text NOT NULL,
  entity_names_json text NOT NULL,
  evidence_ids_json text NOT NULL,
  size integer NOT NULL,
  cohesion real NOT NULL,
  belief_id text,
  model_id text NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (scope_id, community_id)
);
CREATE INDEX IF NOT EXISTS idx_community_summaries_scope
  ON community_summaries(scope_id, updated_at);

CREATE TABLE IF NOT EXISTS community_summary_vectors (
  scope_id text NOT NULL,
  community_id text NOT NULL,
  embedder_id text NOT NULL,
  dim integer NOT NULL,
  binary_bits bytea NOT NULL,
  float_bits bytea NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (scope_id, community_id, embedder_id)
);
CREATE INDEX IF NOT EXISTS idx_community_summary_vectors_scope
  ON community_summary_vectors(scope_id, embedder_id, dim);

-- Wave 35 (W35-J3): the rare cross-document join-key index. content_hash is
-- the idempotency witness, so a re-extracted chunk short-circuits.
CREATE TABLE IF NOT EXISTS join_key_mentions (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  evidence_id text NOT NULL,
  family text NOT NULL,
  normalized_key text NOT NULL,
  surface text NOT NULL,
  start_offset integer NOT NULL,
  content_hash text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_join_key_mentions_scope_key
  ON join_key_mentions(scope_id, normalized_key, family);
CREATE INDEX IF NOT EXISTS idx_join_key_mentions_scope_evidence
  ON join_key_mentions(scope_id, evidence_id);

-- Known-entity aliases. Scope-first PK so the dictionary probe and the forget
-- scrub both seek; the entity index serves the alias cascade by entity id.
CREATE TABLE IF NOT EXISTS entity_aliases (
  scope_id text NOT NULL,
  normalized_alias text NOT NULL,
  entity_id text NOT NULL,
  alias_display text NOT NULL,
  PRIMARY KEY (scope_id, normalized_alias)
);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_entity ON entity_aliases(entity_id);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_scope_entity
  ON entity_aliases(scope_id, entity_id);

-- Wave 28: proposition layer. Evidence-keyed, therefore scrubbed by forget.
CREATE TABLE IF NOT EXISTS subject_mentions (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  evidence_id text NOT NULL,
  sentence_index integer NOT NULL,
  start_offset integer NOT NULL,
  end_offset integer NOT NULL,
  entity_id text NOT NULL,
  surface text NOT NULL,
  normalized_surface text NOT NULL,
  mention_class text NOT NULL,
  sentence_text text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subject_mentions_scope_entity
  ON subject_mentions(scope_id, entity_id, mention_class);
CREATE INDEX IF NOT EXISTS idx_subject_mentions_scope_evidence
  ON subject_mentions(scope_id, evidence_id, sentence_index);
-- Wave 5 (PPR perf): the deterministic mention order sits between the seek
-- key and mention_class, so an ordered, class-filtered read is one index scan.
CREATE INDEX IF NOT EXISTS idx_subject_mentions_entity_order_v2
  ON subject_mentions(scope_id, entity_id, sentence_index, start_offset, id, mention_class);

CREATE TABLE IF NOT EXISTS semantic_gain_edges (
  scope_id text NOT NULL,
  src_evidence_id text NOT NULL,
  dst_evidence_id text NOT NULL,
  gain real NOT NULL,
  label_forward text NOT NULL,
  label_backward text NOT NULL,
  model_id text NOT NULL,
  src_content_hash text NOT NULL,
  dst_content_hash text NOT NULL,
  integrity text NOT NULL DEFAULT 'verified_internal',
  created_at bigint NOT NULL,
  PRIMARY KEY (scope_id, src_evidence_id, dst_evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_semantic_gain_src
  ON semantic_gain_edges(scope_id, src_evidence_id);
CREATE INDEX IF NOT EXISTS idx_semantic_gain_dst
  ON semantic_gain_edges(scope_id, dst_evidence_id);
CREATE INDEX IF NOT EXISTS idx_semantic_gain_src_gain
  ON semantic_gain_edges(scope_id, src_evidence_id, gain DESC, dst_evidence_id ASC);
CREATE INDEX IF NOT EXISTS idx_semantic_gain_dst_gain
  ON semantic_gain_edges(scope_id, dst_evidence_id, gain DESC, src_evidence_id ASC);

CREATE TABLE IF NOT EXISTS evidence_links (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  src_evidence_id text NOT NULL,
  dst_evidence_id text NOT NULL,
  kind text NOT NULL,
  relation_id text,
  entity_id text,
  predicate text,
  sentence_offset integer,
  confidence real NOT NULL,
  integrity text NOT NULL DEFAULT 'verified_internal',
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_links_src
  ON evidence_links(scope_id, src_evidence_id);
CREATE INDEX IF NOT EXISTS idx_evidence_links_dst
  ON evidence_links(scope_id, dst_evidence_id);
CREATE INDEX IF NOT EXISTS idx_evidence_links_entity
  ON evidence_links(scope_id, entity_id);

CREATE TABLE IF NOT EXISTS claim_facets (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  evidence_id text NOT NULL,
  belief_id text,
  subject_entity_id text NOT NULL,
  claim_key text NOT NULL,
  attribute text NOT NULL,
  value_summary text,
  supersedes_claim_id text,
  content_hash text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claim_facets_scope_subject
  ON claim_facets(scope_id, subject_entity_id, claim_key);
CREATE INDEX IF NOT EXISTS idx_claim_facets_scope_evidence
  ON claim_facets(scope_id, evidence_id);

-- beyond_reachability is the indexed column Wave 4 introduced so /health
-- counts a reason code with an index seek instead of a LIKE over every trace;
-- reason_codes_json stays the source of truth for the full list.
CREATE TABLE IF NOT EXISTS traversal_traces (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  query_hash text NOT NULL,
  confidence real NOT NULL,
  tau real NOT NULL,
  policy_json text NOT NULL,
  reason_codes_json text NOT NULL,
  rounds integer NOT NULL DEFAULT 0,
  llm_calls integer NOT NULL DEFAULT 0,
  evidence_ids_json text NOT NULL,
  beyond_reachability integer NOT NULL DEFAULT 0,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traversal_traces_scope_created
  ON traversal_traces(scope_id, created_at);
CREATE INDEX IF NOT EXISTS idx_traversal_traces_beyond
  ON traversal_traces(beyond_reachability);

-- Wave 31: additive incidence-degree cache. The gateway is its only owner, so
-- the hub stores it, never derives it a second way.
CREATE TABLE IF NOT EXISTS entity_degrees (
  scope_id text NOT NULL,
  entity_id text NOT NULL,
  degree integer NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_degrees_rank
  ON entity_degrees(scope_id, degree DESC, entity_id);

-- Resumable v1 import checkpoints (cortex/v1-import@1). Scope-first so a
-- checkpoint probe never scans another tenant's import.
CREATE TABLE IF NOT EXISTS import_checkpoints (
  import_id text NOT NULL,
  scope_id text NOT NULL,
  phase text NOT NULL,
  cursor bigint NOT NULL,
  rows_done bigint NOT NULL,
  completed boolean NOT NULL DEFAULT false,
  updated_at bigint NOT NULL,
  PRIMARY KEY (import_id, scope_id, phase)
);
CREATE INDEX IF NOT EXISTS import_checkpoints_scope_idx
  ON import_checkpoints(scope_id, import_id, phase);

-- Append-only enforcement (hub-policy@1). REVOKE grants for the application
-- role are the primary control; the trigger is the backstop for every role.
DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION cortex_reject_mutation();

DROP TRIGGER IF EXISTS audit_checkpoints_append_only ON audit_checkpoints;
CREATE TRIGGER audit_checkpoints_append_only
  BEFORE UPDATE OR DELETE ON audit_checkpoints
  FOR EACH ROW EXECUTE FUNCTION cortex_reject_mutation();

DROP TRIGGER IF EXISTS deletion_receipts_append_only ON deletion_receipts;
CREATE TRIGGER deletion_receipts_append_only
  BEFORE UPDATE OR DELETE ON deletion_receipts
  FOR EACH ROW EXECUTE FUNCTION cortex_reject_mutation();
`;

/**
 * Full, idempotent migration for one embedding dimension.
 *
 * The dimension is validated as an integer before insertion, so the only
 * non-parameterised value in the whole schema is a number.
 */
export function renderPostgresMigration(dim: number = DEFAULT_EMBEDDING_DIM): string {
  const safeDim = assertEmbeddingDim(dim);
  return DDL.replace(/__CORTEX_DIM__/g, String(safeDim));
}

/** Canonical schema at the default dimension (what `migrate()` runs). */
export const POSTGRES_SCHEMA_SQL: string = renderPostgresMigration();

/**
 * Split one multi-statement DDL string into executable statements without
 * breaking on semicolons inside dollar-quoted function bodies, strings or
 * comments. Drivers differ on multi-statement support, so `migrate()` sends
 * one statement at a time inside a transaction.
 */
export function splitPostgresStatements(sql: string): string[] {
  const statements: string[] = [];
  let buffer = "";
  let i = 0;

  const push = (): void => {
    const trimmed = buffer.trim();
    if (trimmed.length > 0) statements.push(trimmed);
    buffer = "";
  };

  while (i < sql.length) {
    const ch = sql[i] as string;

    if (ch === "'" || ch === '"') {
      const quote = ch;
      buffer += ch;
      i += 1;
      while (i < sql.length) {
        const current = sql[i] as string;
        buffer += current;
        i += 1;
        if (current === quote) {
          // SQL escapes a quote by doubling it.
          if (sql[i] === quote) {
            buffer += quote;
            i += 1;
            continue;
          }
          break;
        }
      }
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i);
      const end = newline === -1 ? sql.length : newline;
      buffer += sql.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close === -1 ? sql.length : close + 2;
      buffer += sql.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "$") {
      const match = /^\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const close = sql.indexOf(tag, i + tag.length);
        const end = close === -1 ? sql.length : close + tag.length;
        buffer += sql.slice(i, end);
        i = end;
        continue;
      }
    }

    if (ch === ";") {
      push();
      i += 1;
      continue;
    }

    buffer += ch;
    i += 1;
  }
  push();
  return statements;
}

/** The migration as discrete statements, ready to be executed in order. */
export function postgresMigrationStatements(dim: number = DEFAULT_EMBEDDING_DIM): string[] {
  return splitPostgresStatements(renderPostgresMigration(dim));
}

/** Value key used for scoped tombstone enforcement on evidence/belief content. */
export function tombstoneValueKey(valueText: string): string {
  return normalizeValueKey(valueText);
}
