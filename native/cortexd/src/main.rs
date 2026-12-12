//! `cortexd` CLI: `init`, `serve`, `mcp`, `verify`, `version`.
//!
//! Same flags and output shapes as the Node CLI where a verb exists
//! (docs/v2/11 §6.5); `cortex` remains a compatibility alias for the binary
//! name, never a second implementation.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use tracing_subscriber::EnvFilter;

use cortexd::crypto::{generate_keypair, sha256_hex, sha256_hex_str};
use cortexd::engine::{BeliefInput, Engine, EvidenceInput, RecallOptions};
use cortexd::error::{CortexError, ReasonCode, Result};
use cortexd::gateway::WriteGateway;
use cortexd::http;
use cortexd::mcp::{self, McpServer, PROTOCOL_VERSION, SERVER_NAME};
use cortexd::model::{PrincipalKind, ScopeRecord};
use cortexd::ppr::{personalized_page_rank, PprEdge, PprNode, PprOptions};
use cortexd::schema::{self, Durability, SCHEMA_VERSION};
use cortexd::vector::{hamming_distance, quantize_binary};

const BUILD_ID: &str = match option_env!("CORTEXD_BUILD_ID") {
    Some(id) => id,
    None => "dev",
};

#[derive(Debug, Parser)]
#[command(
    name = "cortexd",
    version,
    about = "Cortex v2 native engine — same records, same SQLite file, same MCP contract",
    long_about = "One static binary with no Node or Bun at runtime. Files written here open in the Node engine and vice versa (schema_parity)."
)]
struct Cli {
    /// SQLite file to open (default: .cortex/scope.db).
    #[arg(
        long,
        global = true,
        env = "CORTEX_DB",
        default_value = ".cortex/scope.db"
    )]
    db: PathBuf,

    /// `PRAGMA synchronous = FULL` instead of NORMAL.
    #[arg(long, global = true)]
    full_durability: bool,

    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Create the SQLite file, schema and a first principal/scope.
    Init {
        /// Scope id to create (default sc_local).
        #[arg(long, default_value = "sc_local")]
        scope: String,
        /// Human-readable scope name.
        #[arg(long)]
        name: Option<String>,
        /// Scope kind (personal | team | org).
        #[arg(long, default_value = "personal")]
        kind: String,
        /// Principal id to mint (default: content-addressed from scope + clock).
        #[arg(long)]
        principal: Option<String>,
    },

    /// Serve the MCP contract. stdio by default; `--http` for Streamable HTTP.
    Serve {
        /// Bind the HTTP transport instead of stdio, e.g. 127.0.0.1:8787.
        #[arg(long, value_name = "ADDR")]
        http: Option<String>,
    },

    /// Serve MCP on stdio (alias for `serve` without `--http`).
    Mcp,

    /// Verify the database, audit chain, FTS tokenizer and PPR fixture.
    Verify {
        /// Run the full local self-check (13 deletion + 20 acceptance subset).
        #[arg(long)]
        self_check: bool,
        /// Optional public-key bundle to check for readability.
        #[arg(long, value_name = "PATH")]
        keys: Option<PathBuf>,
    },

    /// Print semver, commit and build id.
    Version,
}

fn main() -> ExitCode {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .try_init();

    let cli = Cli::parse();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    let runtime = match runtime {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("cortexd: cannot start runtime: {err}");
            return ExitCode::from(1);
        }
    };
    match runtime.block_on(run(cli)) {
        Ok(code) => code,
        Err(err) => {
            eprintln!("cortexd: {err}");
            ExitCode::from(1)
        }
    }
}

