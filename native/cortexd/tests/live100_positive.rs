//! Live correctness 100 compatibility — positive consumer fixture.
//!
//! Shared work schedule agrees at retry and expiry boundaries:
//! - a native-only store (no `generation` column) continues to create, claim,
//!   submit and drain work exactly at its scheduled retry/expiry boundaries;
//! - after an additive TS recovery upgrade (detected by `generation`), native
//!   work attempts refuse with a typed non-retryable error and leave the stored
//!   retry/expiry schedule byte-for-byte unchanged.

use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use cortexd::crypto::generate_keypair;
use cortexd::engine::Engine;
use cortexd::error::{CortexError, ReasonCode};
use cortexd::model::{PrincipalKeypair, PrincipalKind};
use cortexd::schema::{self, column_names, Durability};
use rusqlite::{params, Connection};
use serde_json::json;

const NOW: i64 = 1_788_220_800_000;
const SCOPE: &str = "scope:live100-compat-positive";

#[derive(Clone)]
struct Clock(Arc<AtomicI64>);

impl Clock {
    fn new(start: i64) -> Self {
        Clock(Arc::new(AtomicI64::new(start)))
    }

    fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }

    fn set(&self, value: i64) {
        self.0.store(value, Ordering::SeqCst);
    }
}

#[derive(Debug, PartialEq)]
struct RecoveryRow {
    status: String,
    lease_owner: Option<String>,
    lease_expires_at: Option<i64>,
    result_json: Option<String>,
    updated_at: i64,
    generation: i64,
    attempt: i64,
    next_eligible_at: i64,
    failure_code: Option<String>,
}

fn load_recovery_row(conn: &Connection, id: &str) -> RecoveryRow {
    conn.query_row(
        "SELECT status, lease_owner, lease_expires_at, result_json, updated_at,
                generation, attempt, next_eligible_at, failure_code
         FROM work_orders WHERE id = ?1",
        [id],
        |row| {
            Ok(RecoveryRow {
                status: row.get(0)?,
                lease_owner: row.get(1)?,
                lease_expires_at: row.get(2)?,
                result_json: row.get(3)?,
                updated_at: row.get(4)?,
                generation: row.get(5)?,
                attempt: row.get(6)?,
                next_eligible_at: row.get(7)?,
                failure_code: row.get(8)?,
            })
        },
    )
    .expect("load recovery row")
}

fn work_order_count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM work_orders", [], |row| row.get(0))
        .expect("count work orders")
}

fn assert_typed_refusal<T: std::fmt::Debug>(result: cortexd::Result<T>, operation: &str) {
    match result {
        Err(CortexError::Reason {
            code,
            reason,
            retryable,
        }) => {
            assert_ne!(
                code,
                ReasonCode::InternalError,
                "{operation}: refusal must be a contract reason, not internal_error"
            );
            assert!(
                !retryable,
                "{operation}: incompatible-store refusal must be explicit and non-retryable"
            );
            assert!(
                !reason.trim().is_empty(),
                "{operation}: typed refusal must carry a reason"
            );
        }
        Ok(value) => panic!("{operation}: expected typed refusal, got Ok({value:?})"),
        Err(other) => panic!("{operation}: expected typed refusal reason, got {other:?}"),
    }
}

fn temp_db(label: &str) -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "cortexd-live100-positive-{label}-{}-{stamp}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir.join("cortex.db")
}

