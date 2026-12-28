//! Stateless MCP `2026-07-28` handler over stdio and Streamable HTTP.
//!
//! Exactly three core methods carry all traffic — `server/discover`,
//! `tools/list`, `tools/call` — with no session, no `initialize` requirement
//! and no server-side state a database row does not have
//! (docs/v2/04 §3). The eight verbs are the frozen list from doc 04 §1:
//! `cortex_recall`, `cortex_record`, `cortex_assert`, `cortex_forget`,
//! `cortex_graph`, `cortex_work`, `cortex_watch`, `cortex_scopes`.
//!
//! Every `tools/call` routes through the [`WriteGateway`]; this module holds no
//! state of its own.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::crypto::sha256_hex_str;
use crate::engine::{BeliefInput, Engine, EvidenceInput, RecallOptions};
use crate::error::{CortexError, ReasonCode, Result};
use crate::model::{ScopeRecord, Standing};
use crate::recall_compat::RecallCompatibility;

/// The one advertised protocol revision.
pub const PROTOCOL_VERSION: &str = "2026-07-28";

/// Fallbacks we answer in their own shape (doc 04 §2).
pub const SUPPORTED_VERSIONS: [&str; 3] = ["2026-07-28", "2025-11-25", "2025-06-18"];

/// Server identity on every response.
pub const SERVER_NAME: &str = "cortex";

/// Build identity: semver from Cargo, commit injected by the release workflow.
pub fn server_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn build_commit() -> &'static str {
    option_env!("CORTEXD_BUILD_COMMIT").unwrap_or("dev")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDescriptor {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
}

/// The eight verbs, in deterministic order. A ninth tool is a design failure.
pub fn tool_catalog() -> Vec<ToolDescriptor> {
    vec![
        ToolDescriptor {
            name: "cortex_recall",
            description:
                "Evidence-first hybrid recall (FTS + claim-key + dense + PPR + recency, RRF-fused). Returns ranked hits with a fenced text rendering.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "scope_id": {"type": "string", "description": "Concrete scope id or \"*\" for all scopes"},
                    "scope_ids": {"type": ["array", "string"], "items": {"type": "string"}, "description": "Explicit scope list or \"*\""},
                    "query": {"type": "string"},
                    "k": {"type": "integer", "minimum": 1, "maximum": 50, "default": 8},
                    "as_of_valid": {"type": "integer", "description": "Validity clock (what was true)"},
                    "as_of_recorded": {"type": "integer", "description": "Knowledge clock (what had been recorded)"}
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "cortex_record",
            description: "Append immutable signed evidence to a scope.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "scope_id": {"type": "string"},
                    "content": {"type": "string"},
                    "source_class": {"type": "string", "default": "human_statement"},
                    "source_uri": {"type": "string"},
                    "valid_at": {"type": "integer"}
                },
                "required": ["scope_id", "content"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "cortex_assert",
            description: "Propose a belief, optionally derived from evidence in the same scope.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "scope_id": {"type": "string"},
                    "kind": {"type": "string", "default": "fact"},
                    "claim_key": {"type": "string"},
                    "content": {"type": "string"},
                    "standing": {"type": "string", "default": "proposed"}
                },
                "required": ["scope_id", "claim_key", "content"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "cortex_forget",
            description:
                "Retract a target, cascade the strict closure and insert a value-keyed tombstone.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "scope_id": {"type": "string"},
                    "target_id": {"type": "string"},
                    "value": {"type": "string"},
                    "reason": {"type": "string", "default": "user request"},
                    "crypto_shred": {"type": "boolean", "default": true}
                },
                "required": ["scope_id"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "cortex_graph",
            description:
                "Graph read: stats/entity (single or multi-scope), why lineage, neighborhood, contested groups, or audit-chain verification.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "scope_id": {"type": "string", "description": "Concrete scope id or \"*\" (stats/entity only)"},
                    "scope_ids": {"type": ["array", "string"], "items": {"type": "string"}, "description": "Explicit scope list or \"*\" (stats/entity only)"},
                    "mode": {"type": "string", "enum": ["stats", "entity", "why", "neighborhood", "contested", "audit"], "default": "stats"},
                    "belief_id": {"type": "string"},
                    "entity": {"type": "string"},
                    "name": {"type": "string"},
                    "radius": {"type": "integer", "minimum": 1, "maximum": 2, "default": 1},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 500, "default": 50}
                },
                "required": [],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "cortex_work",
            description: "Work orders: create, list, claim or submit.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "scope_id": {"type": "string"},
                    "action": {"type": "string", "enum": ["create", "list", "claim", "submit"], "default": "list"},
                    "work_order_id": {"type": "string"},
                    "kind": {"type": "string"},
                    "lease_owner": {"type": "string"},
                    "lease_ms": {"type": "integer"},
                    "result": {"type": "object"}
                },
                "required": ["scope_id"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "cortex_watch",
            description:
                "Create, list or cancel a change watch. Deltas are evaluated at call time.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "scope_id": {"type": "string"},
                    "action": {"type": "string", "enum": ["create", "list", "cancel"], "default": "list"},
                    "watch_id": {"type": "string"},
                    "query": {"type": "string"}
                },
                "required": ["scope_id"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: "cortex_scopes",
            description: "Scopes, policies, principals and whoami.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["list", "create", "whoami"], "default": "list"},
                    "name": {"type": "string"},
                    "kind": {"type": "string", "default": "team"},
                    "scope_id": {"type": "string"}
                },
                "additionalProperties": false
            }),
        },
    ]
}

