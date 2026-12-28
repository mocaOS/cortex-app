//! HTTP surface: the same `/v1/*` routes as `packages/cli/src/server.ts`,
//! plus `/health` and `/mcp`.
//!
//! Every route resolves to one [`crate::engine::Engine`] operation, so the MCP
//! transport and the REST transport cannot drift: `/v1/record` and
//! `cortex_record` are the same function with a different envelope.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::{Query, State};
use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::engine::{
    BeliefInput, Engine, EntityInput, EvidenceInput, RecallOptions, RelationInput,
};
use crate::error::{CortexError, ReasonCode, Result};
use crate::mcp::{self, McpServer};
use crate::recall_compat::RecallCompatibility;

/// Shared state for the whole HTTP surface.
#[derive(Clone)]
pub struct HttpState {
    engine: Arc<Mutex<Engine>>,
    mcp: McpServer,
}

impl HttpState {
    pub fn new(engine: Arc<Mutex<Engine>>) -> Self {
        HttpState {
            mcp: McpServer::from_shared_engine(Arc::clone(&engine)),
            engine,
        }
    }

    fn with_engine<T>(&self, f: impl FnOnce(&mut Engine) -> Result<T>) -> Result<T> {
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| CortexError::reason(ReasonCode::InternalError, "engine lock poisoned"))?;
        f(&mut guard)
    }
}

/// Error envelope identical in shape to `errorResponse` in `server.ts`.
pub fn error_body(err: &CortexError) -> Value {
    json!({
        "success": false,
        "error": err.to_string(),
        "code": err.code(),
        "retryable": err.is_retryable(),
    })
}

fn status_for(err: &CortexError) -> u16 {
    match err.code() {
        "tombstone_blocked" => 409,
        "principal.not_registered"
        | "authority_violation"
        | "scope_violation"
        | "gateway.model_cannot_claim_human_authority" => 403,
        "cross_scope_parent" => 422,
        "scope_unknown" | "belief.not_found" | "not_found" => 404,
        "unsupported_action" => 501,
        "invalid_argument" | "evidence.empty" | "quote_not_found" | "supersede.no_target" => 400,
        _ => 500,
    }
}

fn ok(body: Value) -> (u16, Value) {
    (200, json!({ "success": true, "result": body }))
}

/// Route one request. This is the whole contract; the axum handlers below only
/// decode the transport into `(method, path, query, body)`.
pub fn dispatch(
    state: &HttpState,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    body: Option<&Value>,
) -> (u16, Value) {
    let method = method.to_uppercase();
    let path = path.trim_end_matches('/');
    let path = if path.is_empty() { "/" } else { path };
    let body = body.cloned().unwrap_or_else(|| json!({}));
    match route(state, &method, path, query, &body) {
        Ok(response) => response,
        Err(err) => (status_for(&err), error_body(&err)),
    }
}

fn route(
    state: &HttpState,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    body: &Value,
) -> Result<(u16, Value)> {
    match (method, path) {
        ("GET", "/") => Ok(ok(json!({
            "name": "cortex",
            "version": crate::VERSION,
            "engine": "sqlite",
            "routes": [
                "GET /health",
                "POST /v1/record",
                "POST /v1/recall",
                "POST /v1/assert",
                "POST /v1/forget",
                "POST /v1/approve",
                "GET /v1/graph",
                "POST /v1/graph",
                "GET /v1/scopes",
                "POST /v1/scopes",
                "POST /v1/verify",
                "GET /v1/sync/export",
                "POST /v1/sync/import",
                "POST /mcp",
            ],
        }))),
        ("GET", "/health") => Ok(ok(health(state)?)),
        ("POST", "/v1/record") => record(state, body),
        ("POST", "/v1/recall") => recall(state, body),
        ("POST", "/v1/assert") => assert(state, body),
        ("POST", "/v1/forget") => forget(state, body),
        ("POST", "/v1/approve") => approve(state, body),
        ("GET", "/v1/graph") => graph(state, &json_from_query(query)),
        ("POST", "/v1/graph") => graph(state, body),
        ("GET", "/v1/scopes") => scopes_list(state),
        ("POST", "/v1/scopes") => scopes_create(state, body),
        ("POST", "/v1/verify") => verify(state, body),
        ("GET", "/v1/sync/export") => sync_export(state, query),
        ("POST", "/v1/sync/import") => sync_import(state, body),
        (_, "/health")
        | (_, "/v1/record")
        | (_, "/v1/recall")
        | (_, "/v1/assert")
        | (_, "/v1/forget")
        | (_, "/v1/approve")
        | (_, "/v1/graph")
        | (_, "/v1/scopes")
        | (_, "/v1/verify")
        | (_, "/v1/sync/export")
        | (_, "/v1/sync/import") => Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            format!("no route for {method} {path}"),
        )),
        _ => Err(CortexError::reason(
            ReasonCode::NotFound,
            format!("no route for {method} {path}"),
        )),
    }
}

