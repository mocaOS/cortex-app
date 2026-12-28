//! Live correctness 102 — positive consumer compatibility fixture.
//!
//! Old plain recall reads and the supported existing `as_of` clocks remain
//! usable through the native engine, HTTP `/v1/recall` and MCP `cortex_recall`:
//! - a request with no clock or restriction fields is an unrestricted read;
//! - `asOfValid`/`as_of_valid` and `asOfRecorded`/`as_of_recorded` still apply
//!   the bi-temporal visibility filter at inclusive boundaries;
//! - both camelCase and snake_case clock aliases behave identically on HTTP
//!   and MCP, and no new restriction field is required.

use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use cortexd::crypto::generate_keypair;
use cortexd::engine::{Engine, EvidenceInput, RecallOptions};
use cortexd::http::{self, HttpState};
use cortexd::mcp::McpServer;
use cortexd::model::PrincipalKind;
use serde_json::{json, Value};

const NOW: i64 = 1_788_220_800_000;
const LATE_RECORDED: i64 = NOW + 10_000;
const EARLY_VALID: i64 = 1_000;
const LATE_VALID: i64 = 2_000;
const QUERY: &str = "maintenance";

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

struct Fixture {
    engine: Engine,
    scope: String,
    early_id: String,
    late_id: String,
}

fn fixture(label: &str) -> Fixture {
    let clock = Clock::new(NOW);
    let tick = clock.clone();
    let mut engine = Engine::in_memory()
        .expect("engine")
        .with_now(move || tick.now());
    let human = generate_keypair(
        "human:live102-positive",
        PrincipalKind::Human,
        None,
        None,
    )
    .expect("human");
    engine.register_principal(&human).expect("register principal");
    let scope = format!("scope:live102-positive-{label}");
    engine
        .create_scope(&scope, "Live 102 positive", "team", &human)
        .expect("create scope");

    let mut early = EvidenceInput::new(
        &scope,
        "The zephyrquill maintenance window is Monday.",
    );
    early.valid_at = Some(EARLY_VALID);
    let early_id = engine
        .record_evidence(early, &human)
        .expect("record early evidence")
        .id;

    clock.set(LATE_RECORDED);
    let mut late = EvidenceInput::new(
        &scope,
        "The marlinspur maintenance window is Friday.",
    );
    late.valid_at = Some(LATE_VALID);
    let late_id = engine
        .record_evidence(late, &human)
        .expect("record late evidence")
        .id;

    Fixture {
        engine,
        scope,
        early_id,
        late_id,
    }
}