fn server_info() -> Value {
    json!({
        "name": SERVER_NAME,
        "version": server_version(),
        "commit": build_commit(),
        "runtime": {"kind": "rust", "protocol": PROTOCOL_VERSION},
    })
}

fn cache_meta(ttl: u64, scope: &str) -> Value {
    json!({"ttlMs": ttl, "cacheScope": scope})
}

/// The MCP adapter. Cheap to clone across transports; one engine lock.
#[derive(Clone)]
pub struct McpServer {
    engine: Arc<Mutex<Engine>>,
}

impl McpServer {
    pub fn new(engine: Engine) -> Self {
        McpServer {
            engine: Arc::new(Mutex::new(engine)),
        }
    }

    pub fn from_shared_engine(engine: Arc<Mutex<Engine>>) -> Self {
        McpServer { engine }
    }

    pub fn engine(&self) -> Arc<Mutex<Engine>> {
        Arc::clone(&self.engine)
    }

    fn with_gateway<T>(&self, f: impl FnOnce(&mut Engine) -> Result<T>) -> Result<T> {
        let mut guard = self
            .engine
            .lock()
            .map_err(|_| CortexError::reason(ReasonCode::InternalError, "engine lock poisoned"))?;
        f(&mut guard)
    }

    /// Handle one JSON-RPC message. `None` means "notification, no response".
    ///
    /// `header_method` is the `Mcp-Method` HTTP header when present; on stdio
    /// it is `None` and the body is authoritative.
    pub fn handle_message(&self, body: &str, header_method: Option<&str>) -> Option<Value> {
        let request: Value = match serde_json::from_str(body) {
            Ok(value) => value,
            Err(err) => {
                return Some(rpc_error(
                    Value::Null,
                    -32700,
                    "parse_error",
                    json!({"code": "parse_error", "reason": err.to_string(), "retryable": false}),
                ))
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let method = request.get("method").and_then(Value::as_str).unwrap_or("");
        if method.is_empty() {
            return Some(rpc_error(
                id,
                -32600,
                "invalid_request",
                json!({"code": "invalid_request", "reason": "missing method", "retryable": false}),
            ));
        }
        if method.starts_with("notifications/") {
            return None;
        }
        if let Some(header) = header_method {
            if header != method {
                return Some(rpc_error(
                    id,
                    -32600,
                    "header_body_mismatch",
                    json!({
                        "code": "header_body_mismatch",
                        "reason": format!("Mcp-Method '{header}' does not match body method '{method}'"),
                        "retryable": false
                    }),
                ));
            }
        }

        let version = request
            .pointer("/params/_meta/io.modelcontextprotocol~1protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(PROTOCOL_VERSION);
        if method != "server/discover"
            && method != "initialize"
            && !SUPPORTED_VERSIONS.contains(&version)
        {
            return Some(rpc_error(
                id,
                -32020,
                "protocol_version_unsupported",
                json!({
                    "code": "protocol_version_unsupported",
                    "reason": format!("unsupported protocol version {version}"),
                    "supportedVersions": SUPPORTED_VERSIONS,
                    "discover": "call server/discover",
                    "retryable": true
                }),
            ));
        }

        match method {
            "server/discover" => Some(self.discover(id)),
            "tools/list" => Some(self.list_tools(id)),
            "tools/call" => Some(self.call_tool(id, &request)),
            "initialize" => Some(self.initialize(id)),
            "prompts/list" => Some(rpc_success(
                id,
                json!({"prompts": []}),
                cache_meta(300_000, "public"),
            )),
            "resources/list" => Some(rpc_success(
                id,
                json!({"resources": []}),
                cache_meta(300_000, "private"),
            )),
            other => Some(rpc_error(
                id,
                -32601,
                "method_not_found",
                json!({
                    "code": "method_not_found",
                    "reason": format!("unknown method {other}"),
                    "retryable": false
                }),
            )),
        }
    }

    fn discover(&self, id: Value) -> Value {
        // `server/discover` is a registry result, not a tool result: its fields
        // live at the top level of `result` (doc 04 §3.3), with the same data
        // mirrored into `structuredContent` for uniform clients.
        let structured = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "supportedVersions": SUPPORTED_VERSIONS,
            "serverInfo": server_info(),
            "capabilities": {
                "tools": {"listChanged": true},
                "prompts": {},
                "resources": {},
                "completions": {},
            },
            "transports": ["stdio", "http"],
        });
        let text = render(&structured);
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "resultType": "complete",
                "protocolVersion": PROTOCOL_VERSION,
                "supportedVersions": SUPPORTED_VERSIONS,
                "serverInfo": server_info(),
                "capabilities": {
                    "tools": {"listChanged": true},
                    "prompts": {},
                    "resources": {},
                    "completions": {},
                },
                "transports": ["stdio", "http"],
                "structuredContent": structured,
                "content": [{"type": "text", "text": text}],
                "_meta": cache_meta(0, "public"),
            }
        })
    }

    fn list_tools(&self, id: Value) -> Value {
        let tools: Vec<Value> = tool_catalog()
            .into_iter()
            .map(|tool| {
                json!({
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                })
            })
            .collect();
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "resultType": "complete",
                "tools": tools,
                "_meta": cache_meta(300_000, "public"),
            }
        })
    }

    fn initialize(&self, id: Value) -> Value {
        // Legacy 2025-11-25/2025-06-18 shape, answered from the same registry.
        let mut result = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "serverInfo": server_info(),
            "capabilities": {"tools": {"listChanged": true}},
        });
        result["resultType"] = json!("complete");
        rpc_success(id, result, cache_meta(0, "public"))
    }

    fn call_tool(&self, id: Value, request: &Value) -> Value {
        let Some(name) = request.pointer("/params/name").and_then(Value::as_str) else {
            return rpc_error(
                id,
                -32602,
                "invalid_argument",
                json!({"code": "invalid_argument", "reason": "params.name is required", "retryable": false}),
            );
        };
        let arguments = request
            .pointer("/params/arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        match self.dispatch(name, &arguments) {
            Ok(structured) => tool_success(id, structured),
            Err(err) => tool_failure(id, err),
        }
    }

    fn dispatch(&self, name: &str, args: &Value) -> Result<Value> {
        match name {
            "cortex_recall" => self.recall(args),
            "cortex_record" => self.record(args),
            "cortex_assert" => self.assert_belief(args),
            "cortex_forget" => self.forget(args),
            "cortex_graph" => self.graph(args),
            "cortex_work" => self.work(args),
            "cortex_watch" => self.watch(args),
            "cortex_scopes" => self.scopes(args),
            other => Err(CortexError::reason(
                ReasonCode::UnsupportedAction,
                format!("tool_not_found: {other}"),
            )),
        }
    }

    // ---- the eight verbs -------------------------------------------------

    fn recall(&self, args: &Value) -> Result<Value> {
        // Refuse unsupported restriction extensions and malformed clocks before
        // query/scope resolution, so none of them can become plain recall.
        let compatibility = RecallCompatibility::parse(args)?;
        let query = required_str(args, "query")?.to_string();
        let k = args
            .get("k")
            .and_then(Value::as_u64)
            .unwrap_or(8)
            .clamp(1, 50) as usize;
        let singular = scope_singular(args)?;
        let plural = scope_plural(args)?;
        self.with_gateway(|engine| {
            let scopes = engine.resolve_scopes(singular.as_deref(), plural.as_deref())?;
            let options = RecallOptions::new(k).with_as_of(
                compatibility.as_of_valid,
                compatibility.as_of_recorded,
            );
            let response = engine.recall_scopes(&scopes, &query, &options)?;
            let hits: Vec<Value> = response
                .items
                .iter()
                .map(|item| {
                    json!({
                        "itemType": item["type"],
                        "itemId": item["id"],
                        "scopeId": item["scopeId"],
                        "score": item["score"],
                        "content": item["content"],
                        "standing": item["standing"],
                        "integrity": item["integrity"],
                        "historical": item["historical"],
                        "instruction": false,
                    })
                })
                .collect();
            let facets: Vec<Value> = response
                .scope_facets
                .iter()
                .map(|facet| facet.to_value())
                .collect();
            let mut structured = json!({
                "hits": hits,
                "items": response.items,
                "fencedContext": response.fenced_context,
                "fenced_context": response.fenced_context,
                "status": response.status,
                "instruction": false,
                "abstentionReason": response.abstention_reason,
                "abstention_reason": response.abstention_reason,
                "scopesQueried": response.scopes_queried,
                "scopes_queried": response.scopes_queried,
                "scopeFacets": facets,
                "scope_facets": facets,
                "stats": response.stats,
            });
            compatibility.attach_restriction_receipt(&mut structured);
            Ok(structured)
        })
    }

    fn record(&self, args: &Value) -> Result<Value> {
        let scope_id = write_scope(args)?;
        let content = required_str(args, "content")?.to_string();
        let source_class = args
            .get("source_class")
            .and_then(Value::as_str)
            .unwrap_or("human_statement")
            .to_string();
        let source_uri = args
            .get("source_uri")
            .and_then(Value::as_str)
            .map(str::to_string);
        let valid_at = args.get("valid_at").and_then(Value::as_i64);
        self.with_gateway(|engine| {
            let signer = engine.first_principal()?;
            let mut input = EvidenceInput::new(scope_id, content);
            input.source_class = source_class;
            input.source_uri = source_uri;
            input.valid_at = valid_at;
            let record = engine.record_evidence(input, &signer)?;
            Ok(json!({
                "evidenceId": record.id,
                "seq": record.seq,
                "contentHash": record.content_hash,
            }))
        })
    }

    fn assert_belief(&self, args: &Value) -> Result<Value> {
        let scope_id = write_scope(args)?;
        let claim_key = required_str(args, "claim_key")?.to_string();
        let content = required_str(args, "content")?.to_string();
        let kind = args
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("fact")
            .to_string();
        let standing = args
            .get("standing")
            .and_then(Value::as_str)
            .filter(|value| Standing::parse(value).is_some())
            .unwrap_or(Standing::Proposed.as_str())
            .to_string();
        let derived_from: Vec<String> = args
            .get("derived_from")
            .or_else(|| args.get("derivedFrom"))
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        self.with_gateway(|engine| {
            let signer = engine.first_principal()?;
            if derived_from.is_empty() {
                return Err(CortexError::reason(
                    ReasonCode::InvalidArgument,
                    "cortex_assert requires derived_from evidence ids",
                ));
            }
            let mut input = BeliefInput::new(scope_id, claim_key, content);
            input.kind = kind;
            input.standing = Some(standing.clone());
            input.derived_from = derived_from;
            let record = engine.assert_belief(input, &signer)?;
            Ok(json!({
                "beliefId": record.id,
                "seq": record.seq,
                "standing": record.standing,
                "payloadHash": record.payload_hash,
            }))
        })
    }

    fn forget(&self, args: &Value) -> Result<Value> {
        let scope_id = write_scope(args)?;
        let target_id = args
            .get("target_id")
            .and_then(Value::as_str)
            .map(str::to_string);
        let value = args
            .get("value")
            .and_then(Value::as_str)
            .map(str::to_string);
        if target_id.is_none() && value.is_none() {
            return Err(CortexError::reason(
                ReasonCode::InvalidArgument,
                "cortex_forget requires target_id or value",
            ));
        }
        let reason = args
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("user request")
            .to_string();
        let crypto_shred = args
            .get("crypto_shred")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        self.with_gateway(|engine| {
            let signer = engine.first_principal()?;
            let report = engine.forget_target(
                &scope_id,
                target_id.as_deref(),
                value.as_deref(),
                &reason,
                crypto_shred,
                &signer,
            )?;
            let value_hash = value
                .as_deref()
                .map(crate::crypto::normalize_value_key)
                .unwrap_or_default();
            Ok(json!({
                "scopeId": report.scope_id,
                "valueHash": value_hash,
                "tombstoneIds": report.tombstone_ids,
                "withdrawn": report.withdrawn,
                "republished": report.republished,
                "survivingEvidence": report.surviving_evidence,
                "cryptoShredded": report.crypto_shredded,
                "auditHash": report.audit_hash,
            }))
        })
    }

    fn graph(&self, args: &Value) -> Result<Value> {
        let mode = args
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("stats")
            .to_string();
        let singular = scope_singular(args)?;
        let plural = scope_plural(args)?;
        let belief_id = args
            .get("belief_id")
            .or_else(|| args.get("beliefId"))
            .or_else(|| args.get("why"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let entity = args
            .get("entity")
            .or_else(|| args.get("entity_id"))
            .or_else(|| args.get("entityId"))
            .or_else(|| args.get("entity_name"))
            .or_else(|| args.get("name"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let radius = args.get("radius").and_then(Value::as_u64).unwrap_or(1) as usize;
        let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
        self.with_gateway(|engine| match mode.as_str() {
            "stats" => {
                let scopes = engine.resolve_scopes(singular.as_deref(), plural.as_deref())?;
                engine.graph_stats_multi(&scopes)
            }
            "entity" => {
                let scopes = engine.resolve_scopes(singular.as_deref(), plural.as_deref())?;
                let query = entity
                    .or_else(|| {
                        args.get("query")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .unwrap_or_default();
                engine.graph_entity_multi(&scopes, &query, limit)
            }
            "why" => {
                let scope_id = strict_single_scope(engine, singular.as_deref(), plural.as_deref())?;
                let belief_id = belief_id.ok_or_else(|| {
                    CortexError::reason(
                        ReasonCode::InvalidArgument,
                        "cortex_graph mode 'why' requires belief_id",
                    )
                })?;
                engine.graph_why(&scope_id, &belief_id)
            }
            "neighborhood" => {
                let scope_id = strict_single_scope(engine, singular.as_deref(), plural.as_deref())?;
                let target = belief_id
                    .as_deref()
                    .or(entity.as_deref())
                    .or_else(|| args.get("target").and_then(Value::as_str));
                engine.graph_neighborhood(&scope_id, target, radius)
            }
            "contested" => {
                let scope_id = strict_single_scope(engine, singular.as_deref(), plural.as_deref())?;
                engine.graph_contested(&scope_id)
            }
            "audit" => {
                let scope_id = strict_single_scope(engine, singular.as_deref(), plural.as_deref())?;
                engine.graph_audit(&scope_id, limit)
            }
            other => Err(CortexError::reason(
                ReasonCode::UnsupportedAction,
                format!("cortex_graph mode '{other}' is not supported"),
            )),
        })
    }

    fn work(&self, args: &Value) -> Result<Value> {
        let scope_id = write_scope(args)?;
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("list")
            .to_string();
        self.with_gateway(|engine| match action.as_str() {
            "list" => Ok(json!({"scopeId": scope_id, "workOrders": engine.gateway().list_work_orders(&scope_id)?})),
            "create" => {
                let signer = engine.first_principal()?;
                let kind = args
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("custom")
                    .to_string();
                let operation = args.get("result").cloned().unwrap_or_else(|| json!({}));
                let work_order_id = engine.gateway_mut().insert_work_order(
                    &scope_id,
                    &kind,
                    operation,
                    &signer.principal_id,
                )?;
                Ok(json!({"scopeId": scope_id, "workOrderId": work_order_id, "kind": kind, "status": "open"}))
            }
            "claim" => {
                let work_order_id = required_str(args, "work_order_id")?.to_string();
                let lease_owner = args
                    .get("lease_owner")
                    .and_then(Value::as_str)
                    .unwrap_or("cortexd")
                    .to_string();
                let lease_ms = args.get("lease_ms").and_then(Value::as_i64).unwrap_or(30_000);
                let now = engine.now();
                let claimed = engine.gateway_mut().try_claim_work_order(
                    &work_order_id,
                    &scope_id,
                    &lease_owner,
                    now + lease_ms,
                )?;
                Ok(json!({"scopeId": scope_id, "workOrderId": work_order_id, "claimed": claimed}))
            }
            "submit" => {
                let work_order_id = required_str(args, "work_order_id")?.to_string();
                let result = args.get("result").cloned();
                engine.gateway_mut().update_work_order_status(
                    &work_order_id,
                    &scope_id,
                    "done",
                    result,
                )?;
                Ok(json!({"scopeId": scope_id, "workOrderId": work_order_id, "status": "done"}))
            }
            other => Err(CortexError::reason(
                ReasonCode::UnsupportedAction,
                format!("cortex_work action '{other}' is not supported"),
            )),
        })
    }

    fn watch(&self, args: &Value) -> Result<Value> {
        let scope_id = write_scope(args)?;
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("list")
            .to_string();
        self.with_gateway(|engine| match action.as_str() {
            "list" => Ok(json!({"scopeId": scope_id, "watches": engine.gateway().list_watches(&scope_id)?})),
            "create" => {
                let signer = engine.first_principal()?;
                let query = required_str(args, "query")?.to_string();
                let watch_id = format!("w_{}", &sha256_hex_str(&format!("{}:{}", scope_id, query))[..24]);
                engine
                    .gateway_mut()
                    .insert_watch(&watch_id, &scope_id, &query, &signer.principal_id)?;
                Ok(json!({"scopeId": scope_id, "watchId": watch_id, "query": query, "active": true}))
            }
            "cancel" => {
                let watch_id = required_str(args, "watch_id")?.to_string();
                engine.gateway().conn().execute(
                    "UPDATE watches SET active = 0 WHERE id = ?1 AND scope_id = ?2",
                    rusqlite::params![watch_id, scope_id],
                )?;
                Ok(json!({"scopeId": scope_id, "watchId": watch_id, "active": false}))
            }
            other => Err(CortexError::reason(
                ReasonCode::UnsupportedAction,
                format!("cortex_watch action '{other}' is not supported"),
            )),
        })
    }

    fn scopes(&self, args: &Value) -> Result<Value> {
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("list")
            .to_string();
        self.with_gateway(|engine| match action.as_str() {
            "list" => Ok(json!({"scopes": engine.gateway().list_scopes()?})),
            "whoami" => {
                let principal = engine.gateway().first_principal()?;
                Ok(json!({
                    "principal": principal.map(|principal| json!({
                        "principalId": principal.principal_id,
                        "kind": principal.kind,
                        "keyId": principal.key_id,
                        "ownerPrincipalId": principal.owner_principal_id,
                    })),
                    "serverInfo": server_info(),
                }))
            }
            "create" => {
                let name = required_str(args, "name")?.to_string();
                let kind = args
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("team")
                    .to_string();
                let signer = engine.gateway().first_principal()?;
                let created_by = signer
                    .as_ref()
                    .map(|principal| principal.principal_id.clone())
                    .unwrap_or_else(|| "pr_local".to_string());
                let now = engine.now();
                let scope_id = format!(
                    "sc_{}",
                    &sha256_hex_str(&format!("{}:{}:{}", name, kind, now))[..24]
                );
                engine.gateway_mut().insert_scope(&ScopeRecord {
                    id: scope_id.clone(),
                    name: name.clone(),
                    kind: kind.clone(),
                    policy: json!({"compliance": false, "residency": "any"}),
                    created_at: now,
                    created_by,
                })?;
                Ok(json!({"scopeId": scope_id, "name": name, "kind": kind}))
            }
            other => Err(CortexError::reason(
                ReasonCode::UnsupportedAction,
                format!("cortex_scopes action '{other}' is not supported"),
            )),
        })
    }
}

fn required_str<'a>(args: &'a Value, name: &str) -> Result<&'a str> {
    args.get(name).and_then(Value::as_str).ok_or_else(|| {
        CortexError::reason(ReasonCode::InvalidArgument, format!("{name} is required"))
    })
}

fn scope_singular(args: &Value) -> Result<Option<String>> {
    for key in ["scope_id", "scopeId", "scope"] {
        match args.get(key) {
            None | Some(Value::Null) => continue,
            Some(value) => {
                let scope = value.as_str().ok_or_else(|| {
                    CortexError::reason(
                        ReasonCode::InvalidArgument,
                        format!("{key} must be a string"),
                    )
                })?;
                return Ok(Some(scope.to_string()));
            }
        }
    }
    Ok(None)
}

fn scope_plural(args: &Value) -> Result<Option<Vec<String>>> {
    for key in ["scope_ids", "scopeIds", "scopes"] {
        match args.get(key) {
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

/// Mutations accept exactly one concrete scope (doc 20 R5).
fn write_scope(args: &Value) -> Result<String> {
    if scope_plural(args)?.is_some() {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "writes accept one concrete scope, not a scope list",
        ));
    }
    let scope = scope_singular(args)?
        .ok_or_else(|| CortexError::reason(ReasonCode::InvalidArgument, "scope_id is required"))?;
    if scope == "*" {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "wildcard scope is read-only",
        ));
    }
    Ok(scope)
}

fn strict_single_scope(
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
            "this cortex_graph mode requires one concrete scope",
        ));
    }
    let scopes = engine.resolve_scopes(singular, plural)?;
    if scopes.len() != 1 {
        return Err(CortexError::reason(
            ReasonCode::InvalidArgument,
            "this cortex_graph mode requires exactly one concrete scope",
        ));
    }
    Ok(scopes[0].clone())
}

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

