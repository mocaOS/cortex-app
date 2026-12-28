//! Spec 28 §100 lane 8 — negative consumer test for native/TypeScript work
//! compatibility.
//!
//! Counterexample: an incompatible native worker opens a store upgraded by the
//! TypeScript writer (`work_orders` carries the additive `generation` recovery
//! column). Native create, claim, submit and the background processor must
//! return an explicit typed refusal before mutating work rows. The matched
//! control opens a native-only store with the same scope, principal and clock:
//! create, claim, submit and the background processor continue normally.
//!
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use cortexd::crypto::generate_keypair;
use cortexd::engine::Engine;
use cortexd::error::{CortexError, Result as CortexResult};
use cortexd::gateway::WriteGateway;
use cortexd::model::{PrincipalKind, ScopeRecord};
use cortexd::schema::Durability;
use rusqlite::Connection;
use serde_json::{json, Value};

const NOW: i64 = 1_788_220_800_000; // 2026-09-01T00:00:00Z
const SCOPE: &str = "sc_live100_negative";

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "cortexd-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("temp dir");
        TempDir { path }
    }

    fn db_path(&self) -> PathBuf {
        self.path.join("scope.db")
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn seeded_gateway(path: Option<&Path>) -> WriteGateway {
    let mut gateway = (match path {
        Some(path) => WriteGateway::open(path, Durability::Normal).expect("open gateway"),
        None => WriteGateway::in_memory().expect("in-memory gateway"),
    })
    .with_now(|| NOW);

    let human = generate_keypair("human:live100-negative", PrincipalKind::Human, None, None)
        .expect("keypair");
    gateway
        .insert_principal(&human.to_record(NOW))
        .expect("register principal");
    gateway
        .insert_scope(&ScopeRecord {
            id: SCOPE.to_string(),
            name: "live100 negative".to_string(),
            kind: "team".to_string(),
            policy: json!({"compliance": false}),
            created_at: NOW,
            created_by: human.principal_id.clone(),
        })
        .expect("create scope");
    gateway
}

/// Apply the additive TypeScript work-order recovery schema and seed the two
/// rows the negative consumer probes: an open row and a reassigned claimed row.
fn upgrade_like_typescript(path: &Path) {
    let conn = Connection::open(path).expect("sqlite connection");
    conn.execute_batch(
        r#"
        ALTER TABLE work_orders ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE work_orders ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE work_orders ADD COLUMN next_eligible_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE work_orders ADD COLUMN failure_code TEXT;
        ALTER TABLE work_orders ADD COLUMN input_revision TEXT;
        ALTER TABLE work_orders ADD COLUMN effect_key TEXT;
        CREATE INDEX IF NOT EXISTS idx_work_orders_scope_eligible
          ON work_orders(scope_id, status, next_eligible_at, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_work_orders_scope_lease_expiry
          ON work_orders(scope_id, status, lease_expires_at, created_at, id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_scope_effect_key
          ON work_orders(scope_id, effect_key) WHERE effect_key IS NOT NULL;
        "#,
    )
    .expect("upgrade work_orders schema");

    conn.execute(
        "INSERT INTO work_orders
         (id, scope_id, kind, operation_json, status, created_by, created_at,
          lease_owner, lease_expires_at, result_json, updated_at,
          generation, attempt, next_eligible_at, failure_code, input_revision, effect_key)
         VALUES (?1, ?2, 'custom', ?3, 'open', 'ts-worker', ?4,
                 NULL, NULL, NULL, ?4, 0, 0, 0, NULL, NULL, NULL)",
        rusqlite::params!["wo_open", SCOPE, r#"{"seed":"open"}"#, NOW],
    )
    .expect("seed open upgraded order");
    conn.execute(
        "INSERT INTO work_orders
         (id, scope_id, kind, operation_json, status, created_by, created_at,
          lease_owner, lease_expires_at, result_json, updated_at,
          generation, attempt, next_eligible_at, failure_code, input_revision, effect_key)
         VALUES (?1, ?2, 'custom', ?3, 'claimed', 'ts-worker', ?4,
                 'ts-worker', ?5, NULL, ?4, 2, 2, 0, NULL, NULL, NULL)",
        rusqlite::params!["wo_claimed", SCOPE, r#"{"seed":"claimed"}"#, NOW, NOW + 60_000],
    )
    .expect("seed claimed upgraded order");
}

fn work_orders_snapshot(gateway: &WriteGateway) -> Vec<Value> {
    let mut statement = gateway
        .conn()
        .prepare(
            "SELECT id, scope_id, kind, operation_json, status, created_by, created_at,
                    lease_owner, lease_expires_at, result_json, updated_at,
                    generation, attempt, next_eligible_at, failure_code, input_revision, effect_key
             FROM work_orders ORDER BY id",
        )
        .expect("prepare work-order snapshot");
    let rows = statement
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "scopeId": row.get::<_, String>(1)?,
                "kind": row.get::<_, String>(2)?,
                "operationJson": row.get::<_, String>(3)?,
                "status": row.get::<_, String>(4)?,
                "createdBy": row.get::<_, String>(5)?,
                "createdAt": row.get::<_, i64>(6)?,
                "leaseOwner": row.get::<_, Option<String>>(7)?,
                "leaseExpiresAt": row.get::<_, Option<i64>>(8)?,
                "resultJson": row.get::<_, Option<String>>(9)?,
                "updatedAt": row.get::<_, i64>(10)?,
                "generation": row.get::<_, i64>(11)?,
                "attempt": row.get::<_, i64>(12)?,
                "nextEligibleAt": row.get::<_, i64>(13)?,
                "failureCode": row.get::<_, Option<String>>(14)?,
                "inputRevision": row.get::<_, Option<String>>(15)?,
                "effectKey": row.get::<_, Option<String>>(16)?,
            }))
        })
        .expect("query work-order snapshot");
    rows.map(|row| row.expect("snapshot row")).collect()
}

