//! `schema_parity` against the TypeScript DDL.
//!
//! These assertions are intentionally literal: a renamed column or a dropped
//! index is a parity break, not a refactor. The expected lists mirror
//! `packages/core/src/gateway.ts` (doc 02 Appendix A) and must be updated in
//! both engines in the same commit.

use cortexd::gateway::WriteGateway;
use cortexd::schema::{column_names, table_names, REQUIRED_TABLES, SCHEMA_VERSION};

#[test]
fn every_v2_table_exists_with_user_version_200() {
    let gateway = WriteGateway::in_memory().expect("gateway");
    let names = table_names(gateway.conn()).expect("tables");
    for required in REQUIRED_TABLES {
        assert!(
            names.iter().any(|name| name == required),
            "missing table {required}"
        );
    }
    let version: i32 = gateway
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .expect("user_version");
    assert_eq!(version, SCHEMA_VERSION);
    assert_eq!(version, 200);
}

#[test]
fn column_parity_for_the_tables_named_in_the_brief() {
    let gateway = WriteGateway::in_memory().expect("gateway");
    let conn = gateway.conn();

    assert_eq!(
        column_names(conn, "scopes").expect("scopes"),
        vec![
            "id",
            "name",
            "kind",
            "policy_json",
            "created_at",
            "created_by"
        ]
    );
    assert_eq!(
        column_names(conn, "principals").expect("principals"),
        vec![
            "principal_id",
            "kind",
            "public_key_pem",
            "private_key_pem",
            "key_id",
            "machine_id",
            "owner_principal_id",
            "created_at",
        ]
    );
    assert_eq!(
        column_names(conn, "vectors").expect("vectors"),
        vec![
            "owner_id",
            "owner_type",
            "scope_id",
            "embedder_id",
            "dim",
            "binary",
            "int8",
            "float"
        ]
    );
    assert_eq!(
        column_names(conn, "tombstones").expect("tombstones"),
        vec![
            "id",
            "scope_id",
            "value_hash",
            "target_id",
            "reason",
            "signed_by",
            "signature",
            "created_at",
            "seq",
        ]
    );
    assert_eq!(
        column_names(conn, "auto_entity_links").expect("auto_entity_links"),
        vec![
            "scope_id",
            "normalized_name",
            "display_name",
            "owner_id",
            "weight",
            "is_title"
        ]
    );
    assert_eq!(
        column_names(conn, "derivations").expect("derivations"),
        vec![
            "child_id",
            "parent_type",
            "parent_id",
            "edge_strength",
            "scope_id",
            "created_at"
        ]
    );
    assert_eq!(
        column_names(conn, "encryption_keys").expect("encryption_keys"),
        vec![
            "key_id",
            "scope_id",
            "evidence_id",
            "key_hex",
            "ciphertext_b64",
            "iv_b64",
            "tag_b64",
            "created_at",
        ]
    );
}

#[test]
fn fts_tables_are_virtual_with_porter_tokenizer() {
    let gateway = WriteGateway::in_memory().expect("gateway");
    for table in ["evidence_fts", "belief_fts"] {
        let sql: String = gateway
            .conn()
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [table],
                |row| row.get(0),
            )
            .expect("fts ddl");
        assert!(sql.contains("USING fts5"), "{table} is not FTS5");
        assert!(
            sql.contains("porter unicode61 remove_diacritics 2"),
            "{table} lost stemming"
        );
    }
}