fn assert_ids(items: &[Value], present: &[&str], absent: &[&str], label: &str) {
    let ids: Vec<String> = items
        .iter()
        .filter_map(|item| item.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    for expected in present {
        assert!(
            ids.iter().any(|id| id == expected),
            "{label}: expected {expected} present, got {ids:?}"
        );
    }
    for unexpected in absent {
        assert!(
            !ids.iter().any(|id| id == unexpected),
            "{label}: expected {unexpected} absent, got {ids:?}"
        );
    }
}

fn http_recall(state: &HttpState, body: Value) -> Value {
    let query = HashMap::new();
    let (status, response) = http::dispatch(state, "POST", "/v1/recall", &query, Some(&body));
    assert_eq!(status, 200, "HTTP recall must succeed: {response}");
    assert_eq!(
        response["success"],
        json!(true),
        "HTTP recall envelope: {response}"
    );
    response["result"].clone()
}

fn mcp_recall(server: &McpServer, args: Value) -> Value {
    let request = json!({
        "jsonrpc": "2.0",
        "id": "live102-positive",
        "method": "tools/call",
        "params": {"name": "cortex_recall", "arguments": args},
    });
    let response = server
        .handle_message(&request.to_string(), None)
        .expect("MCP response");
    assert_ne!(
        response["result"]["isError"],
        json!(true),
        "MCP recall must not return an error: {response}"
    );
    response["result"]["structuredContent"].clone()
}

#[test]
fn old_plain_read_survives_engine_http_and_mcp() {
    let Fixture {
        engine,
        scope,
        early_id,
        late_id,
    } = fixture("plain");
    let present = [early_id.as_str(), late_id.as_str()];

    // Pre-existing engine entry points (no clock, no restriction fields).
    let legacy_engine = engine
        .recall(&scope, QUERY, 10)
        .expect("legacy engine recall");
    assert_eq!(legacy_engine.status, "ok");
    assert_ids(&legacy_engine.items, &present, &[], "legacy engine recall");
    assert!(
        legacy_engine.stats["asOfValid"].is_null(),
        "plain engine recall must not fabricate a valid clock: {}",
        legacy_engine.stats
    );
    assert!(
        legacy_engine.stats["asOfRecorded"].is_null(),
        "plain engine recall must not fabricate a recorded clock: {}",
        legacy_engine.stats
    );

    let options_engine = engine
        .recall_scopes(&[scope.clone()], QUERY, &RecallOptions::new(10))
        .expect("options engine recall");
    assert_eq!(options_engine.status, "ok");
    assert_ids(
        &options_engine.items,
        &present,
        &[],
        "RecallOptions::new plain recall",
    );
    assert!(options_engine.stats["asOfValid"].is_null());
    assert!(options_engine.stats["asOfRecorded"].is_null());

    let shared = Arc::new(Mutex::new(engine));
    let http_state = HttpState::new(Arc::clone(&shared));
    let mcp_server = McpServer::from_shared_engine(Arc::clone(&shared));

    // Old plain HTTP shapes in both existing scope-key spellings; the minimal
    // camelCase request omits k to exercise the legacy default.
    for (label, body) in [
        (
            "HTTP plain camelCase",
            json!({"scopeId": scope.clone(), "query": QUERY}),
        ),
        (
            "HTTP plain snake_case",
            json!({"scope_id": scope.clone(), "query": QUERY, "k": 10}),
        ),
    ] {
        let result = http_recall(&http_state, body);
        assert_eq!(result["status"], json!("ok"), "{label}: {result}");
        assert_ids(
            result["items"].as_array().expect("items"),
            &present,
            &[],
            label,
        );
        assert!(
            result["stats"]["asOfValid"].is_null(),
            "{label}: plain read changed valid clock stats: {result}"
        );
        assert!(
            result["stats"]["asOfRecorded"].is_null(),
            "{label}: plain read changed recorded clock stats: {result}"
        );
    }

    // Old plain MCP shapes: standard snake scope key with default k, and the
    // accepted camelCase scope alias.
    for (label, args) in [
        (
            "MCP plain snake scope",
            json!({"scope_id": scope.clone(), "query": QUERY}),
        ),
        (
            "MCP plain camel scope",
            json!({"scopeId": scope.clone(), "query": QUERY, "k": 10}),
        ),
    ] {
        let content = mcp_recall(&mcp_server, args);
        assert_eq!(content["status"], json!("ok"), "{label}: {content}");
        assert_ids(
            content["items"].as_array().expect("items"),
            &present,
            &[],
            label,
        );
        assert!(
            content["stats"]["asOfValid"].is_null(),
            "{label}: plain read changed valid clock stats: {content}"
        );
        assert!(
            content["stats"]["asOfRecorded"].is_null(),
            "{label}: plain read changed recorded clock stats: {content}"
        );
    }
}

#[test]
fn supported_clock_aliases_still_filter_on_engine_http_and_mcp() {
    let Fixture {
        engine,
        scope,
        early_id,
        late_id,
    } = fixture("clocks");
    let early = [early_id.as_str()];
    let late = [late_id.as_str()];
    let neither: [&str; 0] = [];

    // Existing engine clock API, including inclusive boundaries.
    let valid_before = engine
        .recall_scopes(
            &[scope.clone()],
            QUERY,
            &RecallOptions::new(10).with_as_of(Some(EARLY_VALID - 1), None),
        )
        .expect("valid clock before early boundary");
    assert_eq!(valid_before.status, "nothing_known");
    assert_ids(&valid_before.items, &neither, &early, "valid before boundary");

    let valid_at = engine
        .recall_scopes(
            &[scope.clone()],
            QUERY,
            &RecallOptions::new(10).with_as_of(Some(1_500), None),
        )
        .expect("valid clock between documents");
    assert_eq!(valid_at.status, "ok");
    assert_ids(&valid_at.items, &early, &late, "valid clock between documents");
    assert_eq!(valid_at.stats["asOfValid"], json!(1_500));
    assert!(valid_at.stats["asOfRecorded"].is_null());

    let valid_equality = engine
        .recall_scopes(
            &[scope.clone()],
            QUERY,
            &RecallOptions::new(10).with_as_of(Some(EARLY_VALID), None),
        )
        .expect("valid clock at early boundary");
    assert_ids(
        &valid_equality.items,
        &early,
        &late,
        "valid clock equality includes early document",
    );

    let recorded_before = engine
        .recall_scopes(
            &[scope.clone()],
            QUERY,
            &RecallOptions::new(10).with_as_of(None, Some(NOW - 1)),
        )
        .expect("recorded clock before early recording");
    assert_eq!(recorded_before.status, "nothing_known");
    assert_ids(
        &recorded_before.items,
        &neither,
        &early,
        "recorded before boundary",
    );

    let recorded_at = engine
        .recall_scopes(
            &[scope.clone()],
            QUERY,
            &RecallOptions::new(10).with_as_of(None, Some(NOW)),
        )
        .expect("recorded clock at early recording");
    assert_eq!(recorded_at.status, "ok");
    assert_ids(
        &recorded_at.items,
        &early,
        &late,
        "recorded clock equality includes early document",
    );
    assert_eq!(recorded_at.stats["asOfRecorded"], json!(NOW));
    assert!(recorded_at.stats["asOfValid"].is_null());

    let combined = engine
        .recall_scopes(
            &[scope.clone()],
            QUERY,
            &RecallOptions::new(10).with_as_of(Some(LATE_VALID), Some(NOW)),
        )
        .expect("both clocks supported together");
    assert_ids(
        &combined.items,
        &early,
        &late,
        "both clocks: late document fails recorded cutoff",
    );
    assert_eq!(combined.stats["asOfValid"], json!(LATE_VALID));
    assert_eq!(combined.stats["asOfRecorded"], json!(NOW));

    let shared = Arc::new(Mutex::new(engine));
    let http_state = HttpState::new(Arc::clone(&shared));
    let mcp_server = McpServer::from_shared_engine(Arc::clone(&shared));

    // HTTP: supported clock aliases in both casing families.
    let http_valid_camel = http_recall(
        &http_state,
        json!({
            "scopeId": scope.clone(),
            "query": QUERY,
            "k": 10,
            "asOfValid": 1_500,
        }),
    );
    assert_eq!(http_valid_camel["status"], json!("ok"));
    assert_ids(
        http_valid_camel["items"].as_array().expect("items"),
        &early,
        &late,
        "HTTP asOfValid camelCase",
    );
    assert_eq!(http_valid_camel["stats"]["asOfValid"], json!(1_500));
    assert!(http_valid_camel["stats"]["asOfRecorded"].is_null());

    let http_valid_snake = http_recall(
        &http_state,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "as_of_valid": EARLY_VALID,
        }),
    );
    assert_eq!(http_valid_snake["status"], json!("ok"));
    assert_ids(
        http_valid_snake["items"].as_array().expect("items"),
        &early,
        &late,
        "HTTP as_of_valid snake_case at boundary",
    );
    assert_eq!(http_valid_snake["stats"]["asOfValid"], json!(EARLY_VALID));

    let http_recorded_camel = http_recall(
        &http_state,
        json!({
            "scopeId": scope.clone(),
            "query": QUERY,
            "k": 10,
            "asOfRecorded": NOW,
        }),
    );
    assert_eq!(http_recorded_camel["status"], json!("ok"));
    assert_ids(
        http_recorded_camel["items"].as_array().expect("items"),
        &early,
        &late,
        "HTTP asOfRecorded camelCase",
    );
    assert_eq!(http_recorded_camel["stats"]["asOfRecorded"], json!(NOW));
    assert!(http_recorded_camel["stats"]["asOfValid"].is_null());

    let http_recorded_snake = http_recall(
        &http_state,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "as_of_recorded": NOW,
        }),
    );
    assert_eq!(http_recorded_snake["status"], json!("ok"));
    assert_ids(
        http_recorded_snake["items"].as_array().expect("items"),
        &early,
        &late,
        "HTTP as_of_recorded snake_case",
    );
    assert_eq!(http_recorded_snake["stats"]["asOfRecorded"], json!(NOW));
    assert!(http_recorded_snake["stats"]["asOfValid"].is_null());

    let http_recorded_before = http_recall(
        &http_state,
        json!({
            "scopeId": scope.clone(),
            "query": QUERY,
            "k": 10,
            "asOfRecorded": NOW - 1,
        }),
    );
    assert_eq!(http_recorded_before["status"], json!("nothing_known"));
    assert_ids(
        http_recorded_before["items"].as_array().expect("items"),
        &neither,
        &early,
        "HTTP recorded clock before boundary",
    );

    let http_combined = http_recall(
        &http_state,
        json!({
            "scopeId": scope.clone(),
            "query": QUERY,
            "k": 10,
            "asOfValid": LATE_VALID,
            "asOfRecorded": NOW,
        }),
    );
    assert_eq!(http_combined["status"], json!("ok"));
    assert_ids(
        http_combined["items"].as_array().expect("items"),
        &early,
        &late,
        "HTTP both clocks",
    );

    // MCP: the same supported clock aliases and boundaries.
    let mcp_valid_snake = mcp_recall(
        &mcp_server,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "as_of_valid": 1_500,
        }),
    );
    assert_eq!(mcp_valid_snake["status"], json!("ok"));
    assert_ids(
        mcp_valid_snake["items"].as_array().expect("items"),
        &early,
        &late,
        "MCP as_of_valid snake_case",
    );
    assert_eq!(mcp_valid_snake["stats"]["asOfValid"], json!(1_500));

    let mcp_valid_camel = mcp_recall(
        &mcp_server,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "asOfValid": EARLY_VALID,
        }),
    );
    assert_eq!(mcp_valid_camel["status"], json!("ok"));
    assert_ids(
        mcp_valid_camel["items"].as_array().expect("items"),
        &early,
        &late,
        "MCP asOfValid camelCase at boundary",
    );
    assert_eq!(mcp_valid_camel["stats"]["asOfValid"], json!(EARLY_VALID));

    let mcp_recorded_snake = mcp_recall(
        &mcp_server,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "as_of_recorded": NOW,
        }),
    );
    assert_eq!(mcp_recorded_snake["status"], json!("ok"));
    assert_ids(
        mcp_recorded_snake["items"].as_array().expect("items"),
        &early,
        &late,
        "MCP as_of_recorded snake_case",
    );
    assert_eq!(mcp_recorded_snake["stats"]["asOfRecorded"], json!(NOW));
    assert!(mcp_recorded_snake["stats"]["asOfValid"].is_null());

    let mcp_recorded_camel = mcp_recall(
        &mcp_server,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "asOfRecorded": NOW,
        }),
    );
    assert_eq!(mcp_recorded_camel["status"], json!("ok"));
    assert_ids(
        mcp_recorded_camel["items"].as_array().expect("items"),
        &early,
        &late,
        "MCP asOfRecorded camelCase",
    );
    assert_eq!(mcp_recorded_camel["stats"]["asOfRecorded"], json!(NOW));
    assert!(mcp_recorded_camel["stats"]["asOfValid"].is_null());

    let mcp_recorded_before = mcp_recall(
        &mcp_server,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "as_of_recorded": NOW - 1,
        }),
    );
    assert_eq!(mcp_recorded_before["status"], json!("nothing_known"));
    assert_ids(
        mcp_recorded_before["items"].as_array().expect("items"),
        &neither,
        &early,
        "MCP recorded clock before boundary",
    );

    let mcp_combined = mcp_recall(
        &mcp_server,
        json!({
            "scope_id": scope.clone(),
            "query": QUERY,
            "k": 10,
            "as_of_valid": LATE_VALID,
            "as_of_recorded": NOW,
        }),
    );
    assert_eq!(mcp_combined["status"], json!("ok"));
    assert_ids(
        mcp_combined["items"].as_array().expect("items"),
        &early,
        &late,
        "MCP both clocks",
    );
}