#[test]
fn native_only_store_continues_at_retry_and_expiry_boundaries() {
    let clock = Clock::new(NOW);
    let tick = clock.clone();
    let mut engine = Engine::in_memory()
        .expect("engine")
        .with_now(move || tick.now());
    let human = generate_keypair(
        "human:live100-positive",
        PrincipalKind::Human,
        None,
        None,
    )
    .expect("human");
    engine.register_principal(&human).expect("register principal");
    engine
        .create_scope(SCOPE, "Live 100 positive", "team", &human)
        .expect("create scope");

    let columns = column_names(engine.gateway().conn(), "work_orders").expect("columns");
    assert!(
        !columns.iter().any(|name| name == "generation"),
        "native-only store must not acquire the TS generation column"
    );

    // Retry boundary: an open order scheduled for a future retry is not due one
    // tick before its boundary and is claimable exactly at it.
    let retry_id = engine
        .gateway_mut()
        .insert_work_order(
            SCOPE,
            "rebuild-retry",
            json!({"step": "retry"}),
            &human.principal_id,
        )
        .expect("insert retry order");
    let retry_boundary = NOW + 1_000;
    engine
        .gateway()
        .conn()
        .execute(
            "UPDATE work_orders SET lease_expires_at = ?1 WHERE id = ?2",
            params![retry_boundary, retry_id],
        )
        .expect("schedule retry boundary");
    clock.set(NOW + 999);
    assert!(
        !engine
            .gateway_mut()
            .try_claim_work_order(&retry_id, SCOPE, "worker:retry", clock.now() + 1_000)
            .expect("claim before retry boundary"),
        "retry order must not be due before its boundary"
    );
    clock.set(NOW + 1_000);
    assert!(
        engine
            .gateway_mut()
            .try_claim_work_order(&retry_id, SCOPE, "worker:retry", clock.now() + 1_000)
            .expect("claim at retry boundary"),
        "retry order must be due exactly at its boundary"
    );
    engine
        .gateway_mut()
        .update_work_order_status(
            &retry_id,
            SCOPE,
            "done",
            Some(json!({"processed": true})),
        )
        .expect("submit retry order");

    // Expiry boundary: an open lease is busy one tick before expiry and
    // claimable at equality.
    let expiry_id = engine
        .gateway_mut()
        .insert_work_order(
            SCOPE,
            "rebuild-expiry",
            json!({"step": "expiry"}),
            &human.principal_id,
        )
        .expect("insert expiry order");
    engine
        .gateway()
        .conn()
        .execute(
            "UPDATE work_orders SET lease_expires_at = ?1 WHERE id = ?2",
            params![NOW, expiry_id],
        )
        .expect("schedule expiry boundary");
    clock.set(NOW - 1);
    assert!(
        !engine
            .gateway_mut()
            .try_claim_work_order(&expiry_id, SCOPE, "worker:expiry", clock.now() + 1_000)
            .expect("claim before expiry boundary"),
        "open lease must remain untouched before expiry"
    );
    clock.set(NOW);
    assert!(
        engine
            .gateway_mut()
            .try_claim_work_order(&expiry_id, SCOPE, "worker:expiry", clock.now() + 1_000)
            .expect("claim at expiry boundary"),
        "open lease must be claimable exactly at expiry"
    );
    engine
        .gateway_mut()
        .update_work_order_status(
            &expiry_id,
            SCOPE,
            "done",
            Some(json!({"processed": true})),
        )
        .expect("submit expiry order");

    // Native-only background processor continues to drain open work.
    let bg_id = engine
        .gateway_mut()
        .insert_work_order(
            SCOPE,
            "rebuild-background",
            json!({"step": "background"}),
            &human.principal_id,
        )
        .expect("insert background order");
    let (_rebuild, processed) = engine
        .run_background_jobs(SCOPE, &human)
        .expect("native-only background continues");
    assert_eq!(
        processed, 1,
        "native-only background drain must process the open order"
    );

    let orders = engine
        .gateway()
        .list_work_orders(SCOPE)
        .expect("list work orders");
    let status_of = |id: &str| {
        orders
            .iter()
            .find(|order| order["workOrderId"].as_str() == Some(id))
            .and_then(|order| order["status"].as_str())
            .map(str::to_string)
    };
    assert_eq!(status_of(&retry_id).as_deref(), Some("done"));
    assert_eq!(status_of(&expiry_id).as_deref(), Some("done"));
    assert_eq!(status_of(&bg_id).as_deref(), Some("done"));
}

