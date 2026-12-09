//! SQLite DDL, WAL pragmas and the FTS5 tokenizer migration.
//!
//! This is a **byte-for-byte port** of `packages/core/src/gateway.ts`: same
//! table names, same column order, same constraints, same indexes. An embedded
//! `.cortex/scope.db` written here opens in the Node engine and vice versa
//! (`schema_parity`, docs/v2/11 §1.1 B-2). `user_version = 200` marks the
//! v2.0 DDL.

use rusqlite::Connection;

use crate::error::Result;

/// v2.0 schema fingerprint written to `PRAGMA user_version`.
pub const SCHEMA_VERSION: i32 = 200;

/// WAL durability requested by the caller. `full` survives a power loss;
/// `normal` is the embedded default (doc 03 §10 write p95 budget).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Durability {
    Normal,
    Full,
}

impl Durability {
    pub fn synchronous(self) -> &'static str {
        match self {
            Durability::Normal => "NORMAL",
            Durability::Full => "FULL",
        }
    }
}

/// FTS5 tables for the two lexical legs. `porter unicode61` stems both the
/// index and the query, exactly as `gateway.ts::ftsTableDDL`.
pub fn fts_table_ddl(name: &str, if_not_exists: bool) -> String {
    format!(
        "CREATE VIRTUAL TABLE {}{} USING fts5(\n  id UNINDEXED,\n  scope_id UNINDEXED,\n  content,\n  tokenize = 'porter unicode61 remove_diacritics 2'\n);",
        if if_not_exists { "IF NOT EXISTS " } else { "" },
        name
    )
}

/// Full v2.0 schema. Order matters only for readability; FTS virtual tables
/// and their indexes are created exactly once.
pub const SCHEMA_DDL: &str = r#"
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

CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
  id UNINDEXED,
  scope_id UNINDEXED,
  content,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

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
  metadata_json TEXT,
  UNIQUE(scope_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_claim ON beliefs(scope_id, claim_key);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_status ON beliefs(scope_id, standing);
CREATE INDEX IF NOT EXISTS idx_beliefs_scope_seq ON beliefs(scope_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS belief_fts USING fts5(
  id UNINDEXED,
  scope_id UNINDEXED,
  content,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS derivations (
  child_id TEXT NOT NULL,
  parent_type TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  edge_strength TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(child_id, parent_id)
);
CREATE INDEX IF NOT EXISTS idx_derivations_parent ON derivations(parent_type, parent_id);
CREATE INDEX IF NOT EXISTS idx_derivations_child ON derivations(child_id);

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
CREATE INDEX IF NOT EXISTS idx_relations_belief ON relations(belief_id);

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
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_orders_scope ON work_orders(scope_id, status);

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
"#;

/// Every table the v2.0 DDL must create, in dependency-free sorted order.
/// Used by `cortexd verify --self-check` and the schema-parity test.
pub const REQUIRED_TABLES: &[&str] = &[
    "audit_log",
    "auto_entity_links",
    "auto_entity_stats",
    "belief_fts",
    "beliefs",
    "derivations",
    "encryption_keys",
    "entities",
    "entity_links",
    "evidence",
    "evidence_fts",
    "handoffs",
    "intents",
    "principals",
    "relations",
    "replica_heads",
    "scopes",
    "tombstones",
    "vectors",
    "watch_events",
    "watches",
    "work_orders",
];

/// Open a connection with WAL and the durability the caller asked for.
pub fn open(path: impl AsRef<std::path::Path>, durability: Durability) -> Result<Connection> {
    let conn = Connection::open(path)?;
    configure(&conn, durability)?;
    Ok(conn)
}

/// Open a private in-memory database (tests, `verify --self-check`).
pub fn open_in_memory(durability: Durability) -> Result<Connection> {
    let conn = Connection::open_in_memory()?;
    configure(&conn, durability)?;
    Ok(conn)
}

/// Apply the pragmas `gateway.ts` relies on. `foreign_keys` stays ON because
/// evidence/beliefs reference `scopes(id)`.
pub fn configure(conn: &Connection, durability: Durability) -> Result<()> {
    conn.execute_batch(&format!(
        "PRAGMA journal_mode = WAL;\nPRAGMA synchronous = {};\nPRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = 5000;",
        durability.synchronous()
    ))?;
    Ok(())
}

/// Create the schema, add migration-safe columns and stamp `user_version`.
pub fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA_DDL)?;
    ensure_column(conn, "evidence", "media_json", "TEXT")?;
    ensure_fts_tokenizer(conn)?;
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    Ok(())
}

/// Adds a nullable column when an older database file lacks it.
pub fn ensure_column(conn: &Connection, table: &str, column: &str, ty: &str) -> Result<bool> {
    let mut statement = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = statement.query([])?;
    let mut present = false;
    while let Some(row) = rows.next()? {
        let name: String = row.get("name")?;
        if name == column {
            present = true;
            break;
        }
    }
    drop(rows);
    drop(statement);
    if present {
        return Ok(false);
    }
    conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {ty}"))?;
    Ok(true)
}

/// Rebuild FTS tables that predate the `porter` tokenizer. Rows are copied
/// straight from the legacy table, never re-derived from source tables, so a
/// crypto-shredded evidence row keeps the lexical index it was recorded with
/// while its plaintext column stays NULL (gateway.ts::ensureFtsTokenizer).
pub fn ensure_fts_tokenizer(conn: &Connection) -> Result<()> {
    for name in ["evidence_fts", "belief_fts"] {
        let sql: Option<String> = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [name],
                |row| row.get(0),
            )
            .ok();
        let Some(sql) = sql else { continue };
        if sql.contains("porter") {
            continue;
        }
        let staging = format!("{name}_porter_staging");
        conn.execute_batch(&format!("DROP TABLE IF EXISTS {staging}"))?;
        conn.execute_batch(&fts_table_ddl(&staging, false))?;
        conn.execute_batch(&format!(
            "INSERT INTO {staging} (id, scope_id, content) SELECT id, scope_id, content FROM {name}"
        ))?;
        conn.execute_batch(&format!("DROP TABLE {name}"))?;
        conn.execute_batch(&format!("ALTER TABLE {staging} RENAME TO {name}"))?;
    }
    Ok(())
}

