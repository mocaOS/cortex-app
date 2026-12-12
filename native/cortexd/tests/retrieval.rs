//! Hybrid recall, multi-scope, bi-temporal and graph-inspection integration
//! tests for `cortexd`.
//!
//! These are the native counterparts of the doc 03 / doc 20 gates: every
//! negative assertion below is paired with a positive control that must still
//! retrieve, so an over-aggressive filter cannot pass by returning nothing.

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use cortexd::crypto::generate_keypair;
use cortexd::engine::{
    BeliefInput, Engine, EntityInput, EvidenceInput, RecallOptions, RRF_MIN_RELEVANCE,
};
use cortexd::gateway::{TombstoneInput, WriteGateway};
use cortexd::mcp::McpServer;
use cortexd::model::{PrincipalKeypair, PrincipalKind};
use cortexd::schema::Durability;
use serde_json::{json, Value};

const FIXTURE_NOW: i64 = 1_788_220_800_000;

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
    clock: Clock,
    human: PrincipalKeypair,
    agent: PrincipalKeypair,
    alpha: String,
    beta: String,
}

fn fixture() -> Fixture {
    let clock = Clock::new(FIXTURE_NOW);
    let tick = clock.clone();
    let mut engine = Engine::in_memory()
        .expect("engine")
        .with_now(move || tick.now());
    let human =
        generate_keypair("human:retrieval", PrincipalKind::Human, None, None).expect("human");
    let agent = generate_keypair(
        "agent:retrieval",
        PrincipalKind::Agent,
        Some("machine-retrieval".to_string()),
        Some(human.principal_id.clone()),
    )
    .expect("agent");
    engine.register_principal(&human).expect("register human");
    engine.register_principal(&agent).expect("register agent");
    let alpha = "scope:retrieval-alpha".to_string();
    let beta = "scope:retrieval-beta".to_string();
    engine
        .create_scope(&alpha, "Alpha", "team", &human)
        .expect("alpha");
    engine
        .create_scope(&beta, "Beta", "team", &human)
        .expect("beta");
    Fixture {
        engine,
        clock,
        human,
        agent,
        alpha,
        beta,
    }
}

fn record(engine: &mut Engine, scope: &str, signer: &PrincipalKeypair, content: &str) -> String {
    let mut input = EvidenceInput::new(scope, content);
    input.source_class = "doc".to_string();
    engine.record_evidence(input, signer).expect("record").id
}

fn belief_input(scope: &str, claim_key: &str, content: &str, derived_from: &[&str]) -> BeliefInput {
    let mut input = BeliefInput::new(scope, claim_key, content);
    input.derived_from = derived_from.iter().map(|id| id.to_string()).collect();
    input
}

fn call(server: &McpServer, name: &str, arguments: Value) -> Value {
    let body = json!({
        "jsonrpc": "2.0",
        "id": "1",
        "method": "tools/call",
        "params": {"name": name, "arguments": arguments},
    });
    server
        .handle_message(&body.to_string(), None)
        .expect("response")
}

fn item_has(items: &[Value], id: &str) -> bool {
    items.iter().any(|item| item["id"].as_str() == Some(id))
}