#[test]
fn required_indexes_are_present_and_fingerprint_is_stable() {
    let a = WriteGateway::in_memory().expect("gateway a");
    let b = WriteGateway::in_memory().expect("gateway b");
    let indexes = [
        "idx_evidence_scope_seq",
        "idx_evidence_scope_status",
        "idx_encryption_evidence",
        "idx_vectors_scope_embedder",
        "idx_beliefs_scope_claim",
        "idx_beliefs_scope_status",
        "idx_beliefs_scope_seq",
        "idx_derivations_parent",
        "idx_derivations_child",
        "idx_entities_scope_name",
        "idx_entity_links_subject",
        "idx_entity_links_entity",
        "idx_auto_ent_name",
        "idx_auto_ent_owner",
        "idx_relations_scope_from",
        "idx_relations_belief",
        "idx_tombstones_scope",
        "idx_work_orders_scope",
        "idx_watches_scope",
        "idx_watch_events_watch",
        "idx_intents_scope",
    ];
    for index in indexes {
        let count: i64 = a
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                [index],
                |row| row.get(0),
            )
            .expect("index query");
        assert_eq!(count, 1, "missing index {index}");
    }
    let first = cortexd::schema::ddl_fingerprint(a.conn()).expect("fingerprint a");
    let second = cortexd::schema::ddl_fingerprint(b.conn()).expect("fingerprint b");
    assert_eq!(first, second, "two fresh files must share one DDL digest");
    assert_eq!(first.len(), 64);
}

#[test]
fn typescript_gateway_ddl_names_every_required_table() {
    let core_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|path| path.parent())
        .expect("repo root")
        .to_path_buf();
    let source = core_root.join("packages/core/src/gateway.ts");
    let Ok(text) = std::fs::read_to_string(&source) else {
        eprintln!("gateway.ts not present; schema source check skipped");
        return;
    };
    for table in REQUIRED_TABLES {
        assert!(
            text.contains(table),
            "TypeScript gateway.ts does not name required table {table}"
        );
    }
}

#[test]
fn rust_written_sqlite_reads_in_typescript() {
    use cortexd::crypto::generate_keypair;
    use cortexd::engine::{BeliefInput, Engine, EvidenceInput};
    use cortexd::model::PrincipalKind;

    let dir = std::env::temp_dir().join(format!(
        "cortexd-schema-parity-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).expect("dir");
    let db_path = dir.join("cortex.db");
    let human =
        generate_keypair("human:rust-writer", PrincipalKind::Human, None, None).expect("human");
    {
        let mut engine = Engine::open(&db_path, cortexd::schema::Durability::Normal).expect("open");
        engine.register_principal(&human).expect("register");
        engine
            .create_scope("scope:rust", "Rust writer", "team", &human)
            .expect("scope");
        let mut evidence = EvidenceInput::new(
            "scope:rust",
            "The copperquay record is written by the native engine.",
        );
        evidence.source_class = "doc".to_string();
        let evidence = engine.record_evidence(evidence, &human).expect("record");
        let mut belief = BeliefInput::new(
            "scope:rust",
            "cross.copperquay",
            "The copperquay belief is written by the native engine.",
        );
        belief.derived_from = vec![evidence.id];
        engine.assert_belief(belief, &human).expect("assert");
    }

    let core_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|path| path.parent())
        .expect("repo root")
        .to_path_buf();
    let index = core_root.join("packages/core/src/index.ts");
    let script = format!(
        r#"
import {{ CortexEngine }} from "{index}";
const engine = new CortexEngine({{ dbPath: "{db}" }});
const scopes = engine.listScopes().map((scope) => scope.id);
const evidence = engine.listEvidence("scope:rust").map((row) => row.id);
const beliefs = engine.listBeliefs("scope:rust", true).map((row) => row.id);
console.log(JSON.stringify({{ scopes, evidence, beliefs }}));
engine.close();
"#,
        index = index.display(),
        db = db_path.display()
    );
    let bun = std::process::Command::new("bun")
        .arg("-e")
        .arg(&script)
        .output();
    let Ok(output) = bun else {
        eprintln!("bun not installed; reverse cross-runtime fixture skipped");
        let _ = std::fs::remove_dir_all(&dir);
        return;
    };
    if !output.status.success() {
        panic!(
            "bun reader failed: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let read: serde_json::Value = serde_json::from_slice(&output.stdout).expect("bun json");
    assert_eq!(read["scopes"][0], serde_json::json!("scope:rust"));
    assert_eq!(
        read["evidence"].as_array().map(Vec::len),
        Some(1),
        "TypeScript reads the Rust-written evidence row"
    );
    assert_eq!(
        read["beliefs"].as_array().map(Vec::len),
        Some(1),
        "TypeScript reads the Rust-written belief row"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