/// Existing table names (excluding FTS shadow tables).
pub fn table_names(conn: &Connection) -> Result<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row?);
    }
    Ok(names)
}

/// Column names of one table, in declared order.
pub fn column_names(conn: &Connection, table: &str) -> Result<Vec<String>> {
    let mut statement = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = statement.query_map([], |row| row.get::<_, String>("name"))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row?);
    }
    Ok(names)
}

/// `PRAGMA integrity_check` must return `ok` before a file is trusted.
pub fn integrity_check(conn: &Connection) -> Result<String> {
    let value: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    Ok(value)
}

/// Normalised DDL fingerprint: every object's `sql` sorted, whitespace
/// collapsed. Two engines that pass `schema_parity` produce the same digest.
pub fn ddl_fingerprint(conn: &Connection) -> Result<String> {
    let mut statement = conn.prepare(
        "SELECT COALESCE(sql, '') FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name",
    )?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut joined = String::new();
    for row in rows {
        let sql = row?.split_whitespace().collect::<Vec<_>>().join(" ");
        joined.push_str(&sql);
        joined.push('\n');
    }
    Ok(crate::crypto::sha256_hex(joined.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh() -> Connection {
        let conn = open_in_memory(Durability::Normal).expect("memory db");
        init(&conn).expect("init");
        conn
    }

    #[test]
    fn creates_every_required_table() {
        let conn = fresh();
        let names = table_names(&conn).expect("tables");
        for required in REQUIRED_TABLES {
            assert!(
                names.iter().any(|name| name == required),
                "missing {required}"
            );
        }
    }

    #[test]
    fn stamps_schema_version() {
        let conn = fresh();
        let version: i32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("user_version");
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn key_tables_keep_the_frozen_column_order() {
        let conn = fresh();
        let evidence = column_names(&conn, "evidence").expect("evidence");
        assert_eq!(
            evidence,
            vec![
                "id",
                "scope_id",
                "content_hash",
                "content",
                "source_uri",
                "source_class",
                "recorded_by",
                "asserted_by",
                "retrieved_at",
                "valid_at",
                "recorded_at",
                "expired_at",
                "status",
                "integrity",
                "embedder_id",
                "dim",
                "crypto_shred",
                "key_id",
                "signature",
                "seq",
                "metadata_json",
                "media_json",
            ]
        );
        let beliefs = column_names(&conn, "beliefs").expect("beliefs");
        assert_eq!(beliefs.len(), 23);
        assert_eq!(beliefs.first().map(String::as_str), Some("id"));
        assert_eq!(beliefs.last().map(String::as_str), Some("metadata_json"));
        let audit = column_names(&conn, "audit_log").expect("audit_log");
        assert_eq!(
            audit,
            vec![
                "seq",
                "scope_id",
                "entry_type",
                "target_id",
                "payload_hash",
                "prev_hash",
                "entry_hash",
                "signature",
                "signed_by",
                "created_at",
                "metadata_json",
            ]
        );
    }

    #[test]
    fn init_is_idempotent() {
        let conn = fresh();
        init(&conn).expect("second init");
        assert_eq!(integrity_check(&conn).expect("integrity"), "ok");
    }

    #[test]
    fn fts_ddl_uses_porter_unicode61() {
        let ddl = fts_table_ddl("evidence_fts", true);
        assert!(ddl.contains("porter unicode61 remove_diacritics 2"));
        assert!(ddl.contains("IF NOT EXISTS evidence_fts"));
    }
}
