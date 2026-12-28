//! Spec 28 §102 lane 8 (Versions) — negative consumer test for native
//! HTTP and MCP recall compatibility.
//!
//! Known-bad counterexample: an unsupported restriction field (one of the six
//! new fields `labels`, `pageSlug`/`page_slug`, `referenceTime`/
//! `reference_time`, `timeZone`/`time_zone`, `eventInterval`/
//! `event_interval`, `sourceContextTokens`/`source_context_tokens`) or a
//! malformed `asOfValid`/`asOfRecorded` clock is silently dropped by the
//! native decoders (`.and_then(Value::as_i64)` and unchecked lookups), so the
//! request becomes a plain recall: HTTP `200` with hits, or an MCP tool result
//! without `isError` and with hits. The contract requires a typed,
//! non-retryable refusal (`unsupported_action` or `invalid_argument`) with no
//! recall payload, including on an empty scope. Matched controls prove that
//! unrestricted recall and the already-supported clocks keep working.
//!
//! Public surface only: `http::dispatch` and `McpServer::handle_message`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use cortexd::crypto::generate_keypair;
use cortexd::engine::{Engine, EvidenceInput};
use cortexd::http::{self, HttpState};
use cortexd::mcp::McpServer;
use cortexd::model::PrincipalKind;
use serde_json::{json, Value};

const NOW: i64 = 1_788_220_800_000; // 2026-09-01T00:00:00Z
const VALID_AT: i64 = 1_788_220_000_000;
const SCOPE: &str = "scope:live102-negative";
const EMPTY_SCOPE: &str = "scope:live102-negative-empty";
const QUERY: &str = "obsidianvault";

struct Fixture {
    shared: Arc<Mutex<Engine>>,
    evidence_id: String,
}

fn fixture() -> Fixture {
    let mut engine = Engine::in_memory().expect("engine").with_now(|| NOW);
    let human = generate_keypair(
        "human:live102-negative",
        PrincipalKind::Human,
        None,
        None,
    )
    .expect("keypair");
    engine
        .register_principal(&human)
        .expect("register principal");
    engine
        .create_scope(SCOPE, "live102 negative", "team", &human)
        .expect("create scope");
    engine
        .create_scope(EMPTY_SCOPE, "live102 negative empty", "team", &human)
        .expect("create empty scope");

    let mut input = EvidenceInput::new(SCOPE, "The obsidianvault key rotates on 2027-01-01.");
    input.source_class = "doc".to_string();
    input.valid_at = Some(VALID_AT);
    let evidence = engine
        .record_evidence(input, &human)
        .expect("record seeded evidence");

    Fixture {
        shared: Arc::new(Mutex::new(engine)),
        evidence_id: evidence.id,
    }
}

fn http_recall(state: &HttpState, body: &Value) -> (u16, Value) {
    let query = HashMap::new();
    http::dispatch(state, "POST", "/v1/recall", &query, Some(body))
}

fn mcp_recall(server: &McpServer, arguments: Value) -> Value {
    let envelope = json!({
        "jsonrpc": "2.0",
        "id": "102",
        "method": "tools/call",
        "params": {"name": "cortex_recall", "arguments": arguments},
    });
    server
        .handle_message(&envelope.to_string(), None)
        .expect("mcp response")
}

fn items_contain(items: &Value, id: &str) -> bool {
    items
        .as_array()
        .map(|values| {
            values
                .iter()
                .any(|item| item["id"].as_str() == Some(id))
        })
        .unwrap_or(false)
}

fn assert_http_typed_refusal(label: &str, state: &HttpState, body: Value) {
    let (status, response) = http_recall(state, &body);
    assert_ne!(
        status, 200,
        "{label}: unsupported restriction became plain recall: {response}"
    );
    assert_eq!(
        response["success"],
        json!(false),
        "{label}: refusal must use the error envelope: {response}"
    );
    let code = response["code"]
        .as_str()
        .unwrap_or_else(|| panic!("{label}: missing typed error code: {response}"));
    assert!(
        matches!(code, "unsupported_action" | "invalid_argument"),
        "{label}: expected typed unsupported_action or invalid_argument, got {code}: {response}"
    );
    assert_eq!(
        response["retryable"],
        json!(false),
        "{label}: restriction refusal must be non-retryable: {response}"
    );
    assert!(
        !response["error"].as_str().unwrap_or("").trim().is_empty(),
        "{label}: refusal must carry a non-empty error reason: {response}"
    );
    assert!(
        response.get("result").is_none(),
        "{label}: refused request must not carry a plain recall payload: {response}"
    );
    match code {
        "invalid_argument" => {
            assert_eq!(status, 400, "{label}: invalid_argument maps to 400: {response}")
        }
        "unsupported_action" => {
            assert_eq!(status, 501, "{label}: unsupported_action maps to 501: {response}")
        }
        _ => unreachable!(),
    }
}