#[test]
fn additive_generation_upgrade_refuses_at_retry_and_expiry_boundaries_without_effect() {
    let clock = Clock::new(NOW);
    let db_path = temp_db("upgraded");
    let temp_dir = db_path.parent().expect("temp dir").to_path_buf();
    let human = generate_keypair(
        "human:live100-positive",
        PrincipalKind::Human,
        None,
        None,
    )
    .expect("human");

    {
        let mut engine = Engine::open(&db_path, Durability::Normal).expect("prepare engine");
        engine.register_principal(&human).expect("register principal");
        engine
            .create_scope(SCOPE, "Live 100 positive", "team", &human)
            .expect("create scope");
    }

    // Perform the additive TS recovery migration and seed boundary schedule rows.
    {
        let conn = schema::open(&db_path, Durability::Normal).expect("raw open");
        conn.execute_batch(
            "ALTER TABLE work_orders ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE work_orders ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE work_orders ADD COLUMN next_eligible_at INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE work_orders ADD COLUMN failure_code TEXT;
             ALTER TABLE work_orders ADD COLUMN input_revision TEXT;
             ALTER TABLE work_orders ADD COLUMN effect_key TEXT;
             CREATE INDEX IF NOT EXISTS idx_work_orders_live100_eligibility
               ON work_orders(scope_id, status, next_eligible_at, created_at, id);",
        )
        .expect("additive generation upgrade");
        let retry_due = NOW + 4_000;
        conn.execute(
            "INSERT INTO work_orders
             (id, scope_id, kind, operation_json, status, created_by, created_at,
              lease_owner, lease_expires_at, result_json, updated_at,
              generation, attempt, next_eligible_at, failure_code, input_revision, effect_key)
             VALUES (?1, ?2, 'learning.refresh', ?3, 'open', ?4, ?5,
                     NULL, NULL, NULL, ?5, 2, 2, ?6, 'transient', 'rev:retry', NULL)",
            params![
                "wo_retry_boundary",
                SCOPE,
                json!({"revision": 1}).to_string(),
                human.principal_id,
                NOW,
                retry_due
            ],
        )
        .expect("seed retry boundary row");
        let expiry_created = NOW + 1;
        conn.execute(
            "INSERT INTO work_orders
             (id, scope_id, kind, operation_json, status, created_by, created_at,
              lease_owner, lease_expires_at, result_json, updated_at,
              generation, attempt, next_eligible_at, failure_code, input_revision, effect_key)
             VALUES (?1, ?2, 'learning.refresh', ?3, 'claimed', ?4, ?5,
                     'agent:ts', ?6, NULL, ?5, 2, 2, 0, NULL, 'rev:expiry', NULL)",
            params![
                "wo_expired_boundary",
                SCOPE,
                json!({"revision": 2}).to_string(),
                human.principal_id,
                expiry_created,
                NOW
            ],
        )
        .expect("seed expiry boundary row");
    }

    let tick = clock.clone();
    let mut engine = Engine::open(&db_path, Durability::Normal)
        .expect("reopen upgraded store")
        .with_now(move || tick.now());
    let columns = column_names(engine.gateway().conn(), "work_orders").expect("columns");
    assert!(
        columns.iter().any(|name| name == "generation"),
        "fixture must carry the additive generation column"
    );

    let retry_before = load_recovery_row(engine.gateway().conn(), "wo_retry_boundary");
    let expiry_before = load_recovery_row(engine.gateway().conn(), "wo_expired_boundary");
    let count_before = work_order_count(engine.gateway().conn());

    // Expiry boundary at exact equality: TS would permit reclaim; native refuses.
    clock.set(NOW);
    assert_typed_refusal(
        engine.gateway_mut().try_claim_work_order(
            "wo_expired_boundary",
            SCOPE,
            "worker:native",
            NOW + 1_000,
        ),
        "claim expired lease at expiry boundary",
    );
    assert_eq!(
        load_recovery_row(engine.gateway().conn(), "wo_expired_boundary"),
        expiry_before,
        "refused expiry claim must not mutate the upgraded row"
    );
    assert_typed_refusal(
        engine
            .gateway_mut()
            .update_work_order_status(
                "wo_expired_boundary",
                SCOPE,
                "done",
                Some(json!({"native": true})),
            ),
        "submit expired lease at expiry boundary",
    );
    assert_eq!(
        load_recovery_row(engine.gateway().conn(), "wo_expired_boundary"),
        expiry_before,
        "refused expiry submit must not mutate the upgraded row"
    );

    // Retry boundary: neither before nor exactly at the due instant may native
    // claim the TS-scheduled open row.
    clock.set(NOW + 3_999);
    assert_typed_refusal(
        engine.gateway_mut().try_claim_work_order(
            "wo_retry_boundary",
            SCOPE,
            "worker:native",
            clock.now() + 1_000,
        ),
        "claim retry one tick before due boundary",
    );
    assert_eq!(
        load_recovery_row(engine.gateway().conn(), "wo_retry_boundary"),
        retry_before,
        "refused early retry claim must not mutate the upgraded row"
    );
    clock.set(NOW + 4_000);
    assert_typed_refusal(
        engine.gateway_mut().try_claim_work_order(
            "wo_retry_boundary",
            SCOPE,
            "worker:native",
            clock.now() + 1_000,
        ),
        "claim retry at due boundary",
    );
    assert_eq!(
        load_recovery_row(engine.gateway().conn(), "wo_retry_boundary"),
        retry_before,
        "refused due retry claim must not mutate the upgraded row"
    );

    // Create and background processor refuse before adding or draining work.
    assert_typed_refusal(
        engine.gateway_mut().insert_work_order(
            SCOPE,
            "rebuild",
            json!({"boundary": "retry"}),
            &human.principal_id,
        ),
        "create work at retry boundary",
    );
    assert_eq!(
        work_order_count(engine.gateway().conn()),
        count_before,
        "refused create must not insert a work order"
    );
    assert_typed_refusal(
        engine.run_background_jobs(SCOPE, &human),
        "background processor at due boundaries",
    );
    assert_eq!(
        work_order_count(engine.gateway().conn()),
        count_before,
        "refused background processor must not insert a work order"
    );
    assert_eq!(
        load_recovery_row(engine.gateway().conn(), "wo_retry_boundary"),
        retry_before,
        "retry boundary row must remain unchanged"
    );
    assert_eq!(
        load_recovery_row(engine.gateway().conn(), "wo_expired_boundary"),
        expiry_before,
        "expiry boundary row must remain unchanged"
    );

    drop(engine);
    let _ = std::fs::remove_dir_all(&temp_dir);
}