#[test]
fn hybrid_recall_fuses_lexical_vector_and_ppr_arms() {
    let mut f = fixture();
    let evidence = record(
        &mut f.engine,
        &f.alpha,
        &f.human,
        "The quartzite launch date is 2027-05-02.",
    );
    let belief = f
        .engine
        .assert_belief(
            belief_input(
                &f.alpha,
                "approval.north",
                "Approval granted for the northern release.",
                &[&evidence],
            ),
            &f.human,
        )
        .expect("belief");
    let _control = record(
        &mut f.engine,
        &f.alpha,
        &f.human,
        "The marlinspur launch date is 2027-06-03.",
    );

    let response = f.engine.recall(&f.alpha, "quartzite", 5).expect("recall");
    assert_eq!(response.status, "ok");
    assert!(response.items.len() <= 5, "items.len() <= k");
    assert!(item_has(&response.items, &evidence), "lexical evidence hit");
    assert!(
        item_has(&response.items, &belief.id),
        "the graph arm surfaced the derived belief through its evidence parent"
    );
    let lexical = response.stats["arms"]["lexical"]["candidates"]
        .as_u64()
        .unwrap_or(0);
    let vector = response.stats["arms"]["vector"]["candidates"]
        .as_u64()
        .unwrap_or(0);
    let ppr = response.stats["arms"]["ppr"]["candidates"]
        .as_u64()
        .unwrap_or(0);
    assert!(lexical >= 1, "lexical arm candidates: {lexical}");
    assert!(vector >= 1, "dense arm candidates: {vector}");
    assert!(ppr >= 1, "PPR arm candidates: {ppr}");
    assert!(
        response.stats["arms"]["vector"]["scanned"]
            .as_u64()
            .unwrap_or(0)
            >= 2,
        "dense arm scanned the stamped partition"
    );
    for item in &response.items {
        assert_eq!(item["instruction"], json!(false));
        assert!(item["score"].as_f64().unwrap_or(0.0) >= RRF_MIN_RELEVANCE);
    }
    assert!(response
        .items
        .iter()
        .all(|item| item["scopeId"] == json!(f.alpha)));
}

#[test]
fn honest_abstention_and_positive_control() {
    let mut f = fixture();
    record(
        &mut f.engine,
        &f.alpha,
        &f.human,
        "The weather in Berlin is cold and rainy today.",
    );
    let missed = f
        .engine
        .recall(&f.alpha, "quantum chromodynamics", 5)
        .expect("recall");
    assert_eq!(missed.status, "nothing_known");
    assert!(missed.items.is_empty());
    assert!(matches!(
        missed.abstention_reason.as_deref(),
        Some("no_candidates") | Some("below_relevance")
    ));
    assert!(missed.stats["abstained"] == json!(true));

    let control = f
        .engine
        .recall(&f.alpha, "weather Berlin", 5)
        .expect("recall");
    assert_eq!(control.status, "ok");
    assert!(control.has_token("Berlin"));
}

#[test]
fn bi_temporal_as_of_filters_validity_and_knowledge_clocks() {
    let mut f = fixture();
    let content = "The obsidianvault key rotates on 2027-01-01.";
    let mut input = EvidenceInput::new(&f.alpha, content);
    input.valid_at = Some(1_000);
    let evidence = f
        .engine
        .record_evidence(input, &f.human)
        .expect("record")
        .id;
    let recorded_at = f.clock.now();

    let before_valid = f
        .engine
        .recall_scopes(
            &[f.alpha.clone()],
            "obsidianvault",
            &RecallOptions::new(5).with_as_of(Some(500), None),
        )
        .expect("recall");
    assert_eq!(before_valid.status, "nothing_known");
    assert!(before_valid.items.is_empty());

    let after_valid = f
        .engine
        .recall_scopes(
            &[f.alpha.clone()],
            "obsidianvault",
            &RecallOptions::new(5).with_as_of(Some(1_500), None),
        )
        .expect("recall");
    assert_eq!(after_valid.status, "ok");
    assert!(item_has(&after_valid.items, &evidence));

    let before_recorded = f
        .engine
        .recall_scopes(
            &[f.alpha.clone()],
            "obsidianvault",
            &RecallOptions::new(5).with_as_of(None, Some(recorded_at - 1)),
        )
        .expect("recall");
    assert!(before_recorded.items.is_empty());

    // A tombstone recorded later must not hide the record from an earlier
    // knowledge clock, and must hide it from a later one.
    f.clock.set(recorded_at + 1_000);
    f.engine
        .gateway_mut()
        .insert_tombstone(
            &f.human,
            TombstoneInput {
                scope_id: f.alpha.clone(),
                value_text: Some(content.to_string()),
                value_hash: None,
                target_id: None,
                reason: "later erasure".to_string(),
                created_at: Some(recorded_at + 1_000),
            },
        )
        .expect("tombstone");
    let before_tombstone = f
        .engine
        .recall_scopes(
            &[f.alpha.clone()],
            "obsidianvault",
            &RecallOptions::new(5).with_as_of(Some(recorded_at), Some(recorded_at + 500)),
        )
        .expect("recall");
    assert!(item_has(&before_tombstone.items, &evidence));
    let after_tombstone = f
        .engine
        .recall_scopes(
            &[f.alpha.clone()],
            "obsidianvault",
            &RecallOptions::new(5).with_as_of(Some(recorded_at), Some(recorded_at + 2_000)),
        )
        .expect("recall");
    assert!(
        after_tombstone.items.is_empty(),
        "later tombstone hides the record"
    );
}