fn json_from_query(map: &HashMap<String, String>) -> Value {
    Value::Object(
        map.iter()
            .map(|(key, value)| (key.clone(), Value::String(value.clone())))
            .collect(),
    )
}

fn scope_arg(map: &HashMap<String, String>) -> Option<String> {
    map.get("scope")
        .or_else(|| map.get("scope_id"))
        .or_else(|| map.get("scopeId"))
        .cloned()
}

fn health(state: &HttpState) -> Result<Value> {
    state.with_engine(|engine| {
        let scopes = engine.gateway().list_scopes()?;
        Ok(json!({
            "status": "ok",
            "ok": true,
            "name": "cortex",
            "version": crate::VERSION,
            "engine": "sqlite",
            "runtime": "rust",
            "scopes": scopes.len(),
            "mcp": {"endpoint": "/mcp", "protocolVersion": mcp::PROTOCOL_VERSION},
        }))
    })
}

fn record(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    let scope_id = required_scope(body)?;
    ensure_write_scope(body, &scope_id)?;
    let content = required(body, "content", "content")?;
    let mut input = EvidenceInput::new(scope_id, content);
    if let Some(uri) = body.get("sourceUri").or_else(|| body.get("source_uri")) {
        input.source_uri = uri.as_str().map(str::to_string);
    }
    if let Some(class) = body.get("sourceClass").or_else(|| body.get("source_class")) {
        if let Some(class) = class.as_str() {
            input.source_class = class.to_string();
        }
    }
    input.valid_at = body
        .get("validAt")
        .or_else(|| body.get("valid_at"))
        .and_then(Value::as_i64);
    input.crypto_shred = body
        .get("cryptoShred")
        .or_else(|| body.get("crypto_shred"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    input.metadata = body.get("metadata").cloned();
    state.with_engine(|engine| {
        let signer = engine.first_principal()?;
        let record = engine.record_evidence(input, &signer)?;
        Ok(ok(json!({
            "evidenceId": record.id,
            "id": record.id,
            "seq": record.seq,
            "contentHash": record.content_hash,
            "status": record.status,
        })))
    })
}

fn recall(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    // Refuse unsupported restriction extensions and malformed clocks before
    // scope resolution or selection, so none of them can become plain recall.
    let compatibility = RecallCompatibility::parse(body)?;
    let singleton_owned = optional_scope(body, &["scopeId", "scope_id", "scope"])?;
    let singleton = singleton_owned.as_deref();
    let plural = read_scope_list(body)?;
    let query = required(body, "query", "query")?;
    let k = body
        .get("k")
        .and_then(Value::as_u64)
        .unwrap_or(8)
        .clamp(1, 50) as usize;
    state.with_engine(|engine| {
        let scopes = engine.resolve_scopes(singleton, plural.as_deref())?;
        let options = RecallOptions::new(k).with_as_of(
            compatibility.as_of_valid,
            compatibility.as_of_recorded,
        );
        let mut response = engine.recall_scopes(&scopes, &query, &options)?.to_value();
        compatibility.attach_restriction_receipt(&mut response);
        Ok(ok(response))
    })
}

fn assert(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    let scope_id = required_scope(body)?;
    ensure_write_scope(body, &scope_id)?;
    let claim_key = required(body, "claimKey", "claim_key")?;
    let content = required(body, "content", "content")?;
    let mut input = BeliefInput::new(scope_id, claim_key, content);
    if let Some(kind) = body.get("kind").and_then(Value::as_str) {
        input.kind = kind.to_string();
    }
    if let Some(standing) = body.get("standing").and_then(Value::as_str) {
        input.standing = Some(standing.to_string());
    }
    if let Some(operation) = body.get("operation").and_then(Value::as_str) {
        input.operation = Some(operation.to_string());
    }
    input.valid_at = body
        .get("validAt")
        .or_else(|| body.get("valid_at"))
        .and_then(Value::as_i64);
    input.approved_by_human = body
        .get("approvedByHuman")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    input.derived_from = string_array(body, "derivedFrom")
        .or_else(|| string_array(body, "derived_from"))
        .unwrap_or_default();
    input.quotes = string_array(body, "quotes").unwrap_or_default();
    input.entities = body
        .get("entities")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(|entity| {
                    entity
                        .get("name")
                        .and_then(Value::as_str)
                        .map(|name| EntityInput {
                            name: name.to_string(),
                            kind: entity
                                .get("kind")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        })
                })
                .collect()
        })
        .unwrap_or_default();
    input.relations = body
        .get("relations")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(|relation| {
                    let from = relation.get("from").and_then(Value::as_str)?;
                    let predicate = relation.get("predicate").and_then(Value::as_str)?;
                    let to = relation.get("to").and_then(Value::as_str)?;
                    Some(RelationInput {
                        from: from.to_string(),
                        predicate: predicate.to_string(),
                        to: to.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    state.with_engine(|engine| {
        let signer = engine.first_principal()?;
        let belief = engine.assert_belief(input, &signer)?;
        Ok(ok(json!({
            "beliefId": belief.id,
            "id": belief.id,
            "seq": belief.seq,
            "standing": belief.standing,
            "payloadHash": belief.payload_hash,
        })))
    })
}

fn forget(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    let scope_id = required_scope(body)?;
    ensure_write_scope(body, &scope_id)?;
    let target = body
        .get("targetId")
        .or_else(|| body.get("target_id"))
        .or_else(|| body.get("evidenceId"))
        .or_else(|| body.get("beliefId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let value = body
        .get("value")
        .and_then(Value::as_str)
        .map(str::to_string);
    if target.is_none() && value.is_none() {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "forget requires target_id or value",
        ));
    }
    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .unwrap_or("user request");
    let crypto_shred = body
        .get("cryptoShred")
        .or_else(|| body.get("crypto_shred"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    state.with_engine(|engine| {
        let signer = engine.first_principal()?;
        let report = engine.forget_target(
            &scope_id,
            target.as_deref(),
            value.as_deref(),
            reason,
            crypto_shred,
            &signer,
        )?;
        let value_hash = value
            .as_deref()
            .map(crate::crypto::normalize_value_key)
            .unwrap_or_default();
        Ok(ok(json!({
            "scopeId": report.scope_id,
            "valueHash": value_hash,
            "tombstoneIds": report.tombstone_ids,
            "withdrawn": report.withdrawn,
            "republished": report.republished,
            "survivingEvidence": report.surviving_evidence,
            "cryptoShredded": report.crypto_shredded,
            "auditHash": report.audit_hash,
        })))
    })
}

fn approve(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    let belief_id = required(body, "beliefId", "belief_id")?;
    let payload_hash = required(body, "payloadHash", "payload_hash")?;
    state.with_engine(|engine| {
        let signer = engine.first_principal()?;
        Ok(ok(engine.approve_belief(
            &belief_id,
            &payload_hash,
            &signer,
        )?))
    })
}

fn graph(state: &HttpState, map: &Value) -> Result<(u16, Value)> {
    let lookup = |key: &str| map.get(key).and_then(Value::as_str).map(str::to_string);
    let singleton_owned = optional_scope(map, &["scopeId", "scope_id", "scope"])?;
    let singleton = singleton_owned.as_deref();
    let plural = read_scope_list(map)?;
    let mode = lookup("mode");
    let belief_id = lookup("beliefId")
        .or_else(|| lookup("belief_id"))
        .or_else(|| lookup("why"));
    let entity = lookup("entity")
        .or_else(|| lookup("entity_id"))
        .or_else(|| lookup("entityId"))
        .or_else(|| lookup("entity_name"))
        .or_else(|| lookup("name"));
    let radius = map.get("radius").and_then(Value::as_u64).unwrap_or(1) as usize;
    let limit = map.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
    state.with_engine(|engine| {
        if mode.is_none() {
            let scopes = engine.resolve_scopes(singleton, plural.as_deref())?;
            if scopes.len() != 1 {
                return Err(CortexError::reason(
                    ReasonCode::InvalidArgument,
                    "GET /v1/graph without mode requires one concrete scope",
                ));
            }
            return Ok(ok(engine.graph_inspect(&scopes[0], belief_id.as_deref())?));
        }
        let mode = mode.unwrap_or_else(|| "stats".to_string());
        let response = match mode.as_str() {
            "stats" => engine.graph_stats_multi(
                &engine.resolve_scopes(singleton, plural.as_deref())?,
            )?,
            "entity" => {
                let scopes = engine.resolve_scopes(singleton, plural.as_deref())?;
                let query = entity.or_else(|| lookup("query")).unwrap_or_default();
                engine.graph_entity_multi(&scopes, &query, limit)?
            }
            "why" => {
                let scope_id = http_single_scope(engine, singleton, plural.as_deref())?;
                let belief_id = belief_id.ok_or_else(|| {
                    CortexError::reason(
                        ReasonCode::InvalidArgument,
                        "graph mode 'why' requires beliefId",
                    )
                })?;
                engine.graph_why(&scope_id, &belief_id)?
            }
            "neighborhood" => {
                let scope_id = http_single_scope(engine, singleton, plural.as_deref())?;
                let target = belief_id
                    .clone()
                    .or_else(|| entity.clone())
                    .or_else(|| lookup("target"));
                engine.graph_neighborhood(&scope_id, target.as_deref(), radius)?
            }
            "contested" => {
                let scope_id = http_single_scope(engine, singleton, plural.as_deref())?;
                engine.graph_contested(&scope_id)?
            }
            "audit" => {
                let scope_id = http_single_scope(engine, singleton, plural.as_deref())?;
                engine.graph_audit(&scope_id, limit)?
            }
            other => {
                return Err(CortexError::reason(
                    ReasonCode::UnsupportedAction,
                    format!("graph mode '{other}' is not supported"),
                ))
            }
        };
        Ok(ok(response))
    })
}

fn scopes_list(state: &HttpState) -> Result<(u16, Value)> {
    state.with_engine(|engine| {
        let scopes = engine.gateway().list_scopes()?;
        let principal = engine.gateway().first_principal()?;
        Ok(ok(json!({
            "scopes": scopes,
            "principal": principal.map(|principal| json!({
                "principalId": principal.principal_id,
                "kind": principal.kind,
                "keyId": principal.key_id,
                "ownerPrincipalId": principal.owner_principal_id,
            })),
        })))
    })
}

fn scopes_create(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    let name = required(body, "name", "name")?;
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("team");
    let id = body
        .get("id")
        .or_else(|| body.get("scopeId"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "sc_{}",
                &crate::crypto::sha256_hex_str(&format!("{name}:{kind}"))[..24]
            )
        });
    state.with_engine(|engine| {
        let signer = engine.first_principal()?;
        let scope = engine.create_scope(&id, &name, kind, &signer)?;
        Ok(ok(
            json!({"scopeId": scope.id, "id": scope.id, "name": scope.name, "kind": scope.kind}),
        ))
    })
}

fn verify(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    let _ = body;
    state.with_engine(|engine| {
        let report = engine.verify_audit_chain()?;
        Ok(ok(json!({
            "ok": report.ok,
            "auditEntries": report.audit_entries,
            "failures": report.failures,
            "tombstoneChecked": report.tombstone_checked,
            "evidenceChecked": report.evidence_checked,
        })))
    })
}

fn sync_export(state: &HttpState, query: &HashMap<String, String>) -> Result<(u16, Value)> {
    let scope_id = scope_arg(query)
        .ok_or_else(|| CortexError::reason(ReasonCode::InvalidArgument, "scope is required"))?;
    let since = query
        .get("sinceSeq")
        .or_else(|| query.get("since_seq"))
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    state.with_engine(|engine| {
        let signer = engine.first_principal()?;
        Ok(ok(engine.export_sync_bundle(&scope_id, since, &signer)?))
    })
}

fn sync_import(state: &HttpState, body: &Value) -> Result<(u16, Value)> {
    let bundle = body.get("bundle").cloned().unwrap_or_else(|| body.clone());
    state.with_engine(|engine| {
        let signer = engine.first_principal()?;
        let result = engine.import_sync_bundle(&bundle, &signer)?;
        Ok(ok(result))
    })
}

fn optional_scope(body: &Value, keys: &[&str]) -> Result<Option<String>> {
    for key in keys {
        match body.get(*key) {
            None | Some(Value::Null) => continue,
            Some(Value::String(value)) => return Ok(Some(value.clone())),
            Some(_) => {
                return Err(CortexError::reason(
                    ReasonCode::InvalidArgument,
                    format!("{key} must be a string"),
                ))
            }
        }
    }
    Ok(None)
}

fn required_scope(body: &Value) -> Result<String> {
    optional_scope(body, &["scopeId", "scope_id", "scope"])?.ok_or_else(|| {
        CortexError::reason(ReasonCode::InvalidArgument, "scope is required")
    })
}

fn required(body: &Value, camel: &str, snake: &str) -> Result<String> {
    body.get(camel)
        .or_else(|| body.get(snake))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| {
            CortexError::reason(ReasonCode::InvalidArgument, format!("{camel} is required"))
        })
}

fn read_scope_list(body: &Value) -> Result<Option<Vec<String>>> {
    for key in ["scopes", "scopeIds", "scope_ids"] {
        match body.get(key) {
            None | Some(Value::Null) => continue,
            Some(Value::String(text)) => {
                if text == "*" {
                    return Ok(Some(vec!["*".to_string()]));
                }
                let values: Vec<String> = text
                    .split(',')
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
                    .collect();
                if values.is_empty() {
                    return Err(CortexError::reason(
                        ReasonCode::InvalidArgument,
                        format!("{key} must not be empty"),
                    ));
                }
                return Ok(Some(values));
            }
            Some(Value::Array(values)) => {
                if values.is_empty() {
                    return Err(CortexError::reason(
                        ReasonCode::InvalidArgument,
                        format!("{key} must not be empty"),
                    ));
                }
                let mut scopes = Vec::with_capacity(values.len());
                for value in values {
                    let scope = value.as_str().ok_or_else(|| {
                        CortexError::reason(
                            ReasonCode::InvalidArgument,
                            format!("{key} entries must be strings"),
                        )
                    })?;
                    scopes.push(scope.to_string());
                }
                return Ok(Some(scopes));
            }
            Some(_) => {
                return Err(CortexError::reason(
                    ReasonCode::InvalidArgument,
                    format!("{key} must be a string array or \"*\""),
                ))
            }
        }
    }
    Ok(None)
}

fn ensure_write_scope(body: &Value, scope_id: &str) -> Result<()> {
    if scope_id == "*" || read_scope_list(body)?.is_some() {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "writes accept one concrete scope, not a wildcard or scope list",
        ));
    }
    Ok(())
}

fn http_single_scope(
    engine: &Engine,
    singular: Option<&str>,
    plural: Option<&[String]>,
) -> Result<String> {
    if plural
        .map(|values| values.iter().any(|value| value == "*"))
        .unwrap_or(false)
        || singular == Some("*")
    {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "this graph mode requires one concrete scope",
        ));
    }
    let scopes = engine.resolve_scopes(singular, plural)?;
    if scopes.len() != 1 {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "this graph mode requires exactly one concrete scope",
        ));
    }
    Ok(scopes[0].clone())
}