fn rpc_success(id: Value, structured: Value, meta: Value) -> Value {
    let text = render(&structured);
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "resultType": "complete",
            "structuredContent": structured,
            "content": [{"type": "text", "text": text}],
            "serverInfo": server_info(),
            "_meta": meta,
        }
    })
}

fn rpc_error(id: Value, code: i64, message: &str, data: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {"code": code, "message": message, "data": data}
    })
}

fn tool_success(id: Value, structured: Value) -> Value {
    let text = render(&structured);
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "resultType": "complete",
            "structuredContent": structured,
            "content": [{"type": "text", "text": text}],
            "serverInfo": server_info(),
            "_meta": cache_meta(0, "private"),
        }
    })
}

fn tool_failure(id: Value, err: CortexError) -> Value {
    let body = json!({
        "code": err.code(),
        "reason": err.to_string(),
        "retryable": err.is_retryable(),
        "details": {},
    });
    let text = render(&body);
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "resultType": "complete",
            "isError": true,
            "structuredContent": body,
            "content": [{"type": "text", "text": text}],
            "serverInfo": server_info(),
            "_meta": cache_meta(0, "private"),
        }
    })
}

/// Render the structured body as a fenced text block. Deterministic, so two
/// transports produce byte-identical `content[0].text`.
fn render(structured: &Value) -> String {
    let body = serde_json::to_string_pretty(structured).unwrap_or_else(|_| "{}".to_string());
    format!("```json\n{body}\n```")
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

/// Serve newline-delimited JSON-RPC on stdin/stdout. One message in, at most
/// one message out, no session state.
pub async fn serve_stdio(server: McpServer) -> Result<()> {
    let stdin = tokio::io::stdin();
    let mut reader = BufReader::new(stdin);
    let mut line = String::new();
    let mut stdout = tokio::io::stdout();
    loop {
        line.clear();
        let read = reader.read_line(&mut line).await?;
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(response) = server.handle_message(trimmed, None) {
            let payload = serde_json::to_string(&response)?;
            stdout.write_all(payload.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

/// `POST /mcp` only. `GET`/`DELETE` are `405 Allow: POST` (no server stream,
/// no sessions).
pub fn router(server: McpServer) -> Router {
    Router::new()
        .route(
            "/mcp",
            post(http_mcp)
                .get(method_not_allowed)
                .delete(method_not_allowed),
        )
        .with_state(Arc::new(server))
}

async fn http_mcp(
    State(server): State<Arc<McpServer>>,
    headers: HeaderMap,
    body: String,
) -> impl IntoResponse {
    let header_method = headers
        .get("mcp-method")
        .and_then(|value| value.to_str().ok());
    match server.handle_message(&body, header_method) {
        Some(response) => (StatusCode::OK, Json(response)),
        None => (StatusCode::ACCEPTED, Json(json!(null))),
    }
}

async fn method_not_allowed() -> impl IntoResponse {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        Json(json!({
            "code": "invalid_request",
            "reason": "only POST /mcp is supported",
            "retryable": false
        })),
    )
}

/// Bind and serve the HTTP MCP endpoint until the process is stopped.
pub async fn serve_http(server: McpServer, addr: SocketAddr) -> Result<()> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "cortexd MCP HTTP listening on /mcp");
    axum::serve(listener, router(server)).await?;
    Ok(())
}

/// Doc 04 §3.1 default: localhost only, explicitly overridable.
pub fn default_http_addr() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], 8787))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{generate_keypair, normalize_value_key};
    use crate::gateway::{TombstoneInput, WriteGateway, ZERO_HASH};
    use crate::model::{OwnerType, PrincipalKind};

    fn server() -> McpServer {
        let mut gateway = WriteGateway::in_memory()
            .expect("gateway")
            .with_now(|| 1_700_000_000_000);
        let signer =
            generate_keypair("pr_test", PrincipalKind::Human, None, None).expect("keypair");
        gateway
            .insert_principal(&signer.to_record(1))
            .expect("principal");
        gateway
            .insert_scope(&ScopeRecord {
                id: "sc_team".to_string(),
                name: "team".to_string(),
                kind: "team".to_string(),
                policy: json!({"compliance": false}),
                created_at: 1,
                created_by: signer.principal_id.clone(),
            })
            .expect("scope");
        McpServer::new(crate::engine::Engine::from_gateway(gateway))
    }

    fn call(server: &McpServer, body: Value) -> Value {
        let text = serde_json::to_string(&body).expect("json");
        server.handle_message(&text, None).expect("response")
    }

    #[test]
    fn discover_is_mandatory_and_public() {
        let response = call(
            &server(),
            json!({"jsonrpc": "2.0", "id": "1", "method": "server/discover"}),
        );
        assert_eq!(response["result"]["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(response["result"]["_meta"]["cacheScope"], "public");
        assert_eq!(response["result"]["serverInfo"]["name"], "cortex");
        assert_eq!(response["result"]["supportedVersions"][0], PROTOCOL_VERSION);
    }

    #[test]
    fn tools_list_has_exactly_the_eight_verbs_in_order() {
        let response = call(
            &server(),
            json!({"jsonrpc": "2.0", "id": "2", "method": "tools/list"}),
        );
        let tools = response["result"]["tools"].as_array().expect("tools");
        let names: Vec<&str> = tools
            .iter()
            .map(|tool| tool["name"].as_str().expect("name"))
            .collect();
        assert_eq!(
            names,
            vec![
                "cortex_recall",
                "cortex_record",
                "cortex_assert",
                "cortex_forget",
                "cortex_graph",
                "cortex_work",
                "cortex_watch",
                "cortex_scopes",
            ]
        );
        assert_eq!(response["result"]["_meta"]["ttlMs"], json!(300_000));
    }

    #[test]
    fn record_then_recall_round_trip() {
        let server = server();
        let record = call(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": "3",
                "method": "tools/call",
                "params": {
                    "name": "cortex_record",
                    "arguments": {
                        "scope_id": "sc_team",
                        "content": "the quarterly pricing change was approved",
                        "source_class": "human_statement"
                    }
                }
            }),
        );
        let evidence_id = record["result"]["structuredContent"]["evidenceId"]
            .as_str()
            .expect("evidenceId")
            .to_string();
        assert!(!record["result"]["isError"].as_bool().unwrap_or(false));

        let recall = call(
            &server,
            json!({
                "jsonrpc": "2.0",
                "id": "4",
                "method": "tools/call",
                "params": {
                    "name": "cortex_recall",
                    "arguments": {"scope_id": "sc_team", "query": "pricing", "k": 5}
                }
            }),
        );
        let hits = recall["result"]["structuredContent"]["hits"]
            .as_array()
            .expect("hits");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["itemId"], evidence_id);
    }

    #[test]
    fn tombstone_blocks_recall_and_reassertion() {
        let server = server();
        let record = call(
            &server,
            json!({"jsonrpc": "2.0", "id": "5", "method": "tools/call",
                   "params": {"name": "cortex_record", "arguments": {
                       "scope_id": "sc_team", "content": "alpha secret"}}}),
        );
        let evidence_id = record["result"]["structuredContent"]["evidenceId"]
            .as_str()
            .expect("id")
            .to_string();
        let forget = call(
            &server,
            json!({"jsonrpc": "2.0", "id": "6", "method": "tools/call",
                   "params": {"name": "cortex_forget", "arguments": {
                       "scope_id": "sc_team", "target_id": evidence_id, "crypto_shred": true}}}),
        );
        assert_eq!(
            forget["result"]["structuredContent"]["withdrawn"][0],
            evidence_id
        );
        let recall = call(
            &server,
            json!({"jsonrpc": "2.0", "id": "7", "method": "tools/call",
                   "params": {"name": "cortex_recall", "arguments": {
                       "scope_id": "sc_team", "query": "secret"}}}),
        );
        assert!(recall["result"]["structuredContent"]["hits"]
            .as_array()
            .expect("hits")
            .is_empty());
    }

    #[test]
    fn unknown_tool_is_a_tool_error_not_a_protocol_error() {
        let response = call(
            &server(),
            json!({"jsonrpc": "2.0", "id": "8", "method": "tools/call",
                   "params": {"name": "cortex_ninth", "arguments": {}}}),
        );
        assert!(response["result"]["isError"].as_bool().unwrap_or(false));
        assert_eq!(
            response["result"]["structuredContent"]["code"],
            "unsupported_action"
        );
    }

    #[test]
    fn header_body_mismatch_is_invalid_request() {
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0", "id": "9", "method": "tools/list"
        }))
        .expect("json");
        let response = server()
            .handle_message(&body, Some("tools/call"))
            .expect("response");
        assert_eq!(response["error"]["code"], json!(-32600));
        assert_eq!(response["error"]["data"]["code"], "header_body_mismatch");
    }

    #[test]
    fn unsupported_version_lists_supported_versions() {
        let body = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": "10",
            "method": "tools/list",
            "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "1999-01-01"}}
        }))
        .expect("json");
        let response = server().handle_message(&body, None).expect("response");
        assert_eq!(response["error"]["code"], json!(-32020));
        assert_eq!(
            response["error"]["data"]["code"],
            "protocol_version_unsupported"
        );
        assert_eq!(
            response["error"]["data"]["supportedVersions"][0],
            PROTOCOL_VERSION
        );
    }

    #[test]
    fn parse_error_is_minus_32700() {
        let response = server().handle_message("{", None).expect("response");
        assert_eq!(response["error"]["code"], json!(-32700));
        assert_eq!(response["id"], Value::Null);
    }

    #[test]
    fn notifications_get_no_response() {
        assert!(server()
            .handle_message(
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                None
            )
            .is_none());
    }

    #[test]
    fn forgetting_a_value_normalizes_the_key() {
        let server = server();
        call(
            &server,
            json!({"jsonrpc": "2.0", "id": "11", "method": "tools/call",
                   "params": {"name": "cortex_assert", "arguments": {
                       "scope_id": "sc_team", "claim_key": "price", "content": "Q3 = 42"}}}),
        );
        let forget = call(
            &server,
            json!({"jsonrpc": "2.0", "id": "12", "method": "tools/call",
                   "params": {"name": "cortex_forget", "arguments": {
                       "scope_id": "sc_team", "value": "price: q3 = 42", "crypto_shred": false}}}),
        );
        let value_hash = forget["result"]["structuredContent"]["valueHash"]
            .as_str()
            .expect("valueHash")
            .to_string();
        assert_eq!(value_hash, normalize_value_key("price: q3 = 42"));
        assert!(!crate::crypto::verify_signature(
            b"unused",
            "00",
            "-----BEGIN PUBLIC KEY-----\n-----END PUBLIC KEY-----"
        ));
    }

    #[test]
    fn scopes_list_and_whoami() {
        let server = server();
        let list = call(
            &server,
            json!({"jsonrpc": "2.0", "id": "13", "method": "tools/call",
                   "params": {"name": "cortex_scopes", "arguments": {"action": "list"}}}),
        );
        assert_eq!(
            list["result"]["structuredContent"]["scopes"][0]["id"],
            "sc_team"
        );
        let whoami = call(
            &server,
            json!({"jsonrpc": "2.0", "id": "14", "method": "tools/call",
                   "params": {"name": "cortex_scopes", "arguments": {"action": "whoami"}}}),
        );
        assert_eq!(
            whoami["result"]["structuredContent"]["principal"]["principalId"],
            "pr_test"
        );
    }

    #[test]
    fn graph_stats_reports_counts() {
        let response = call(
            &server(),
            json!({"jsonrpc": "2.0", "id": "15", "method": "tools/call",
                   "params": {"name": "cortex_graph", "arguments": {"scope_id": "sc_team"}}}),
        );
        assert_eq!(
            response["result"]["structuredContent"]["stats"]["evidence"],
            json!(0)
        );
    }

    #[test]
    fn build_identity_is_stable() {
        assert_eq!(server_version(), env!("CARGO_PKG_VERSION"));
        assert!(!build_commit().is_empty());
        assert_eq!(ZERO_HASH.len(), 64);
        assert_eq!(OwnerType::Belief.as_str(), "belief");
        assert_eq!(
            TombstoneInput {
                scope_id: "s".into(),
                value_text: None,
                value_hash: None,
                target_id: None,
                reason: "r".into(),
                created_at: None
            }
            .reason,
            "r"
        );
    }
}