fn assert_mcp_typed_refusal(label: &str, server: &McpServer, arguments: Value) {
    let response = mcp_recall(server, arguments);
    let result = &response["result"];
    assert_eq!(
        result["isError"],
        json!(true),
        "{label}: unsupported restriction became plain recall: {response}"
    );
    let structured = &result["structuredContent"];
    let code = structured["code"]
        .as_str()
        .unwrap_or_else(|| panic!("{label}: missing typed tool error code: {response}"));
    assert!(
        matches!(code, "unsupported_action" | "invalid_argument"),
        "{label}: expected typed unsupported_action or invalid_argument, got {code}: {response}"
    );
    assert_eq!(
        structured["retryable"],
        json!(false),
        "{label}: restriction refusal must be non-retryable: {response}"
    );
    assert!(
        !structured["reason"].as_str().unwrap_or("").trim().is_empty(),
        "{label}: refusal must carry a non-empty reason: {response}"
    );
    assert!(
        structured.get("items").is_none() && structured.get("hits").is_none(),
        "{label}: refused tool call must not carry recall results: {response}"
    );
}

#[test]
fn unsupported_restriction_fields_never_become_plain_recall() {
    let f = fixture();
    let state = HttpState::new(Arc::clone(&f.shared));
    let server = McpServer::from_shared_engine(Arc::clone(&f.shared));

    let interval = json!({"start": NOW - 86_400_000_i64, "end": NOW + 86_400_000_i64});
    let cases: Vec<(&str, Value)> = vec![
        ("labels", json!({"all": {"team": "platform"}})),
        ("pageSlug", json!("atlas-maintenance")),
        ("page_slug", json!("atlas-maintenance")),
        ("referenceTime", json!(NOW)),
        ("reference_time", json!(NOW)),
        ("timeZone", json!("UTC")),
        ("time_zone", json!("UTC")),
        ("eventInterval", interval.clone()),
        ("event_interval", interval),
        ("sourceContextTokens", json!(256)),
        ("source_context_tokens", json!(256)),
    ];

    for (field, value) in &cases {
        let mut http_body = json!({"scopeId": SCOPE, "query": QUERY, "k": 5});
        http_body[*field] = value.clone();
        let label = format!("HTTP unsupported field {field}");
        assert_http_typed_refusal(&label, &state, http_body);

        let mut mcp_args = json!({"scope_id": SCOPE, "query": QUERY, "k": 5});
        mcp_args[*field] = value.clone();
        let label = format!("MCP unsupported field {field}");
        assert_mcp_typed_refusal(&label, &server, mcp_args);
    }
}

#[test]
fn malformed_clocks_never_become_plain_recall() {
    let f = fixture();
    let state = HttpState::new(Arc::clone(&f.shared));
    let server = McpServer::from_shared_engine(Arc::clone(&f.shared));

    let cases: Vec<(&str, Value)> = vec![
        ("asOfValid", json!("not-a-timestamp")),
        ("as_of_valid", json!(true)),
        ("asOfValid", json!(1.5)),
        ("as_of_recorded", json!("not-a-timestamp")),
        ("asOfRecorded", json!(9_007_199_254_740_992_u64)),
        ("as_of_valid", json!({"epochMs": NOW})),
        ("asOfRecorded", json!(1.5)),
        ("as_of_recorded", json!(-1)),
    ];

    for (field, value) in &cases {
        let mut http_body = json!({"scopeId": SCOPE, "query": QUERY, "k": 5});
        http_body[*field] = value.clone();
        let label = format!("HTTP malformed clock {field}={value}");
        assert_http_typed_refusal(&label, &state, http_body);

        let mut mcp_args = json!({"scope_id": SCOPE, "query": QUERY, "k": 5});
        mcp_args[*field] = value.clone();
        let label = format!("MCP malformed clock {field}={value}");
        assert_mcp_typed_refusal(&label, &server, mcp_args);
    }
}

#[test]
fn unsupported_restriction_on_empty_scope_still_refuses() {
    let f = fixture();
    let state = HttpState::new(Arc::clone(&f.shared));
    let server = McpServer::from_shared_engine(Arc::clone(&f.shared));

    let mut http_body = json!({"scopeId": EMPTY_SCOPE, "query": QUERY, "k": 5});
    http_body["eventInterval"] = json!({"start": NOW - 1_000, "end": NOW + 1_000});
    assert_http_typed_refusal("HTTP empty scope eventInterval", &state, http_body);

    let mut mcp_args = json!({"scope_id": EMPTY_SCOPE, "query": QUERY, "k": 5});
    mcp_args["page_slug"] = json!("atlas-maintenance");
    assert_mcp_typed_refusal("MCP empty scope page_slug", &server, mcp_args);

    let mut http_bad_clock = json!({"scopeId": EMPTY_SCOPE, "query": QUERY, "k": 5});
    http_bad_clock["asOfRecorded"] = json!(true);
    assert_http_typed_refusal(
        "HTTP empty scope malformed clock",
        &state,
        http_bad_clock,
    );
}