fn string_array(body: &Value, key: &str) -> Option<Vec<String>> {
    body.get(key).and_then(Value::as_array).map(|values| {
        values
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}

// ---------------------------------------------------------------------------
// axum wiring
// ---------------------------------------------------------------------------

async fn health_handler(State(state): State<HttpState>) -> impl IntoResponse {
    respond(dispatch(&state, "GET", "/health", &HashMap::new(), None))
}

async fn record_handler(
    State(state): State<HttpState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/record",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn recall_handler(
    State(state): State<HttpState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/recall",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn assert_handler(
    State(state): State<HttpState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/assert",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn forget_handler(
    State(state): State<HttpState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/forget",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn approve_handler(
    State(state): State<HttpState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/approve",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn graph_get(
    State(state): State<HttpState>,
    Query(query): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let body = json_from_query(&query);
    respond(dispatch(&state, "GET", "/v1/graph", &query, Some(&body)))
}

async fn graph_post(State(state): State<HttpState>, Json(body): Json<Value>) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/graph",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn scopes_get(State(state): State<HttpState>) -> impl IntoResponse {
    respond(dispatch(&state, "GET", "/v1/scopes", &HashMap::new(), None))
}

async fn scopes_post(State(state): State<HttpState>, Json(body): Json<Value>) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/scopes",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn verify_handler(
    State(state): State<HttpState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/verify",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn sync_export_handler(
    State(state): State<HttpState>,
    Query(query): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    respond(dispatch(&state, "GET", "/v1/sync/export", &query, None))
}