async fn run(cli: Cli) -> Result<ExitCode> {
    let durability = if cli.full_durability {
        Durability::Full
    } else {
        Durability::Normal
    };
    match cli.command {
        Command::Init {
            scope,
            name,
            kind,
            principal,
        } => init(&cli.db, durability, &scope, name, &kind, principal).map(|_| ExitCode::SUCCESS),
        Command::Serve { http: http_addr } => {
            let engine = open_engine(&cli.db, durability)?;
            match http_addr {
                Some(addr) => {
                    let addr: SocketAddr = addr.parse().map_err(|err| {
                        CortexError::reason(
                            ReasonCode::InvalidArgument,
                            format!("invalid --http address '{addr}': {err}"),
                        )
                    })?;
                    http::serve(std::sync::Arc::new(std::sync::Mutex::new(engine)), addr).await?;
                }
                None => {
                    tracing::info!(db = %cli.db.display(), "cortexd MCP stdio");
                    mcp::serve_stdio(McpServer::new(engine)).await?;
                }
            }
            Ok(ExitCode::SUCCESS)
        }
        Command::Mcp => {
            let engine = open_engine(&cli.db, durability)?;
            mcp::serve_stdio(McpServer::new(engine)).await?;
            Ok(ExitCode::SUCCESS)
        }
        Command::Verify { self_check, keys } => verify(&cli.db, durability, self_check, keys),
        Command::Version => {
            let payload = json!({
                "name": SERVER_NAME,
                "version": cortexd::VERSION,
                "commit": mcp::build_commit(),
                "buildId": BUILD_ID,
                "protocol": PROTOCOL_VERSION,
                "contracts": cortexd::CONTRACTS,
                "sqliteSchemaVersion": SCHEMA_VERSION,
            });
            println!("{}", serde_json::to_string_pretty(&payload)?);
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn open_gateway(db: &Path, durability: Durability) -> Result<WriteGateway> {
    if let Some(parent) = db.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    WriteGateway::open(db, durability)
}

fn open_engine(db: &Path, durability: Durability) -> Result<Engine> {
    if let Some(parent) = db.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    Engine::open(db, durability)
}

fn init(
    db: &Path,
    durability: Durability,
    scope_id: &str,
    name: Option<String>,
    kind: &str,
    principal_id: Option<String>,
) -> Result<Value> {
    let mut gateway = open_gateway(db, durability)?;
    let now = gateway.now();
    let scope_id = if scope_id.starts_with("sc_") {
        scope_id.to_string()
    } else {
        format!("sc_{scope_id}")
    };
    if let Some(existing) = gateway.get_scope(&scope_id)? {
        let payload = json!({
            "ok": true,
            "idempotent": true,
            "db": db.display().to_string(),
            "scope": existing,
            "sqliteSchemaVersion": SCHEMA_VERSION,
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(payload);
    }

    let principal_id = principal_id.unwrap_or_else(|| {
        format!(
            "pr_{}",
            &sha256_hex_str(&format!("{scope_id}:{kind}:{now}"))[..16]
        )
    });
    let keypair = generate_keypair(&principal_id, PrincipalKind::Human, None, None)?;
    gateway.insert_principal(&keypair.to_record(now))?;

    let scope = ScopeRecord {
        id: scope_id.clone(),
        name: name.unwrap_or_else(|| {
            if kind == "personal" {
                "Personal".to_string()
            } else {
                "Team".to_string()
            }
        }),
        kind: kind.to_string(),
        policy: json!({
            "compliance": kind == "org",
            "residency": "any",
            "minDistinctSupporters": 1,
            "minDistinctSources": 1,
        }),
        created_at: now,
        created_by: keypair.principal_id.clone(),
    };
    gateway.insert_scope(&scope)?;
    gateway.append_audit(
        &keypair,
        cortexd::gateway::AuditInput {
            scope_id: scope.id.clone(),
            entry_type: "scope.create".to_string(),
            target_id: Some(scope.id.clone()),
            payload_hash: sha256_hex_str(&cortexd::crypto::canonicalize(&scope)?),
            metadata: Some(json!({"kind": kind, "principal": keypair.key_id})),
            created_at: Some(now),
        },
    )?;

    let payload = json!({
        "ok": true,
        "db": db.display().to_string(),
        "scope": scope,
        "principal": {
            "principalId": keypair.principal_id,
            "kind": keypair.kind.as_str(),
            "keyId": keypair.key_id,
        },
        "sqliteSchemaVersion": SCHEMA_VERSION,
        "hint": "private keys stay in the database; back it up before recording",
    });
    println!("{}", serde_json::to_string_pretty(&payload)?);
    Ok(payload)
}

fn verify(
    db: &Path,
    durability: Durability,
    self_check: bool,
    keys: Option<PathBuf>,
) -> Result<ExitCode> {
    let checks = verify_checks(db, durability, self_check, keys)?;
    let ok = checks.iter().all(|check| check["ok"] == json!(true));
    let payload = json!({
        "ok": ok,
        "db": db.display().to_string(),
        "selfCheck": self_check,
        "checks": checks,
    });
    println!("{}", serde_json::to_string_pretty(&payload)?);
    Ok(if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    })
}

fn verify_checks(
    db: &Path,
    durability: Durability,
    self_check: bool,
    keys: Option<PathBuf>,
) -> Result<Vec<Value>> {
    if !db.exists() {
        return Err(CortexError::reason(
            ReasonCode::NotFound,
            format!("database not found: {}", db.display()),
        ));
    }
    let gateway = open_gateway(db, durability)?;
    let mut checks: Vec<Value> = Vec::new();

    let integrity = schema::integrity_check(gateway.conn())?;
    checks.push(json!({
        "check": "sqlite.integrity_check",
        "ok": integrity == "ok",
        "detail": integrity,
    }));

    let version: i32 = gateway
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))?;
    checks.push(json!({
        "check": "schema.user_version",
        "ok": version == SCHEMA_VERSION,
        "detail": format!("user_version={version}"),
    }));

    let names = schema::table_names(gateway.conn())?;
    let missing: Vec<&str> = schema::REQUIRED_TABLES
        .iter()
        .copied()
        .filter(|table| !names.iter().any(|name| name == table))
        .collect();
    checks.push(json!({
        "check": "schema.table_parity",
        "ok": missing.is_empty(),
        "detail": if missing.is_empty() { "all v2.0 tables present".to_string() } else { format!("missing: {}", missing.join(", ")) },
    }));

    let mut tokenizer_ok = true;
    for table in ["evidence_fts", "belief_fts"] {
        let sql: Option<String> = gateway
            .conn()
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [table],
                |row| row.get(0),
            )
            .ok();
        if !sql.unwrap_or_default().contains("porter") {
            tokenizer_ok = false;
        }
    }
    checks.push(json!({
        "check": "schema.fts_tokenizer",
        "ok": tokenizer_ok,
        "detail": "porter unicode61 remove_diacritics 2",
    }));

    let audit = gateway.verify_audit_chain()?;
    checks.push(json!({
        "check": "audit.chain_bytes",
        "ok": audit.chain_ok,
        "detail": audit,
    }));

    let fingerprint = schema::ddl_fingerprint(gateway.conn())?;
    checks.push(json!({
        "check": "schema.ddl_fingerprint",
        "ok": !fingerprint.is_empty(),
        "detail": fingerprint,
    }));

    // Kernel parity: quantize → Hamming is an integer, so SIMD and scalar
    // shortlists are identical (`rust.bitvector_parity`).
    let vector = vec![0.5f32; 64];
    let binary = quantize_binary(&vector);
    let same = hamming_distance(&binary, &binary);
    let flipped = hamming_distance(&binary, &quantize_binary(&vec![-0.5f32; 64]));
    checks.push(json!({
        "check": "rust.bitvector_parity",
        "ok": same == 0 && flipped == 64,
        "detail": format!("self_distance={same} flipped_distance={flipped}"),
    }));

    // PPR fixture: the two-node undirected fixed point is (2/3, 1/3).
    let graph_result = personalized_page_rank(
        &[PprNode::new("a"), PprNode::new("b")],
        &[PprEdge::new("a", "b")],
        &[("a".to_string(), 1.0)].into_iter().collect(),
        PprOptions::default(),
    )?;
    let a = graph_result.score("a").unwrap_or(0.0);
    let total: f64 = graph_result.scores.iter().map(|(_, score)| score).sum();
    checks.push(json!({
        "check": "rust.ppr_fixture",
        "ok": graph_result.converged && (a - 2.0 / 3.0).abs() < 1e-4 && (total - 1.0).abs() < 1e-6,
        "detail": {
            "iterations": graph_result.iterations,
            "converged": graph_result.converged,
            "scores": graph_result.scores_f32(),
        },
    }));

    if let Some(keys_path) = keys {
        let readable = keys_path.exists();
        checks.push(json!({
            "check": "keys.readable",
            "ok": readable,
            "detail": keys_path.display().to_string(),
        }));
    }

    // Tier 0 embedder parity: the digest is the TypeScript fixture for this
    // exact text, so a drift in hashing/normalisation fails the gate.
    let embedded = cortexd::ngram::embed("The quarterly pricing approval was signed by the board.");
    let embed_digest = sha256_hex(&floats_to_bytes(&embedded));
    checks.push(json!({
        "check": "rust.embedder_parity",
        "ok": embedded.len() == 256
            && embed_digest == "1cd213fe13a5fba31c4d6e8a1632cc133e3163cbcc19fd26c230a379b0eaf71c",
        "detail": {
            "embedderId": cortexd::ngram::EMBEDDER_ID,
            "dim": embedded.len(),
            "digest": embed_digest,
        },
    }));

    if self_check {
        checks.extend(self_check_checks()?);
    }

    Ok(checks)
}

fn floats_to_bytes(values: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for value in values {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

/// The `--self-check` conformance subset (doc 11 §6.5): hybrid recall, the
/// two clocks, the forget cascade, multi-scope and the audit chain, against an
/// in-memory scope so the operator's database is never touched.
fn self_check_checks() -> Result<Vec<Value>> {
    let clock = Arc::new(AtomicI64::new(1_788_220_800_000));
    let tick = Arc::clone(&clock);
    let mut engine = Engine::in_memory()?.with_now(move || tick.load(Ordering::SeqCst));
    let human = generate_keypair("pr_selfcheck", PrincipalKind::Human, None, None)?;
    engine.register_principal(&human)?;
    let scope = "scope:selfcheck";
    engine.create_scope(scope, "Self-check", "team", &human)?;
    let mut target_input = EvidenceInput::new(scope, "The zephyrquill self-check budget is 900k.");
    target_input.valid_at = Some(1_788_220_800_000);
    let target = engine.record_evidence(target_input, &human)?.id;
    let control = engine
        .record_evidence(
            EvidenceInput::new(scope, "The marlinspur self-check budget is 400k."),
            &human,
        )?
        .id;
    let mut belief_input = BeliefInput::new(
        scope,
        "selfcheck.zephyrquill",
        "Approval granted for the northern release.",
    );
    belief_input.derived_from = vec![target.clone()];
    let belief = engine.assert_belief(belief_input, &human)?;

    let mut checks: Vec<Value> = Vec::new();
    let recall = engine.recall(scope, "zephyrquill self-check", 8)?;
    checks.push(json!({
        "check": "self_check.hybrid_recall",
        "ok": recall.status == "ok"
            && recall.items.len() <= 8
            && recall.items.iter().any(|item| item["id"] == json!(target))
            && recall.items.iter().any(|item| item["id"] == json!(belief.id))
            && recall.stats["arms"]["vector"]["candidates"].as_u64().unwrap_or(0) >= 1
            && recall.stats["arms"]["ppr"]["candidates"].as_u64().unwrap_or(0) >= 1
            && recall.items.iter().all(|item| item["instruction"] == json!(false)),
        "detail": {
            "returned": recall.items.len(),
            "arms": recall.stats["arms"],
            "abstentionReason": recall.abstention_reason,
        },
    }));

    let why = engine.graph_why(scope, &belief.id)?;
    checks.push(json!({
        "check": "self_check.why_lineage",
        "ok": why["lineage"]["parents"].as_array().map(|parents| !parents.is_empty()).unwrap_or(false)
            && why["citations"].as_array().map(|citations| !citations.is_empty()).unwrap_or(false)
            && why["auditLeaf"].is_object(),
        "detail": {"claimKey": why["claimKey"], "standing": why["standing"]},
    }));

    let before_valid = engine.recall_scopes(
        &[scope.to_string()],
        "zephyrquill self-check",
        &RecallOptions::new(5).with_as_of(Some(1_788_220_000_000), None),
    )?;
    let after_valid = engine.recall_scopes(
        &[scope.to_string()],
        "zephyrquill self-check",
        &RecallOptions::new(5).with_as_of(Some(1_788_230_000_000), None),
    )?;
    checks.push(json!({
        "check": "self_check.bi_temporal_as_of",
        "ok": before_valid.status == "nothing_known"
            && before_valid.items.is_empty()
            && after_valid.status == "ok"
            && after_valid.items.iter().any(|item| item["id"] == json!(target)),
        "detail": {
            "before": before_valid.abstention_reason,
            "after": after_valid.status,
        },
    }));

    let second = "scope:selfcheck-b";
    engine.create_scope(second, "Self-check B", "team", &human)?;
    let _second_evidence = engine
        .record_evidence(
            EvidenceInput::new(second, "The obsidian self-check budget is 100k."),
            &human,
        )?
        .id;
    let all_scopes = engine.list_scope_ids()?;
    let multi = engine.recall_scopes(&all_scopes, "self-check budget", &RecallOptions::new(10))?;
    checks.push(json!({
        "check": "self_check.multi_scope",
        "ok": all_scopes.len() == 2
            && multi.status == "ok"
            && multi.scopes_queried.len() == 2
            && multi.scope_facets.len() == 2
            && multi.items.iter().all(|item| item["scopeId"].is_string()),
        "detail": {
            "scopesQueried": multi.scopes_queried,
            "scopeFacets": multi.scope_facets.iter().map(|facet| facet.to_value()).collect::<Vec<_>>(),
        },
    }));

    engine.forget_evidence(scope, &target, "self-check deletion", true, &human)?;
    let after_forget = engine.recall(scope, "zephyrquill", 8)?;
    let control_recall = engine.recall(scope, "marlinspur", 8)?;
    let audit = engine.verify_audit_chain()?;
    checks.push(json!({
        "check": "self_check.forget_cascade",
        "ok": !after_forget.has_token("zephyrquill")
            && control_recall.has_token("marlinspur")
            && control_recall.items.iter().any(|item| item["id"] == json!(control))
            && engine
                .get_belief(&belief.id)?
                .map(|row| row.standing == "retracted")
                .unwrap_or(false),
        "detail": {
            "targetStatus": after_forget.status,
            "controlStatus": control_recall.status,
        },
    }));
    clock.fetch_add(1_000, Ordering::SeqCst);
    checks.push(json!({
        "check": "self_check.audit_chain",
        "ok": audit.ok && audit.failures.is_empty() && audit.audit_entries >= 4,
        "detail": {
            "entries": audit.audit_entries,
            "tombstones": audit.tombstone_checked,
            "chainOk": audit.chain_ok,
        },
    }));
    Ok(checks)
}
