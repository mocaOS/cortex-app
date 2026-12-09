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