async fn sync_import_handler(
    State(state): State<HttpState>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    respond(dispatch(
        &state,
        "POST",
        "/v1/sync/import",
        &HashMap::new(),
        Some(&body),
    ))
}

async fn mcp_post(
    State(state): State<HttpState>,
    headers: axum::http::HeaderMap,
    body: String,
) -> impl IntoResponse {
    let header_method = headers
        .get("mcp-method")
        .and_then(|value| value.to_str().ok());
    match state.mcp.handle_message(&body, header_method) {
        Some(response) => (StatusCode::OK, Json(response)).into_response(),
        None => (StatusCode::ACCEPTED, Json(json!(null))).into_response(),
    }
}

async fn index(State(state): State<HttpState>) -> impl IntoResponse {
    respond(dispatch(&state, "GET", "/", &HashMap::new(), None))
}

fn respond((status, body): (u16, Value)) -> axum::response::Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(body)).into_response()
}

async fn method_not_allowed() -> impl IntoResponse {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        Json(json!({
            "success": false,
            "code": "invalid_request",
            "error": "only POST /mcp is supported"
        })),
    )
}

/// Build the full HTTP router: `/health`, `/v1/*` and `/mcp`.
pub fn router(engine: Arc<Mutex<Engine>>) -> Router {
    let state = HttpState::new(engine);
    Router::new()
        .route("/", get(index))
        .route("/health", get(health_handler))
        .route(
            "/mcp",
            post(mcp_post)
                .get(method_not_allowed)
                .delete(method_not_allowed),
        )
        .route("/v1/record", post(record_handler))
        .route("/v1/recall", post(recall_handler))
        .route("/v1/assert", post(assert_handler))
        .route("/v1/forget", post(forget_handler))
        .route("/v1/approve", post(approve_handler))
        .route("/v1/graph", get(graph_get).post(graph_post))
        .route("/v1/scopes", get(scopes_get).post(scopes_post))
        .route("/v1/verify", post(verify_handler))
        .route("/v1/sync/export", get(sync_export_handler))
        .route("/v1/sync/import", post(sync_import_handler))
        .with_state(state)
}

/// Bind and serve the full HTTP surface until the process is stopped.
pub async fn serve(engine: Arc<Mutex<Engine>>, addr: SocketAddr) -> Result<()> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "cortexd HTTP listening on /health, /v1/* and /mcp");
    axum::serve(listener, router(engine)).await?;
    Ok(())
}