#[test]
fn supported_clocks_and_unrestricted_recall_are_preserved() {
    let f = fixture();
    let state = HttpState::new(Arc::clone(&f.shared));
    let server = McpServer::from_shared_engine(Arc::clone(&f.shared));

    // Unrestricted HTTP recall remains a plain read with the seeded hit.
    let (status, body) = http_recall(
        &state,
        &json!({"scopeId": SCOPE, "query": QUERY, "k": 5}),
    );
    assert_eq!(status, 200, "unrestricted HTTP recall succeeds: {body}");
    assert_eq!(body["success"], json!(true), "{body}");
    assert_eq!(body["result"]["status"], json!("ok"), "{body}");
    assert!(
        items_contain(&body["result"]["items"], &f.evidence_id),
        "unrestricted HTTP recall returns the seeded evidence: {body}"
    );

    // Unrestricted MCP recall remains a plain read with the seeded hit.
    let response = mcp_recall(
        &server,
        json!({"scope_id": SCOPE, "query": QUERY, "k": 5}),
    );
    assert!(
        !response["result"]["isError"].as_bool().unwrap_or(false),
        "unrestricted MCP recall succeeds: {response}"
    );
    let structured = &response["result"]["structuredContent"];
    assert_eq!(structured["status"], json!("ok"), "{response}");
    assert!(
        items_contain(&structured["items"], &f.evidence_id),
        "unrestricted MCP recall returns the seeded evidence: {response}"
    );

    // Supported camelCase validity clock includes the seeded evidence.
    let (status, body) = http_recall(
        &state,
        &json!({
            "scopeId": SCOPE,
            "query": QUERY,
            "k": 5,
            "asOfValid": VALID_AT + 1,
        }),
    );
    assert_eq!(status, 200, "supported asOfValid clock succeeds: {body}");
    assert!(
        items_contain(&body["result"]["items"], &f.evidence_id),
        "asOfValid after valid_at includes the evidence: {body}"
    );

    // Supported snake_case validity clock still filters before valid_at.
    let (status, body) = http_recall(
        &state,
        &json!({
            "scopeId": SCOPE,
            "query": QUERY,
            "k": 5,
            "as_of_valid": VALID_AT - 1,
        }),
    );
    assert_eq!(status, 200, "supported as_of_valid clock succeeds: {body}");
    assert_eq!(body["result"]["status"], json!("nothing_known"), "{body}");
    assert!(
        body["result"]["items"]
            .as_array()
            .map(Vec::is_empty)
            .unwrap_or(false),
        "as_of_valid before valid_at filters the evidence: {body}"
    );

    // Supported knowledge clocks work in both casings and directions.
    let (status, body) = http_recall(
        &state,
        &json!({
            "scopeId": SCOPE,
            "query": QUERY,
            "k": 5,
            "as_of_recorded": NOW - 1,
        }),
    );
    assert_eq!(
        status, 200,
        "supported as_of_recorded clock succeeds: {body}"
    );
    assert_eq!(body["result"]["status"], json!("nothing_known"), "{body}");
    let (status, body) = http_recall(
        &state,
        &json!({
            "scopeId": SCOPE,
            "query": QUERY,
            "k": 5,
            "asOfRecorded": NOW + 1,
        }),
    );
    assert_eq!(status, 200, "supported asOfRecorded clock succeeds: {body}");
    assert!(
        items_contain(&body["result"]["items"], &f.evidence_id),
        "asOfRecorded at or after recorded_at includes the evidence: {body}"
    );

    // MCP supported clocks: snake_case validity include and camelCase
    // knowledge exclusion.
    let response = mcp_recall(
        &server,
        json!({
            "scope_id": SCOPE,
            "query": QUERY,
            "k": 5,
            "as_of_valid": VALID_AT + 1,
        }),
    );
    let structured = &response["result"]["structuredContent"];
    assert!(
        items_contain(&structured["items"], &f.evidence_id),
        "MCP as_of_valid after valid_at includes the evidence: {response}"
    );
    let response = mcp_recall(
        &server,
        json!({
            "scope_id": SCOPE,
            "query": QUERY,
            "k": 5,
            "asOfRecorded": NOW - 1,
        }),
    );
    let structured = &response["result"]["structuredContent"];
    assert_eq!(
        structured["status"],
        json!("nothing_known"),
        "MCP asOfRecorded before recorded_at filters the evidence: {response}"
    );
    assert!(
        structured["items"]
            .as_array()
            .map(Vec::is_empty)
            .unwrap_or(false),
        "MCP filtered result carries no items: {response}"
    );
}