#[test]
fn multi_scope_recall_scope_ids_wildcard_and_write_refusal() {
    let mut f = fixture();
    record(
        &mut f.engine,
        &f.alpha,
        &f.human,
        "The falconspur budget is 900k.",
    );
    record(
        &mut f.engine,
        &f.beta,
        &f.human,
        "The ormolusk budget is 400k.",
    );
    record(
        &mut f.engine,
        &f.alpha,
        &f.human,
        "The quietwillow budget is 100k.",
    );

    let explicit = f
        .engine
        .recall_scopes(
            &[f.alpha.clone(), f.beta.clone()],
            "budget",
            &RecallOptions::new(10),
        )
        .expect("recall");
    assert_eq!(explicit.status, "ok");
    assert!(explicit.items.len() <= 10);
    assert_eq!(
        explicit.scopes_queried,
        vec![f.alpha.clone(), f.beta.clone()]
    );
    assert_eq!(explicit.scope_facets.len(), 2);
    assert!(explicit
        .items
        .iter()
        .all(|item| item["instruction"] == json!(false)));
    assert!(explicit
        .items
        .iter()
        .any(|item| item["scopeId"] == json!(f.alpha)));
    assert!(explicit
        .items
        .iter()
        .any(|item| item["scopeId"] == json!(f.beta)));

    let resolved = f
        .engine
        .resolve_scopes(None, Some(&["*".to_string()]))
        .expect("wildcard");
    assert_eq!(resolved.len(), 2);
    let all = f
        .engine
        .resolve_scopes(None, None)
        .expect("default all scopes");
    assert_eq!(all, resolved);

    // MCP surface: single concrete scope never leaks, scope_ids and "*" widen.
    let server = McpServer::new(f.engine);
    let single = call(
        &server,
        "cortex_recall",
        json!({"scope_id": f.alpha, "query": "budget", "k": 10}),
    );
    let single_hits = single["result"]["structuredContent"]["hits"]
        .as_array()
        .expect("hits");
    assert!(!single_hits.is_empty());
    assert!(single_hits
        .iter()
        .all(|hit| hit["scopeId"] == json!(f.alpha)));

    let list = call(
        &server,
        "cortex_recall",
        json!({"scope_ids": [f.alpha, f.beta], "query": "budget", "k": 10}),
    );
    let list_content = &list["result"]["structuredContent"];
    assert_eq!(
        list_content["scopesQueried"].as_array().map(Vec::len),
        Some(2)
    );
    assert_eq!(
        list_content["scopeFacets"].as_array().map(Vec::len),
        Some(2)
    );

    let wildcard = call(
        &server,
        "cortex_recall",
        json!({"scope_id": "*", "query": "budget", "k": 10}),
    );
    assert_eq!(
        wildcard["result"]["structuredContent"]["scopesQueried"]
            .as_array()
            .map(Vec::len),
        Some(2)
    );

    for (tool, arguments) in [
        (
            "cortex_record",
            json!({"scope_id": "*", "content": "wildcard write"}),
        ),
        (
            "cortex_assert",
            json!({"scope_ids": [f.alpha], "claim_key": "x", "content": "wildcard assert"}),
        ),
        (
            "cortex_forget",
            json!({"scope_id": "*", "value": "wildcard forget"}),
        ),
    ] {
        let response = call(&server, tool, arguments);
        assert_eq!(response["result"]["isError"], json!(true), "{tool}");
        assert_eq!(
            response["result"]["structuredContent"]["code"],
            json!("invalid_argument"),
            "{tool} must reject a wildcard/list write"
        );
    }

    let stats = call(
        &server,
        "cortex_graph",
        json!({"scope_ids": [f.alpha, f.beta], "mode": "stats"}),
    );
    let stats_content = &stats["result"]["structuredContent"];
    assert_eq!(stats_content["stats"]["evidence"], json!(3));
    assert_eq!(
        stats_content["scopeFacets"].as_array().map(Vec::len),
        Some(2)
    );
}