fn expect_typed_refusal<T: std::fmt::Debug>(label: &str, outcome: CortexResult<T>) {
    match outcome {
        Ok(value) => panic!(
            "{label}: incompatible native worker accepted upgraded work and mutated state: {value:?}"
        ),
        Err(CortexError::Reason {
            code,
            reason,
            retryable,
        }) => {
            assert!(
                !retryable,
                "{label}: refusal must be terminal, got retryable {code:?}: {reason}"
            );
            assert_ne!(
                code.as_str(),
                "internal_error",
                "{label}: refusal must be an explicit contract reason, not internal_error"
            );
            assert!(
                !reason.trim().is_empty(),
                "{label}: refusal must carry a non-empty reason"
            );
        }
        Err(other) => panic!(
            "{label}: expected typed CortexError::Reason refusal, got non-reason error: {other:?}"
        ),
    }
}

#[test]
fn incompatible_native_worker_refuses_upgraded_work_before_mutation() {
    let temp = TempDir::new("live100-negative-upgraded");
    let db_path = temp.db_path();

    let setup = seeded_gateway(Some(&db_path));
    drop(setup);
    upgrade_like_typescript(&db_path);

    let mut gateway = WriteGateway::open(&db_path, Durability::Normal)
        .expect("native gateway opens upgraded store")
        .with_now(|| NOW);
    let baseline = work_orders_snapshot(&gateway);
    assert_eq!(baseline.len(), 2, "fixture seeds one open and one claimed row");

    let create = gateway.insert_work_order(
        SCOPE,
        "custom",
        json!({"probe": "upgraded-create"}),
        "native-worker",
    );
    expect_typed_refusal("create on upgraded store", create);
    assert_eq!(
        work_orders_snapshot(&gateway),
        baseline,
        "refused create must not insert or update any work_orders row"
    );

    let claim = gateway.try_claim_work_order("wo_open", SCOPE, "native-worker", NOW + 30_000);
    expect_typed_refusal("claim on upgraded store", claim);
    assert_eq!(
        work_orders_snapshot(&gateway),
        baseline,
        "refused claim must preserve status, owner, expiry, generation and attempt"
    );

    let submit = gateway.update_work_order_status(
        "wo_claimed",
        SCOPE,
        "done",
        Some(json!({"probe": "upgraded-submit"})),
    );
    expect_typed_refusal("submit on upgraded store", submit);
    assert_eq!(
        work_orders_snapshot(&gateway),
        baseline,
        "refused submit must preserve claimed status, result and updated_at"
    );

    drop(gateway);

    let mut engine = Engine::open(&db_path, Durability::Normal)
        .expect("native engine opens upgraded store")
        .with_now(|| NOW);
    let signer = engine.first_principal().expect("upgraded store signer");
    let processor_before = work_orders_snapshot(engine.gateway());
    let jobs = engine.run_background_jobs(SCOPE, &signer);
    expect_typed_refusal("background processor on upgraded store", jobs);
    assert_eq!(
        work_orders_snapshot(engine.gateway()),
        processor_before,
        "refused background processor must not claim or submit upgraded work"
    );
}

#[test]
fn native_only_work_round_trip_is_the_matched_control() {
    let mut gateway = seeded_gateway(None);

    let order_id = gateway
        .insert_work_order(
            SCOPE,
            "custom",
            json!({"probe": "native-control"}),
            "native-worker",
        )
        .expect("native-only create succeeds");
    let list = gateway.list_work_orders(SCOPE).expect("list");
    assert!(
        list.iter().any(|order| {
            order["workOrderId"] == json!(order_id) && order["status"] == json!("open")
        }),
        "created order is listed open: {list:?}"
    );

    assert!(
        gateway
            .try_claim_work_order(&order_id, SCOPE, "native-worker", NOW + 30_000)
            .expect("native-only claim succeeds"),
        "native-only claim takes the open order"
    );

    gateway
        .update_work_order_status(&order_id, SCOPE, "done", Some(json!({"ok": true})))
        .expect("native-only submit succeeds");

    let list = gateway.list_work_orders(SCOPE).expect("list after submit");
    let done = list
        .iter()
        .find(|order| order["workOrderId"] == json!(order_id))
        .expect("submitted order present");
    assert_eq!(
        done["status"],
        json!("done"),
        "native-only submit completes the order"
    );
}

#[test]
fn native_only_background_processor_is_the_matched_control() {
    let mut gateway = seeded_gateway(None);
    let order_id = gateway
        .insert_work_order(
            SCOPE,
            "custom",
            json!({"probe": "native-background-control"}),
            "native-worker",
        )
        .expect("native-only open order");
    let mut engine = Engine::from_gateway(gateway).with_now(|| NOW);
    let signer = engine.first_principal().expect("native signer");

    let (_rebuild, processed) = engine
        .run_background_jobs(SCOPE, &signer)
        .expect("native-only background processor succeeds");
    assert!(
        processed >= 1,
        "native-only background processor processes the open order"
    );
    let list = engine
        .gateway()
        .list_work_orders(SCOPE)
        .expect("list after background");
    let done = list
        .iter()
        .find(|order| order["workOrderId"] == json!(order_id))
        .expect("processed order present");
    assert_eq!(
        done["status"],
        json!("done"),
        "native-only background processor completes the order"
    );
}