#[test]
fn graph_why_neighborhood_contested_and_audit_modes() {
    let mut f = fixture();
    let evidence = record(
        &mut f.engine,
        &f.alpha,
        &f.human,
        "The falconspur launch date is 2027-05-02.",
    );
    let mut input = belief_input(
        &f.alpha,
        "launch.falconspur",
        "The falconspur launch is 2027-05-02.",
        &[&evidence],
    );
    input.quotes = vec!["falconspur launch date is 2027-05-02".to_string()];
    input.entities = vec![EntityInput {
        name: "Falconspur".to_string(),
        kind: Some("project".to_string()),
    }];
    let belief = f.engine.assert_belief(input, &f.human).expect("belief");
    let duplicate = f
        .engine
        .assert_belief(
            belief_input(
                &f.alpha,
                "launch.falconspur",
                "The falconspur launch is 2027-05-03.",
                &[&evidence],
            ),
            &f.human,
        )
        .expect("duplicate claim");

    let why = f.engine.graph_why(&f.alpha, &belief.id).expect("why");
    assert_eq!(why["mode"], json!("why"));
    assert_eq!(why["standing"], json!("accepted"));
    assert!(why["citations"]
        .as_array()
        .map(|values| values.iter().any(|value| {
            value["evidenceId"] == json!(evidence) && value["quoteVerified"] == json!(true)
        }))
        .unwrap_or(false));
    assert_eq!(
        why["lineage"]["parents"][0]["type"],
        json!("evidence"),
        "lineage walks the derivation edge"
    );
    assert_eq!(why["auditLeaf"]["entryType"], json!("belief.assert"));

    let neighborhood = f
        .engine
        .graph_neighborhood(&f.alpha, Some(&evidence), 1)
        .expect("neighborhood");
    assert_eq!(neighborhood["mode"], json!("neighborhood"));
    assert!(!neighborhood["nodes"].as_array().expect("nodes").is_empty());
    assert!(!neighborhood["edges"].as_array().expect("edges").is_empty());
    let nodes = neighborhood["nodes"].as_array().expect("nodes");
    assert!(nodes.iter().any(|node| node["type"] == json!("belief")));

    let contested = f.engine.graph_contested(&f.alpha).expect("contested");
    assert_eq!(contested["mode"], json!("contested"));
    assert!(contested["count"].as_u64().unwrap_or(0) >= 1);
    assert!(contested["groups"]
        .as_array()
        .map(|groups| groups.iter().any(|group| {
            group["claimKey"] == json!("launch.falconspur")
                && group["beliefs"]
                    .as_array()
                    .map(|beliefs| beliefs.len() >= 2)
                    .unwrap_or(false)
        }))
        .unwrap_or(false));
    assert_ne!(belief.id, duplicate.id);

    let audit = f.engine.graph_audit(&f.alpha, 20).expect("audit");
    assert_eq!(audit["mode"], json!("audit"));
    assert_eq!(audit["report"]["ok"], json!(true));
    assert!(audit["report"]["auditEntries"].as_u64().unwrap_or(0) >= 1);
    assert!(!audit["entries"].as_array().expect("entries").is_empty());
}

#[test]
fn sybil_owner_and_off_agent_approval_are_refused() {
    let mut f = fixture();
    assert_eq!(
        WriteGateway::resolve_owner_principal(&f.agent),
        f.human.principal_id,
        "an agent key is accountable to its owner, never to itself"
    );
    let evidence = record(
        &mut f.engine,
        &f.alpha,
        &f.agent,
        "Org policy requires two reviewers.",
    );
    let belief = f
        .engine
        .assert_belief(
            belief_input(
                &f.alpha,
                "policy.reviewers",
                "Org policy requires two reviewers.",
                &[&evidence],
            ),
            &f.agent,
        )
        .expect("agent belief");
    assert_eq!(belief.standing, "proposed");

    let claim = f.engine.assert_belief(
        {
            let mut input = belief_input(
                &f.alpha,
                "policy.reviewers.claim",
                "Org policy now requires three reviewers.",
                &[&evidence],
            );
            input.approved_by_human = true;
            input
        },
        &f.agent,
    );
    assert_eq!(
        claim.map(|_| ()).unwrap_err().code(),
        "gateway.model_cannot_claim_human_authority"
    );
    let self_approval = f
        .engine
        .approve_belief(&belief.id, &belief.payload_hash, &f.agent);
    assert_eq!(
        self_approval.map(|_| ()).unwrap_err().code(),
        "gateway.model_cannot_claim_human_authority"
    );
    let human = f
        .engine
        .approve_belief(&belief.id, &belief.payload_hash, &f.human)
        .expect("human approval");
    assert_eq!(human["approvedBy"], json!(f.human.principal_id));
    assert_eq!(
        f.engine
            .get_belief(&belief.id)
            .expect("belief")
            .expect("present")
            .standing,
        "accepted"
    );
}

/// Compact 13-step deletion proof. The conformance suite owns the long
/// narrative; this version adds the `crypto_shred: false` arm and asserts a
/// surviving sibling in both runs.
fn deletion_13(crypto_shred: bool) -> Vec<(&'static str, bool)> {
    const TARGET: &str = "zephyrquill";
    const CONTROL: &str = "marlinspur";
    const TARGET_TEXT: &str = "The zephyrquill protocol was approved on 2027-04-17.";
    const CONTROL_TEXT: &str = "The marlinspur protocol was approved on 2027-04-18.";
    let clock = Clock::new(FIXTURE_NOW);
    let tick = clock.clone();
    let mut engine = Engine::in_memory()
        .expect("engine")
        .with_now(move || tick.now());
    let human = generate_keypair("human:deletion-compact", PrincipalKind::Human, None, None)
        .expect("human");
    engine.register_principal(&human).expect("register");
    let scope = "scope:deletion-compact";
    engine
        .create_scope(scope, "Deletion compact", "team", &human)
        .expect("scope");

    let mut checks: Vec<(&'static str, bool)> = Vec::new();
    let target = record(&mut engine, scope, &human, TARGET_TEXT);
    let control = record(&mut engine, scope, &human, CONTROL_TEXT);
    let target_belief = engine
        .assert_belief(
            belief_input(
                scope,
                "protocol.zephyrquill",
                "Zephyrquill is approved.",
                &[&target],
            ),
            &human,
        )
        .expect("target belief");
    let control_belief = engine
        .assert_belief(
            belief_input(
                scope,
                "protocol.marlinspur",
                "Marlinspur is approved.",
                &[&control],
            ),
            &human,
        )
        .expect("control belief");
    checks.push((
        "step01_write",
        target.starts_with("ev_") && target_belief.id.starts_with("bl_"),
    ));
    let before = engine.recall(scope, "zephyrquill", 10).expect("recall");
    checks.push((
        "step02_retrievable",
        before.has_token(TARGET)
            && engine
                .recall(scope, "marlinspur", 10)
                .expect("recall")
                .has_token(CONTROL),
    ));
    let pre = engine.export_sync_bundle(scope, 0, &human).expect("pre");
    engine
        .forget_evidence(scope, &target, "compact deletion", crypto_shred, &human)
        .expect("forget evidence");
    engine
        .forget_belief(
            scope,
            &target_belief.id,
            "compact deletion",
            crypto_shred,
            &human,
        )
        .expect("forget belief");
    let key_count = engine.encryption_key_count(&target).expect("keys");
    let target_row = engine.get_evidence(&target).expect("row").expect("present");
    checks.push((
        "step03_delete",
        if crypto_shred {
            key_count == 0 && target_row.content.is_none()
        } else {
            key_count == 1 && target_row.content.is_some()
        },
    ));
    checks.push((
        "step04_absent",
        !engine
            .recall(scope, "zephyrquill", 10)
            .expect("recall")
            .has_token(TARGET)
            && engine
                .recall(scope, "marlinspur", 10)
                .expect("recall")
                .has_token(CONTROL),
    ));
    let refeed = engine
        .record_evidence(EvidenceInput::new(scope, TARGET_TEXT), &human)
        .map(|_| ())
        .unwrap_err()
        .code();
    let control_refeed = engine
        .record_evidence(EvidenceInput::new(scope, CONTROL_TEXT), &human)
        .expect("control refeed");
    checks.push((
        "step05_refeed",
        refeed == "tombstone_blocked" && control_refeed.id == control,
    ));
    checks.push((
        "step06_absent_after_refeed",
        !engine
            .recall(scope, "zephyrquill", 10)
            .expect("recall")
            .has_token(TARGET),
    ));
    engine.run_background_jobs(scope, &human).expect("jobs");
    checks.push((
        "step07_jobs",
        engine
            .recall(scope, "marlinspur", 10)
            .expect("recall")
            .has_token(CONTROL),
    ));
    checks.push((
        "step08_absent_after_jobs",
        !engine
            .recall(scope, "zephyrquill", 10)
            .expect("recall")
            .has_token(TARGET),
    ));
    let (fts_evidence, fts_beliefs) = engine.fts_leaks(TARGET).expect("fts");
    let deleted = vec![target.clone(), target_belief.id.clone()];
    checks.push((
        "step09_absent_derived",
        fts_evidence == 0
            && fts_beliefs == 0
            && engine.vector_count(&deleted).expect("vectors") == 0
            && engine.entity_link_count(&deleted).expect("links") == 0,
    ));
    let audit = engine.verify_audit_chain().expect("audit");
    checks.push(("step10_audit", audit.ok));
    let mut replica = Engine::in_memory().expect("replica").with_now({
        let tick = clock.clone();
        move || tick.now()
    });
    replica
        .register_principal(&human)
        .expect("replica principal");
    replica
        .create_scope(scope, "Replica", "team", &human)
        .expect("replica scope");
    replica
        .import_sync_bundle(&pre, &human)
        .expect("import pre");
    checks.push((
        "step11_share_before_delete",
        replica
            .recall(scope, "zephyrquill", 10)
            .expect("recall")
            .has_token(TARGET)
            && replica
                .recall(scope, "marlinspur", 10)
                .expect("recall")
                .has_token(CONTROL),
    ));
    let post = engine.export_sync_bundle(scope, 0, &human).expect("post");
    let imported = replica
        .import_sync_bundle(&post, &human)
        .expect("import post");
    checks.push((
        "step12_sync",
        imported["tombstonesImported"].as_i64().unwrap_or(0) >= 1
            && !replica
                .recall(scope, "zephyrquill", 10)
                .expect("recall")
                .has_token(TARGET),
    ));
    let target_standing = replica
        .get_belief(&target_belief.id)
        .expect("target belief")
        .map(|belief| belief.standing)
        .unwrap_or_else(|| "missing".to_string());
    checks.push((
        "step13_sibling_survives",
        replica
            .recall(scope, "marlinspur", 10)
            .expect("recall")
            .has_token(CONTROL)
            && target_standing == "retracted"
            && engine
                .get_belief(&control_belief.id)
                .expect("control belief")
                .map(|belief| belief.standing != "retracted")
                .unwrap_or(false),
    ));
    checks
}

#[test]
fn deletion_13_with_crypto_shred_true_and_false() {
    for crypto_shred in [true, false] {
        let checks = deletion_13(crypto_shred);
        let failed: Vec<&str> = checks
            .iter()
            .filter(|(_, passed)| !passed)
            .map(|(name, _)| *name)
            .collect();
        assert!(
            failed.is_empty(),
            "13-step deletion failed for crypto_shred={crypto_shred}: {failed:?}"
        );
        assert_eq!(checks.len(), 13);
    }
}

#[test]
fn open_file_warm_index_rejects_tombstoned_and_reopens_clean() {
    let dir = std::env::temp_dir().join(format!(
        "cortexd-retrieval-{}-{}",
        std::process::id(),
        FIXTURE_NOW
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("dir");
    let db = dir.join("scope.db");
    let human = generate_keypair("human:reopen", PrincipalKind::Human, None, None).expect("human");
    {
        let mut engine = Engine::open(&db, Durability::Normal).expect("open");
        engine.register_principal(&human).expect("register");
        engine
            .create_scope("scope:reopen", "Reopen", "team", &human)
            .expect("scope");
        let target = record(
            &mut engine,
            "scope:reopen",
            &human,
            "The obsidian ledger closes on Friday.",
        );
        record(
            &mut engine,
            "scope:reopen",
            &human,
            "The copper ledger closes on Monday.",
        );
        engine
            .forget_evidence("scope:reopen", &target, "reopen test", true, &human)
            .expect("forget");
    }
    let engine = Engine::open(&db, Durability::Normal).expect("reopen");
    let recall = engine
        .recall("scope:reopen", "obsidian ledger", 10)
        .expect("recall");
    assert!(!recall.has_token("obsidian"));
    assert!(engine
        .recall("scope:reopen", "copper ledger", 10)
        .expect("recall")
        .has_token("copper"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn prescreen_scales_many_scopes_and_finds_a_needle_in_scope_seventeen() {
    let mut f = fixture();
    let mut scopes: Vec<String> = Vec::new();
    for index in 0..20 {
        let scope = format!("scope:prescreen-{index:02}");
        f.engine
            .create_scope(&scope, &scope, "team", &f.human)
            .expect("scope");
        let content = if index == 17 {
            "The needlequay launch code is 1717.".to_string()
        } else {
            format!("The shared cadence note {index} covers region {index}.")
        };
        record(&mut f.engine, &scope, &f.human, &content);
        scopes.push(scope);
    }
    let response = f
        .engine
        .recall_scopes(&scopes, "needlequay", &RecallOptions::new(5))
        .expect("recall");
    assert_eq!(response.status, "ok");
    assert!(response
        .items
        .iter()
        .any(|item| item["content"].as_str().unwrap_or("").contains("needlequay")));
    assert_eq!(
        response.stats["scopesScreened"].as_u64(),
        Some(20),
        "all scopes are screened"
    );
    let queried = response.scopes_queried.len();
    assert!(queried <= 8, "active scope budget: {queried}");
    assert!(queried >= 1);
    assert!(response
        .scope_facets
        .iter()
        .any(|facet| facet.scope_id == "scope:prescreen-17"));
}
