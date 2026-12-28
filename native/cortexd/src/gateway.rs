//! The single `WriteGateway`.
//!
//! Every mutation flows through here: signed records, value-keyed tombstones,
//! vectors, FTS rows, the append-only hash-chained audit log and the
//! barrier-first MemoRepair cascade. Reads may use [`WriteGateway::conn`].
//!
//! Ported from `packages/core/src/gateway.ts`; the SQL strings are the same
//! statements, so a file written here is the same file.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::json;

use crate::crypto::{self, canonicalize, normalize_value_key, sha256_hex_str, sign_payload};
use crate::error::{CortexError, ReasonCode, Result};
use crate::model::*;
use crate::schema::{self, Durability};
use crate::vector::{self, BinaryVectorIndex, SearchQuery, SearchResult, VectorHit};

/// The audit chain starts at 64 zeroes.
pub const ZERO_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// `Date.now()` equivalent.
pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Tables that carry a per-scope monotonic `seq`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SequenceTable {
    Evidence,
    Beliefs,
}

impl SequenceTable {
    fn as_str(self) -> &'static str {
        match self {
            SequenceTable::Evidence => "evidence",
            SequenceTable::Beliefs => "beliefs",
        }
    }
}

/// Compatibility of the native work writer with the opened store.
///
/// TypeScript upgrades existing files additively with work-order recovery
/// columns (`generation`, `attempt`, `next_eligible_at`, ...;
/// `packages/core/src/gateway.ts:899`). Native cortexd has no generation/attempt
/// fencing, so it must refuse work mutation on such a store before changing any
/// row. Native-only stores keep the legacy table and behavior.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkStoreCompatibility {
    /// No `work_orders.generation` column: the native-only legacy store.
    Native,
    /// `work_orders.generation` is present: a TypeScript-upgraded store.
    GenerationUpgraded,
}

#[derive(Debug, Clone)]
pub struct AuditInput {
    pub scope_id: String,
    pub entry_type: String,
    pub target_id: Option<String>,
    pub payload_hash: String,
    pub metadata: Option<serde_json::Value>,
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct TombstoneInput {
    pub scope_id: String,
    pub value_text: Option<String>,
    pub value_hash: Option<String>,
    pub target_id: Option<String>,
    pub reason: String,
    pub created_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct ForgetRequest {
    pub scope_id: String,
    pub target_id: Option<String>,
    pub value_text: Option<String>,
    pub value_hash: Option<String>,
    pub reason: String,
    pub crypto_shred: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgetReport {
    pub scope_id: String,
    pub value_hash: String,
    pub tombstone_id: String,
    pub tombstone_seq: i64,
    pub withdrawn: Vec<String>,
    pub republished: Vec<String>,
    pub surviving_evidence: Vec<String>,
    pub work_order_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditVerification {
    pub entries: usize,
    pub chain_ok: bool,
    pub signatures_ok: bool,
    pub broken_at: Option<i64>,
}

/// The one write door.
pub struct WriteGateway {
    conn: Connection,
    index: BinaryVectorIndex,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
}

impl std::fmt::Debug for WriteGateway {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WriteGateway")
            .field("index", &self.index.stats())
            .finish_non_exhaustive()
    }
}

impl WriteGateway {
    pub fn open(path: impl AsRef<Path>, durability: Durability) -> Result<Self> {
        let conn = schema::open(path, durability)?;
        schema::init(&conn)?;
        Ok(WriteGateway {
            conn,
            index: BinaryVectorIndex::new(),
            now: Box::new(now_millis),
        })
    }

    pub fn in_memory() -> Result<Self> {
        let conn = schema::open_in_memory(Durability::Normal)?;
        schema::init(&conn)?;
        Ok(WriteGateway {
            conn,
            index: BinaryVectorIndex::new(),
            now: Box::new(now_millis),
        })
    }

    /// Deterministic clock for tests and fixture replay.
    pub fn with_now(mut self, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.now = Box::new(clock);
        self
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn index(&self) -> &BinaryVectorIndex {
        &self.index
    }

    pub fn now(&self) -> i64 {
        (self.now)()
    }

    /// Detect whether this store was upgraded by the TypeScript engine through
    /// the additive `work_orders.generation` column. Native-only stores lack
    /// the recovery columns.
    pub fn work_store_compatibility(&self) -> Result<WorkStoreCompatibility> {
        let columns = schema::column_names(&self.conn, "work_orders")?;
        Ok(if columns.iter().any(|column| column == "generation") {
            WorkStoreCompatibility::GenerationUpgraded
        } else {
            WorkStoreCompatibility::Native
        })
    }

    /// Typed gate for every native work mutation. On a TypeScript-upgraded
    /// store the native writer cannot honor generation fencing, so refuse
    /// before any row changes.
    pub fn ensure_work_store_compatible(&self) -> Result<()> {
        match self.work_store_compatibility()? {
            WorkStoreCompatibility::Native => Ok(()),
            WorkStoreCompatibility::GenerationUpgraded => Err(CortexError::reason(
                ReasonCode::UnsupportedAction,
                "incompatible store: work_orders.generation column marks a TypeScript-upgraded store; native work mutation refused before effect",
            )),
        }
    }

    /// `BEGIN IMMEDIATE` → closure → `COMMIT`, with a rollback on error.
    fn with_tx<T>(&mut self, f: impl FnOnce(&Connection, i64) -> Result<T>) -> Result<T> {
        let now = self.now();
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        match f(&self.conn, now) {
            Ok(value) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(value)
            }
            Err(err) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(err)
            }
        }
    }

    // ------------------------------------------------------------------
    // scopes & principals
    // ------------------------------------------------------------------

    pub fn insert_scope(&mut self, scope: &ScopeRecord) -> Result<()> {
        let policy_json = canonicalize(scope)?;
        self.conn.execute(
            "INSERT INTO scopes (id, name, kind, policy_json, created_at, created_by)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                scope.id,
                scope.name,
                scope.kind,
                policy_json,
                scope.created_at,
                scope.created_by
            ],
        )?;
        Ok(())
    }

    pub fn get_scope(&self, id: &str) -> Result<Option<ScopeRecord>> {
        let row = self
            .conn
            .query_row("SELECT * FROM scopes WHERE id = ?1", [id], |row| {
                Ok((
                    row.get::<_, String>("policy_json")?,
                    row.get::<_, i64>("created_at")?,
                    row.get::<_, String>("created_by")?,
                ))
            })
            .optional()?;
        let Some((policy_json, created_at, created_by)) = row else {
            return Ok(None);
        };
        let mut scope: ScopeRecord = serde_json::from_str(&policy_json)?;
        scope.created_at = created_at;
        scope.created_by = created_by;
        Ok(Some(scope))
    }

    pub fn list_scopes(&self) -> Result<Vec<ScopeRecord>> {
        let mut statement = self
            .conn
            .prepare("SELECT * FROM scopes ORDER BY created_at ASC, id ASC")?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>("policy_json")?,
                row.get::<_, i64>("created_at")?,
                row.get::<_, String>("created_by")?,
            ))
        })?;
        let mut scopes = Vec::new();
        for row in rows {
            let (policy_json, created_at, created_by) = row?;
            let mut scope: ScopeRecord = serde_json::from_str(&policy_json)?;
            scope.created_at = created_at;
            scope.created_by = created_by;
            scopes.push(scope);
        }
        Ok(scopes)
    }

    pub fn insert_principal(&mut self, principal: &PrincipalRecord) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO principals
             (principal_id, kind, public_key_pem, private_key_pem, key_id, machine_id, owner_principal_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                principal.principal_id,
                principal.kind,
                principal.public_key_pem,
                principal.private_key_pem,
                principal.key_id,
                principal.machine_id,
                principal.owner_principal_id,
                principal.created_at
            ],
        )?;
        Ok(())
    }

    pub fn get_principal(&self, principal_id: &str) -> Result<Option<PrincipalRecord>> {
        let principal = self
            .conn
            .query_row(
                "SELECT * FROM principals WHERE principal_id = ?1",
                [principal_id],
                principal_from_row,
            )
            .optional()?;
        Ok(principal)
    }

    pub fn list_principals(&self) -> Result<Vec<PrincipalRecord>> {
        let mut statement = self
            .conn
            .prepare("SELECT * FROM principals ORDER BY principal_id")?;
        let rows = statement.query_map([], principal_from_row)?;
        let mut principals = Vec::new();
        for row in rows {
            principals.push(row?);
        }
        Ok(principals)
    }

    /// The first principal, used by `init`/`record` when no `--principal` is
    /// given. A signing key never leaves the database it was minted in.
    pub fn first_principal(&self) -> Result<Option<PrincipalRecord>> {
        let principal = self
            .conn
            .query_row(
                "SELECT * FROM principals ORDER BY created_at ASC, principal_id ASC LIMIT 1",
                [],
                principal_from_row,
            )
            .optional()?;
        Ok(principal)
    }

    pub fn principal_keypair(&self, principal_id: &str) -> Result<PrincipalKeypair> {
        let principal = self
            .get_principal(principal_id)?
            .ok_or_else(|| CortexError::reason(ReasonCode::NotFound, "principal not found"))?;
        let kind = match principal.kind.as_str() {
            "agent" => PrincipalKind::Agent,
            "service" => PrincipalKind::Service,
            "machine" => PrincipalKind::Machine,
            _ => PrincipalKind::Human,
        };
        Ok(PrincipalKeypair {
            principal_id: principal.principal_id,
            kind,
            public_key_pem: principal.public_key_pem,
            private_key_pem: principal.private_key_pem,
            key_id: principal.key_id,
            machine_id: principal.machine_id,
            owner_principal_id: principal.owner_principal_id,
        })
    }

    /// Resolve the accountable human/owner principal (Sybil resistance).
    pub fn resolve_owner_principal(kp: &PrincipalKeypair) -> String {
        kp.owner_principal_id().to_string()
    }

    // ------------------------------------------------------------------
    // audit chain
    // ------------------------------------------------------------------

    pub fn last_audit(&self) -> Result<Option<AuditEntry>> {
        let entry = self
            .conn
            .query_row(
                "SELECT * FROM audit_log ORDER BY seq DESC LIMIT 1",
                [],
                audit_from_row,
            )
            .optional()?;
        Ok(entry)
    }

    pub fn append_audit(
        &mut self,
        signer: &PrincipalKeypair,
        input: AuditInput,
    ) -> Result<AuditEntry> {
        self.with_tx(|conn, now| append_audit_conn(conn, signer, input, now))
    }

    pub fn audit_entries(&self, scope_id: Option<&str>) -> Result<Vec<AuditEntry>> {
        let mut entries = Vec::new();
        match scope_id {
            Some(scope) => {
                let mut statement = self
                    .conn
                    .prepare("SELECT * FROM audit_log WHERE scope_id = ?1 ORDER BY seq ASC")?;
                let rows = statement.query_map([scope], audit_from_row)?;
                for row in rows {
                    entries.push(row?);
                }
            }
            None => {
                let mut statement = self
                    .conn
                    .prepare("SELECT * FROM audit_log ORDER BY seq ASC")?;
                let rows = statement.query_map([], audit_from_row)?;
                for row in rows {
                    entries.push(row?);
                }
            }
        }
        Ok(entries)
    }

    /// Recompute the hash chain and verify every signature whose public key is
    /// still present. A missing key yields `signatures_ok = false`, never a
    /// silent pass.
    pub fn verify_audit_chain(&self) -> Result<AuditVerification> {
        let entries = self.audit_entries(None)?;
        let mut previous = ZERO_HASH.to_string();
        let mut chain_ok = true;
        let mut signatures_ok = true;
        let mut broken_at = None;
        for entry in &entries {
            let body = json!({
                "seq": entry.seq,
                "scopeId": entry.scope_id,
                "entryType": entry.entry_type,
                "targetId": entry.target_id,
                "payloadHash": entry.payload_hash,
                "prevHash": entry.prev_hash,
                "signedBy": entry.signed_by,
                "createdAt": entry.created_at,
            });
            let expected = sha256_hex_str(&canonicalize(&body)?);
            if entry.prev_hash != previous || entry.entry_hash != expected {
                chain_ok = false;
                broken_at = Some(entry.seq);
                break;
            }
            let public_key = self
                .conn
                .query_row(
                    "SELECT public_key_pem FROM principals WHERE principal_id = ?1",
                    [entry.signed_by.as_str()],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            match public_key {
                Some(pem) => {
                    if !crypto::verify_signature(expected.as_bytes(), &entry.signature, &pem) {
                        signatures_ok = false;
                        if broken_at.is_none() {
                            broken_at = Some(entry.seq);
                        }
                    }
                }
                None => signatures_ok = false,
            }
            previous = entry.entry_hash.clone();
        }
        Ok(AuditVerification {
            entries: entries.len(),
            chain_ok,
            signatures_ok,
            broken_at,
        })
    }

    // ------------------------------------------------------------------
    // tombstones
    // ------------------------------------------------------------------

    pub fn insert_tombstone(
        &mut self,
        signer: &PrincipalKeypair,
        input: TombstoneInput,
    ) -> Result<TombstoneRecord> {
        self.with_tx(|conn, now| insert_tombstone_conn(conn, signer, input, now))
    }

    pub fn find_tombstone(
        &self,
        scope_id: &str,
        value_hash: &str,
    ) -> Result<Option<TombstoneRecord>> {
        let record = self
            .conn
            .query_row(
                "SELECT * FROM tombstones WHERE scope_id = ?1 AND value_hash = ?2",
                params![scope_id, value_hash],
                tombstone_from_row,
            )
            .optional()?;
        Ok(record)
    }

    pub fn tombstone_for_value(
        &self,
        scope_id: &str,
        value: &str,
    ) -> Result<Option<TombstoneRecord>> {
        self.find_tombstone(scope_id, &normalize_value_key(value))
    }

    /// Tombstone that lists `target_id` explicitly (a record-level erasure).
    pub fn tombstone_for_target(
        &self,
        scope_id: &str,
        target_id: &str,
    ) -> Result<Option<TombstoneRecord>> {
        let record = self
            .conn
            .query_row(
                "SELECT * FROM tombstones WHERE scope_id = ?1 AND target_id = ?2 ORDER BY seq DESC LIMIT 1",
                params![scope_id, target_id],
                tombstone_from_row,
            )
            .optional()?;
        Ok(record)
    }

    /// Every tombstone, across scopes, ordered by scope then seq.
    pub fn list_tombstones_all(&self) -> Result<Vec<TombstoneRecord>> {
        let mut statement = self
            .conn
            .prepare("SELECT * FROM tombstones ORDER BY scope_id ASC, seq ASC")?;
        let rows = statement.query_map([], tombstone_from_row)?;
        let mut tombstones = Vec::new();
        for row in rows {
            tombstones.push(row?);
        }
        Ok(tombstones)
    }

    pub fn list_tombstones(&self, scope_id: &str) -> Result<Vec<TombstoneRecord>> {
        let mut statement = self
            .conn
            .prepare("SELECT * FROM tombstones WHERE scope_id = ?1 ORDER BY seq ASC")?;
        let rows = statement.query_map([scope_id], tombstone_from_row)?;
        let mut tombstones = Vec::new();
        for row in rows {
            tombstones.push(row?);
        }
        Ok(tombstones)
    }

    /// Sync ingest: a later seq wins, an equal/older one is idempotent.
    pub fn upsert_imported_tombstone(&mut self, record: &TombstoneRecord) -> Result<bool> {
        let existing: Option<i64> = self
            .conn
            .query_row(
                "SELECT seq FROM tombstones WHERE scope_id = ?1 AND value_hash = ?2",
                params![record.scope_id, record.value_hash],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(seq) = existing {
            if seq >= record.seq {
                return Ok(false);
            }
        }
        self.conn.execute(
            "INSERT INTO tombstones (id, scope_id, value_hash, target_id, reason, signed_by, signature, created_at, seq)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(scope_id, value_hash) DO UPDATE SET
               id = excluded.id, target_id = excluded.target_id, reason = excluded.reason,
               signed_by = excluded.signed_by, signature = excluded.signature,
               created_at = excluded.created_at, seq = excluded.seq",
            params![
                record.id,
                record.scope_id,
                record.value_hash,
                record.target_id,
                record.reason,
                record.signed_by,
                record.signature,
                record.created_at,
                record.seq
            ],
        )?;
        Ok(true)
    }

    // ------------------------------------------------------------------
    // evidence / beliefs / vectors / fts
    // ------------------------------------------------------------------

    pub fn next_seq(&self, table: SequenceTable, scope_id: &str) -> Result<i64> {
        let sql = format!(
            "SELECT MAX(seq) AS seq FROM {} WHERE scope_id = ?1",
            table.as_str()
        );
        let max: Option<i64> = self
            .conn
            .query_row(&sql, [scope_id], |row| row.get(0))
            .optional()?
            .flatten();
        Ok(max.unwrap_or(0) + 1)
    }

    pub fn insert_evidence(
        &mut self,
        record: &EvidenceRecord,
        fts_content: &str,
        persist_media: bool,
    ) -> Result<()> {
        let media = if persist_media {
            record
                .media
                .as_ref()
                .map(serde_json::to_string)
                .transpose()?
        } else {
            None
        };
        let metadata = record
            .metadata
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        self.conn.execute(
            "INSERT INTO evidence
             (id, scope_id, content_hash, content, source_uri, source_class, recorded_by, asserted_by,
              retrieved_at, valid_at, recorded_at, expired_at, status, integrity, embedder_id, dim,
              crypto_shred, key_id, signature, seq, metadata_json, media_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)",
            params![
                record.id,
                record.scope_id,
                record.content_hash,
                record.content,
                record.source_uri,
                record.source_class,
                record.recorded_by,
                record.asserted_by,
                record.retrieved_at,
                record.valid_at,
                record.recorded_at,
                record.expired_at,
                record.status,
                record.integrity,
                record.embedder_id,
                record.dim,
                if record.crypto_shred { 1i64 } else { 0i64 },
                record.key_id,
                record.signature,
                record.seq,
                metadata,
                media
            ],
        )?;
        self.conn.execute(
            "INSERT INTO evidence_fts (id, scope_id, content) VALUES (?1, ?2, ?3)",
            params![record.id, record.scope_id, fts_content],
        )?;
        Ok(())
    }

    pub fn get_evidence(&self, evidence_id: &str) -> Result<Option<EvidenceRecord>> {
        let record = self
            .conn
            .query_row(
                "SELECT * FROM evidence WHERE id = ?1",
                [evidence_id],
                evidence_from_row,
            )
            .optional()?;
        Ok(record)
    }

    pub fn set_evidence_retracted(&mut self, evidence_id: &str, expired_at: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE evidence SET status = 'retracted', expired_at = ?1 WHERE id = ?2",
            params![expired_at, evidence_id],
        )?;
        Ok(())
    }

    /// Crypto-shred: NULL the plaintext and delete the per-record key. The hash
    /// and signature survive, which is what makes the erasure provable.
    pub fn wipe_evidence_payload(&mut self, evidence_id: &str, now: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE evidence SET content = NULL, media_json = NULL, expired_at = COALESCE(expired_at, ?1) WHERE id = ?2",
            params![now, evidence_id],
        )?;
        self.conn.execute(
            "DELETE FROM encryption_keys WHERE evidence_id = ?1",
            [evidence_id],
        )?;
        Ok(())
    }

    pub fn delete_evidence_fts(&mut self, evidence_id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM evidence_fts WHERE id = ?1", [evidence_id])?;
        Ok(())
    }

    pub fn insert_belief(&mut self, record: &BeliefRecord) -> Result<()> {
        let metadata = record
            .metadata
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        self.conn.execute(
            "INSERT INTO beliefs
             (id, scope_id, kind, claim_key, content, content_hash, normalized_content, normalized_claim,
              integrity, standing, author_principal_id, owner_principal_id, builder_model, builder_endpoint,
              valid_at, invalid_at, recorded_at, expired_at, superseded_by, payload_hash, signature, seq, metadata_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
            params![
                record.id,
                record.scope_id,
                record.kind,
                record.claim_key,
                record.content,
                record.content_hash,
                record.normalized_content,
                record.normalized_claim,
                record.integrity,
                record.standing,
                record.author_principal_id,
                record.owner_principal_id,
                record.builder_model,
                record.builder_endpoint,
                record.valid_at,
                record.invalid_at,
                record.recorded_at,
                record.expired_at,
                record.superseded_by,
                record.payload_hash,
                record.signature,
                record.seq,
                metadata
            ],
        )?;
        self.conn.execute(
            "INSERT INTO belief_fts (id, scope_id, content) VALUES (?1, ?2, ?3)",
            params![record.id, record.scope_id, record.content],
        )?;
        Ok(())
    }

    pub fn get_belief(&self, belief_id: &str) -> Result<Option<BeliefRecord>> {
        let record = self
            .conn
            .query_row(
                "SELECT * FROM beliefs WHERE id = ?1",
                [belief_id],
                belief_from_row,
            )
            .optional()?;
        Ok(record)
    }

    pub fn update_belief_standing(
        &mut self,
        belief_id: &str,
        standing: &str,
        expired_at: Option<i64>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE beliefs SET standing = ?1, expired_at = COALESCE(?2, expired_at) WHERE id = ?3",
            params![standing, expired_at, belief_id],
        )?;
        Ok(())
    }

    pub fn delete_belief_fts(&mut self, belief_id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM belief_fts WHERE id = ?1", [belief_id])?;
        Ok(())
    }

    pub fn insert_vector(&mut self, input: &VectorInput) -> Result<()> {
        let binary = vector::words_to_bytes(&input.binary);
        let int8 = vector::int8_to_bytes(input.int8.as_deref().unwrap_or(&[]));
        let float = vector::floats_to_bytes(input.float.as_deref().unwrap_or(&[]));
        self.conn.execute(
            "INSERT OR REPLACE INTO vectors
             (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                input.owner_id,
                input.owner_type.as_str(),
                input.scope_id,
                input.embedder_id,
                input.dim,
                binary,
                int8,
                float
            ],
        )?;
        self.index.upsert(
            input.owner_type,
            &input.owner_id,
            &input.scope_id,
            &input.embedder_id,
            input.dim,
            &input.binary,
            input.int8.as_deref(),
        );
        Ok(())
    }

    pub fn delete_vector(&mut self, owner_id: &str) -> Result<bool> {
        let changes = self
            .conn
            .execute("DELETE FROM vectors WHERE owner_id = ?1", [owner_id])?;
        let evicted = self.index.remove(owner_id);
        Ok(changes > 0 || evicted)
    }

    pub fn clear_indexes(&mut self, scope_id: Option<&str>) -> Result<()> {
        match scope_id {
            Some(scope) => {
                self.conn
                    .execute("DELETE FROM evidence_fts WHERE scope_id = ?1", [scope])?;
                self.conn
                    .execute("DELETE FROM belief_fts WHERE scope_id = ?1", [scope])?;
                self.conn
                    .execute("DELETE FROM vectors WHERE scope_id = ?1", [scope])?;
                self.conn
                    .execute("DELETE FROM auto_entity_links WHERE scope_id = ?1", [scope])?;
                self.conn
                    .execute("DELETE FROM auto_entity_stats WHERE scope_id = ?1", [scope])?;
            }
            None => {
                self.conn.execute("DELETE FROM evidence_fts", [])?;
                self.conn.execute("DELETE FROM belief_fts", [])?;
                self.conn.execute("DELETE FROM vectors", [])?;
                self.conn.execute("DELETE FROM auto_entity_links", [])?;
                self.conn.execute("DELETE FROM auto_entity_stats", [])?;
            }
        }
        self.index.clear(scope_id);
        Ok(())
    }

    /// Load exact f32 vectors for a shortlist (one indexed read per id; the
    /// shortlist is bounded, so this stays `O(k)`).
    pub fn load_exact_vectors(&self, owner_ids: &[String]) -> Result<HashMap<String, Vec<f32>>> {
        let mut out = HashMap::new();
        let mut statement = self
            .conn
            .prepare("SELECT owner_id, owner_type, float FROM vectors WHERE owner_id = ?1")?;
        for owner_id in owner_ids {
            let row = statement
                .query_row([owner_id], |row| {
                    Ok((
                        row.get::<_, String>("owner_type")?,
                        row.get::<_, Vec<u8>>("float")?,
                    ))
                })
                .optional()?;
            if let Some((owner_type, bytes)) = row {
                let floats = vector::bytes_to_floats(&bytes);
                if !floats.is_empty() {
                    let owner_type = if owner_type == "belief" {
                        OwnerType::Belief
                    } else {
                        OwnerType::Evidence
                    };
                    out.insert(vector::vector_index_key(owner_type, owner_id), floats);
                }
            }
        }
        Ok(out)
    }

    /// `vectorScan` against the in-memory index, with exact stage-2 rescore
    /// loaded from SQLite for the shortlist.
    pub fn vector_scan(&self, query: &SearchQuery<'_>) -> Result<SearchResult> {
        let mut result = self.index.search(query);
        if query.exact.is_none() && !result.hits.is_empty() {
            let ids: Vec<String> = result.hits.iter().map(|hit| hit.owner_id.clone()).collect();
            let exact = self.load_exact_vectors(&ids)?;
            let query_int8 = query.query_int8.map(|values| values.to_vec());
            for hit in &mut result.hits {
                let key = vector::vector_index_key(hit.owner_type, &hit.owner_id);
                if let Some(vector) = exact.get(&key) {
                    hit.score = vector::cosine_f32(query.query_float, vector);
                } else if let (Some(query_i8), Some(stored)) =
                    (query_int8.as_deref(), self.stored_int8(&hit.owner_id)?)
                {
                    hit.score = vector::cosine_i8(query_i8, &stored);
                }
            }
            result.hits.sort_by(|a, b| {
                b.score
                    .partial_cmp(&a.score)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.owner_id.cmp(&b.owner_id))
            });
        }
        Ok(result)
    }

    fn stored_int8(&self, owner_id: &str) -> Result<Option<Vec<i8>>> {
        let bytes: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT int8 FROM vectors WHERE owner_id = ?1",
                [owner_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(bytes.map(|bytes| vector::bytes_to_int8(&bytes)))
    }

    /// Warm the in-memory index from SQLite for one `(scope, embedder)`.
    pub fn warm_index(&mut self, scope_id: &str, embedder_id: &str) -> Result<usize> {
        let mut statement = self.conn.prepare(
            "SELECT owner_id, owner_type, dim, binary, int8 FROM vectors WHERE scope_id = ?1 AND embedder_id = ?2",
        )?;
        let rows = statement.query_map(params![scope_id, embedder_id], |row| {
            Ok((
                row.get::<_, String>("owner_id")?,
                row.get::<_, String>("owner_type")?,
                row.get::<_, i64>("dim")?,
                row.get::<_, Vec<u8>>("binary")?,
                row.get::<_, Vec<u8>>("int8")?,
            ))
        })?;
        let mut loaded = 0;
        for row in rows {
            let (owner_id, owner_type, dim, binary, int8) = row?;
            let owner_type = if owner_type == "belief" {
                OwnerType::Belief
            } else {
                OwnerType::Evidence
            };
            let words = vector::bytes_to_words(&binary);
            let int8 = vector::bytes_to_int8(&int8);
            self.index.upsert(
                owner_type,
                &owner_id,
                scope_id,
                embedder_id,
                dim as u32,
                &words,
                if int8.is_empty() { None } else { Some(&int8) },
            );
            loaded += 1;
        }
        Ok(loaded)
    }

    // ------------------------------------------------------------------
    // recall (lexical arm only in the scaffold)
    // ------------------------------------------------------------------

    /// Lexical recall over the two FTS5 tables. BM25 numbers are engine-defined;
    /// hit ids are the contract. Tombstoned ids are filtered out.
    pub fn recall(&self, scope_id: &str, query: &str, limit: usize) -> Result<Vec<RecallHit>> {
        if query.trim().is_empty() {
            return Err(CortexError::reason(
                ReasonCode::InvalidArgument,
                "recall: query is required",
            ));
        }
        let match_query = format!("\"{}\"", query.trim().replace('"', "\"\""));
        let limit = limit.max(1) as i64;
        let mut hits: Vec<RecallHit> = Vec::new();
        for (table, item_type) in [("evidence_fts", "evidence"), ("belief_fts", "belief")] {
            let sql = format!(
                "SELECT id, bm25({table}) AS score FROM {table} WHERE {table} MATCH ?1 AND scope_id = ?2 ORDER BY score ASC LIMIT ?3"
            );
            let mut statement = self.conn.prepare(&sql)?;
            let rows = statement.query_map(params![match_query, scope_id, limit], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
            })?;
            for row in rows {
                let (id, bm25) = row?;
                if self.is_tombstoned(scope_id, &id)? {
                    continue;
                }
                hits.push(RecallHit {
                    item_type: item_type.to_string(),
                    item_id: id,
                    score: -bm25,
                });
            }
        }
        hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.item_id.cmp(&b.item_id))
        });
        hits.truncate(limit as usize);
        Ok(hits)
    }

    pub fn is_tombstoned(&self, scope_id: &str, target_id: &str) -> Result<bool> {
        let count: i64 = self.conn.query_row(
            "SELECT COUNT(1) FROM tombstones WHERE scope_id = ?1 AND target_id = ?2",
            params![scope_id, target_id],
            |row| row.get(0),
        )?;
        Ok(count > 0)
    }

    /// Scope counters for `cortex_graph {mode:"stats"}`.
    pub fn scope_stats(&self, scope_id: &str) -> Result<serde_json::Value> {
        let mut stats = serde_json::Map::new();
        for table in [
            "evidence",
            "beliefs",
            "tombstones",
            "derivations",
            "vectors",
            "entities",
            "entity_links",
            "relations",
            "auto_entity_links",
            "work_orders",
            "watches",
        ] {
            let sql = format!("SELECT COUNT(1) FROM {table} WHERE scope_id = ?1");
            let count: i64 = self.conn.query_row(&sql, [scope_id], |row| row.get(0))?;
            stats.insert(table.to_string(), json!(count));
        }
        let audit: i64 = self.conn.query_row(
            "SELECT COUNT(1) FROM audit_log WHERE scope_id = ?1",
            [scope_id],
            |row| row.get(0),
        )?;
        stats.insert("audit_log".to_string(), json!(audit));
        let index = self.index.stats();
        stats.insert(
            "vectorIndex".to_string(),
            json!({
                "partitions": index.partitions,
                "vectors": index.vectors,
                "binaryBytes": index.binary_bytes,
            }),
        );
        Ok(serde_json::Value::Object(stats))
    }

    // ------------------------------------------------------------------
    // derivations
    // ------------------------------------------------------------------

    pub fn insert_derivation(&mut self, edge: &DerivationEdge) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO derivations
             (child_id, parent_type, parent_id, edge_strength, scope_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                edge.child_id,
                edge.parent_type,
                edge.parent_id,
                edge.edge_strength,
                edge.scope_id,
                edge.created_at
            ],
        )?;
        Ok(())
    }

    pub fn delete_derivations_by_child(&mut self, child_id: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM derivations WHERE child_id = ?1", [child_id])?;
        Ok(())
    }

    // ------------------------------------------------------------------
    // coordination
    // ------------------------------------------------------------------

    pub fn insert_work_order(
        &mut self,
        scope_id: &str,
        kind: &str,
        operation: serde_json::Value,
        created_by: &str,
    ) -> Result<String> {
        self.ensure_work_store_compatible()?;
        let now = self.now();
        let id = format!(
            "wo_{}",
            &sha256_hex_str(&format!("{}:{}:{}:{}", scope_id, kind, created_by, now))[..24]
        );
        self.conn.execute(
            "INSERT INTO work_orders
             (id, scope_id, kind, operation_json, status, created_by, created_at, lease_owner, lease_expires_at, result_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'open', ?5, ?6, NULL, NULL, NULL, ?6)",
            params![id, scope_id, kind, canonicalize(&operation)?, created_by, now],
        )?;
        Ok(id)
    }

    pub fn try_claim_work_order(
        &mut self,
        work_order_id: &str,
        scope_id: &str,
        lease_owner: &str,
        lease_expires_at: i64,
    ) -> Result<bool> {
        self.ensure_work_store_compatible()?;
        let now = self.now();
        let changes = self.conn.execute(
            "UPDATE work_orders
             SET status = 'claimed', lease_owner = ?1, lease_expires_at = ?2, updated_at = ?3
             WHERE id = ?4 AND scope_id = ?5 AND status = 'open'
               AND (lease_expires_at IS NULL OR lease_expires_at <= ?3)",
            params![lease_owner, lease_expires_at, now, work_order_id, scope_id],
        )?;
        Ok(changes == 1)
    }

    pub fn update_work_order_status(
        &mut self,
        work_order_id: &str,
        scope_id: &str,
        status: &str,
        result: Option<serde_json::Value>,
    ) -> Result<()> {
        self.ensure_work_store_compatible()?;
        let now = self.now();
        let result_json = result.as_ref().map(serde_json::to_string).transpose()?;
        let changes = self.conn.execute(
            "UPDATE work_orders SET status = ?1, result_json = ?2, updated_at = ?3
             WHERE id = ?4 AND scope_id = ?5",
            params![status, result_json, now, work_order_id, scope_id],
        )?;
        if changes == 0 {
            return Err(CortexError::reason(
                ReasonCode::NotFound,
                format!("work order {work_order_id} does not exist in scope {scope_id}"),
            ));
        }
        Ok(())
    }

    pub fn list_work_orders(&self, scope_id: &str) -> Result<Vec<serde_json::Value>> {
        let mut statement = self.conn.prepare(
            "SELECT id, kind, status, operation_json, created_by, created_at FROM work_orders WHERE scope_id = ?1 ORDER BY created_at ASC, id ASC",
        )?;
        let rows = statement.query_map([scope_id], |row| {
            Ok(json!({
                "workOrderId": row.get::<_, String>(0)?,
                "kind": row.get::<_, String>(1)?,
                "status": row.get::<_, String>(2)?,
                "operation": serde_json::from_str::<serde_json::Value>(&row.get::<_, String>(3)?).unwrap_or(serde_json::Value::Null),
                "createdBy": row.get::<_, String>(4)?,
                "createdAt": row.get::<_, i64>(5)?,
            }))
        })?;
        let mut orders = Vec::new();
        for row in rows {
            orders.push(row?);
        }
        Ok(orders)
    }

    pub fn insert_watch(
        &mut self,
        watch_id: &str,
        scope_id: &str,
        query: &str,
        created_by: &str,
    ) -> Result<()> {
        let now = self.now();
        self.conn.execute(
            "INSERT INTO watches (id, scope_id, query, active, created_by, created_at, last_seen_seq)
             VALUES (?1, ?2, ?3, 1, ?4, ?5, 0)",
            params![watch_id, scope_id, query, created_by, now],
        )?;
        Ok(())
    }

    pub fn list_watches(&self, scope_id: &str) -> Result<Vec<serde_json::Value>> {
        let mut statement = self.conn.prepare(
            "SELECT id, query, active, created_by, created_at, last_seen_seq FROM watches WHERE scope_id = ?1 ORDER BY created_at ASC, id ASC",
        )?;
        let rows = statement.query_map([scope_id], |row| {
            Ok(json!({
                "watchId": row.get::<_, String>(0)?,
                "query": row.get::<_, String>(1)?,
                "active": row.get::<_, i64>(2)? != 0,
                "createdBy": row.get::<_, String>(3)?,
                "createdAt": row.get::<_, i64>(4)?,
                "lastSeenSeq": row.get::<_, i64>(5)?,
            }))
        })?;
        let mut watches = Vec::new();
        for row in rows {
            watches.push(row?);
        }
        Ok(watches)
    }

    // ------------------------------------------------------------------
    // forget: barrier-first MemoRepair cascade
    // ------------------------------------------------------------------

    /// `forget(target, signer)` in the normative order of doc 02 §7.2:
    /// tombstone → withdraw barrier → compute survival → rebuild → republish
    /// (predecessor-closed) → summary work order → content-free audit entry.
    pub fn forget(
        &mut self,
        signer: &PrincipalKeypair,
        request: ForgetRequest,
    ) -> Result<ForgetReport> {
        let report = self.with_tx(|conn, now| forget_conn(conn, signer, &request, now))?;
        let now = self.now();
        let mut touched: Vec<String> = report.withdrawn.clone();
        if let Some(target) = request.target_id.clone() {
            touched.push(target);
        }
        touched.sort();
        touched.dedup();
        for id in touched {
            if conn_has_evidence(self.conn(), &id)? {
                if request.crypto_shred {
                    self.wipe_evidence_payload(&id, now)?;
                }
                self.delete_evidence_fts(&id)?;
            }
            self.delete_vector(&id)?;
        }
        Ok(report)
    }
}

fn conn_has_evidence(conn: &Connection, evidence_id: &str) -> Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(1) FROM evidence WHERE id = ?1",
        [evidence_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

fn principal_from_row(row: &Row<'_>) -> rusqlite::Result<PrincipalRecord> {
    Ok(PrincipalRecord {
        principal_id: row.get("principal_id")?,
        kind: row.get("kind")?,
        public_key_pem: row.get("public_key_pem")?,
        private_key_pem: row.get("private_key_pem")?,
        key_id: row.get("key_id")?,
        machine_id: row.get("machine_id")?,
        owner_principal_id: row.get("owner_principal_id")?,
        created_at: row.get("created_at")?,
    })
}

fn evidence_from_row(row: &Row<'_>) -> rusqlite::Result<EvidenceRecord> {
    let metadata_json: Option<String> = row.get("metadata_json")?;
    let media_json: Option<String> = row.get("media_json")?;
    Ok(EvidenceRecord {
        id: row.get("id")?,
        scope_id: row.get("scope_id")?,
        content_hash: row.get("content_hash")?,
        content: row.get("content")?,
        source_uri: row.get("source_uri")?,
        source_class: row.get("source_class")?,
        recorded_by: row.get("recorded_by")?,
        asserted_by: row.get("asserted_by")?,
        retrieved_at: row.get("retrieved_at")?,
        valid_at: row.get("valid_at")?,
        recorded_at: row.get("recorded_at")?,
        expired_at: row.get("expired_at")?,
        status: row.get("status")?,
        integrity: row.get("integrity")?,
        embedder_id: row.get("embedder_id")?,
        dim: row.get("dim")?,
        crypto_shred: row.get::<_, i64>("crypto_shred")? != 0,
        key_id: row.get("key_id")?,
        signature: row.get("signature")?,
        seq: row.get("seq")?,
        metadata: parse_optional_json(metadata_json)?,
        media: parse_optional_json(media_json)?,
    })
}

fn belief_from_row(row: &Row<'_>) -> rusqlite::Result<BeliefRecord> {
    let metadata_json: Option<String> = row.get("metadata_json")?;
    Ok(BeliefRecord {
        id: row.get("id")?,
        scope_id: row.get("scope_id")?,
        kind: row.get("kind")?,
        claim_key: row.get("claim_key")?,
        content: row.get("content")?,
        content_hash: row.get("content_hash")?,
        normalized_content: row.get("normalized_content")?,
        normalized_claim: row.get("normalized_claim")?,
        integrity: row.get("integrity")?,
        standing: row.get("standing")?,
        author_principal_id: row.get("author_principal_id")?,
        owner_principal_id: row.get("owner_principal_id")?,
        builder_model: row.get("builder_model")?,
        builder_endpoint: row.get("builder_endpoint")?,
        valid_at: row.get("valid_at")?,
        invalid_at: row.get("invalid_at")?,
        recorded_at: row.get("recorded_at")?,
        expired_at: row.get("expired_at")?,
        superseded_by: row.get("superseded_by")?,
        payload_hash: row.get("payload_hash")?,
        signature: row.get("signature")?,
        seq: row.get("seq")?,
        metadata: parse_optional_json(metadata_json)?,
    })
}

fn tombstone_from_row(row: &Row<'_>) -> rusqlite::Result<TombstoneRecord> {
    Ok(TombstoneRecord {
        id: row.get("id")?,
        scope_id: row.get("scope_id")?,
        value_hash: row.get("value_hash")?,
        target_id: row.get("target_id")?,
        reason: row.get("reason")?,
        signed_by: row.get("signed_by")?,
        signature: row.get("signature")?,
        created_at: row.get("created_at")?,
        seq: row.get("seq")?,
    })
}

/// Public wrapper over [`audit_from_row`] for the engine façade.
pub fn audit_from_row_public(row: &Row<'_>) -> rusqlite::Result<AuditEntry> {
    audit_from_row(row)
}

fn audit_from_row(row: &Row<'_>) -> rusqlite::Result<AuditEntry> {
    let metadata_json: Option<String> = row.get("metadata_json")?;
    Ok(AuditEntry {
        seq: row.get("seq")?,
        scope_id: row.get("scope_id")?,
        entry_type: row.get("entry_type")?,
        target_id: row.get("target_id")?,
        payload_hash: row.get("payload_hash")?,
        prev_hash: row.get("prev_hash")?,
        entry_hash: row.get("entry_hash")?,
        signature: row.get("signature")?,
        signed_by: row.get("signed_by")?,
        created_at: row.get("created_at")?,
        metadata: parse_optional_json(metadata_json)?,
    })
}

fn parse_optional_json(value: Option<String>) -> rusqlite::Result<Option<serde_json::Value>> {
    match value {
        None => Ok(None),
        Some(text) => serde_json::from_str(&text).map(Some).map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(err))
        }),
    }
}

// ---------------------------------------------------------------------------
// Transactional helpers (take &Connection so the gateway stays borrow-checkable)
// ---------------------------------------------------------------------------

fn append_audit_conn(
    conn: &Connection,
    signer: &PrincipalKeypair,
    input: AuditInput,
    now: i64,
) -> Result<AuditEntry> {
    let previous: Option<(i64, String)> = conn
        .query_row(
            "SELECT seq, entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let prev_hash = previous
        .as_ref()
        .map(|(_, hash)| hash.clone())
        .unwrap_or_else(|| ZERO_HASH.to_string());
    let next_seq = previous.as_ref().map(|(seq, _)| seq + 1).unwrap_or(1);
    let created_at = input.created_at.unwrap_or(now);
    let body = json!({
        "seq": next_seq,
        "scopeId": &input.scope_id,
        "entryType": &input.entry_type,
        "targetId": &input.target_id,
        "payloadHash": &input.payload_hash,
        "prevHash": &prev_hash,
        "signedBy": &signer.principal_id,
        "createdAt": created_at,
    });
    let entry_hash = sha256_hex_str(&canonicalize(&body)?);
    let signature = sign_payload(entry_hash.as_bytes(), &signer.private_key_pem)?;
    let metadata_json = input
        .metadata
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    conn.execute(
        "INSERT INTO audit_log
         (scope_id, entry_type, target_id, payload_hash, prev_hash, entry_hash, signature, signed_by, created_at, metadata_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            input.scope_id,
            input.entry_type,
            input.target_id,
            input.payload_hash,
            prev_hash,
            entry_hash,
            signature,
            signer.principal_id,
            created_at,
            metadata_json
        ],
    )?;
    Ok(AuditEntry {
        seq: next_seq,
        scope_id: input.scope_id,
        entry_type: input.entry_type,
        target_id: input.target_id,
        payload_hash: input.payload_hash,
        prev_hash,
        entry_hash,
        signature,
        signed_by: signer.principal_id.clone(),
        created_at,
        metadata: input.metadata,
    })
}

fn insert_tombstone_conn(
    conn: &Connection,
    signer: &PrincipalKeypair,
    input: TombstoneInput,
    now: i64,
) -> Result<TombstoneRecord> {
    let created_at = input.created_at.unwrap_or(now);
    let value_hash = input.value_hash.clone().unwrap_or_else(|| {
        normalize_value_key(
            input
                .value_text
                .as_deref()
                .or(input.target_id.as_deref())
                .unwrap_or(""),
        )
    });
    let existing: Option<(i64, String)> = conn
        .query_row(
            "SELECT seq, id FROM tombstones WHERE scope_id = ?1 AND value_hash = ?2",
            params![input.scope_id, value_hash],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let max_seq: Option<i64> = conn
        .query_row(
            "SELECT MAX(seq) AS seq FROM tombstones WHERE scope_id = ?1",
            [input.scope_id.as_str()],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let requested_seq = max_seq.unwrap_or(0) + 1;
    let seq = match &existing {
        Some((existing_seq, _)) => (existing_seq + 1).max(requested_seq),
        None => requested_seq,
    };
    let id = match &existing {
        Some((_, existing_id)) => existing_id.clone(),
        None => format!(
            "ts_{}",
            &sha256_hex_str(&format!("{}:{}:{}", input.scope_id, value_hash, seq))[..24]
        ),
    };
    let body = json!({
        "id": &id,
        "scopeId": &input.scope_id,
        "valueHash": &value_hash,
        "targetId": &input.target_id,
        "reason": &input.reason,
        "signedBy": &signer.principal_id,
        "createdAt": created_at,
        "seq": seq,
    });
    let signature = sign_payload(canonicalize(&body)?.as_bytes(), &signer.private_key_pem)?;
    conn.execute(
        "INSERT INTO tombstones (id, scope_id, value_hash, target_id, reason, signed_by, signature, created_at, seq)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(scope_id, value_hash) DO UPDATE SET
           target_id = excluded.target_id,
           reason = excluded.reason,
           signed_by = excluded.signed_by,
           signature = excluded.signature,
           created_at = excluded.created_at,
           seq = excluded.seq",
        params![
            id,
            input.scope_id,
            value_hash,
            input.target_id,
            input.reason,
            signer.principal_id,
            signature,
            created_at,
            seq
        ],
    )?;
    Ok(TombstoneRecord {
        id,
        scope_id: input.scope_id,
        value_hash,
        target_id: input.target_id,
        reason: input.reason,
        signed_by: signer.principal_id.clone(),
        signature,
        created_at,
        seq,
    })
}

fn forget_conn(
    conn: &Connection,
    signer: &PrincipalKeypair,
    request: &ForgetRequest,
    now: i64,
) -> Result<ForgetReport> {
    let value_hash = request.value_hash.clone().unwrap_or_else(|| {
        normalize_value_key(
            request
                .value_text
                .as_deref()
                .or(request.target_id.as_deref())
                .unwrap_or(""),
        )
    });

    // Step 0: tombstone precedence.
    let tombstone = insert_tombstone_conn(
        conn,
        signer,
        TombstoneInput {
            scope_id: request.scope_id.clone(),
            value_text: request.value_text.clone(),
            value_hash: Some(value_hash.clone()),
            target_id: request.target_id.clone(),
            reason: request.reason.clone(),
            created_at: Some(now),
        },
        now,
    )?;

    let mut withdrawn: Vec<String> = Vec::new();
    let mut previous_standing: HashMap<String, String> = HashMap::new();

    // Step 1: WITHDRAW barrier for the target and its strict closure.
    if let Some(target) = request.target_id.as_deref() {
        if withdraw_node(conn, &request.scope_id, target, now, &mut previous_standing)? {
            withdrawn.push(target.to_string());
        }
    }
    let mut frontier: Vec<String> = request.target_id.iter().cloned().collect();
    let mut seen: HashSet<String> = frontier.iter().cloned().collect();
    while let Some(parent) = frontier.pop() {
        let children = children_of(conn, &request.scope_id, &parent)?;
        for child in children {
            if !seen.insert(child.clone()) {
                continue;
            }
            if withdraw_node(conn, &request.scope_id, &child, now, &mut previous_standing)? {
                withdrawn.push(child.clone());
            }
            frontier.push(child);
        }
    }
    withdrawn.sort();
    withdrawn.dedup();

    // Step 2: COMPUTE surviving support (strict parents active?).
    let mut surviving: Vec<String> = Vec::new();
    let mut retracted: Vec<String> = Vec::new();
    for child in &withdrawn {
        if !previous_standing.contains_key(child) {
            // Evidence (or an unknown node) is not rebuilt from support.
            continue;
        }
        if survives(conn, &request.scope_id, child)? {
            surviving.push(child.clone());
        } else {
            retracted.push(child.clone());
        }
    }

    // Step 3: REBUILD nodes with surviving independent support.
    for belief_id in &surviving {
        if let Some(standing) = previous_standing.get(belief_id) {
            conn.execute(
                "UPDATE beliefs SET standing = ?1, expired_at = NULL WHERE id = ?2",
                params![standing, belief_id],
            )?;
        }
    }

    // Step 4: REPUBLISH predecessor-closed, in deterministic id order.
    let republished = republish_predecessor_closed(conn, &request.scope_id, &surviving, now)?;

    // Step 5: summaries that lost support are withdrawn immediately.
    let surviving_evidence = strict_evidence_parents(conn, &request.scope_id, &withdrawn)?;
    let work_order_id = if surviving_evidence.is_empty() {
        None
    } else {
        Some(insert_rebuild_summary(
            conn,
            &request.scope_id,
            &surviving_evidence,
            &signer.principal_id,
            now,
        )?)
    };

    // Step 6: content-free audit entry.
    let payload_hash = sha256_hex_str(&canonicalize(&json!({
        "targetId": &request.target_id,
        "valueHash": &value_hash,
        "reason": &request.reason,
    }))?);
    append_audit_conn(
        conn,
        signer,
        AuditInput {
            scope_id: request.scope_id.clone(),
            entry_type: if request.crypto_shred {
                "evidence.shred".to_string()
            } else {
                "belief.retract".to_string()
            },
            target_id: request.target_id.clone(),
            payload_hash,
            metadata: Some(json!({
                "withdrawn": &withdrawn,
                "republished": &republished,
                "retracted": &retracted,
            })),
            created_at: Some(now),
        },
        now,
    )?;

    Ok(ForgetReport {
        scope_id: request.scope_id.clone(),
        value_hash,
        tombstone_id: tombstone.id,
        tombstone_seq: tombstone.seq,
        withdrawn,
        republished,
        surviving_evidence,
        work_order_id,
    })
}

fn withdraw_node(
    conn: &Connection,
    scope_id: &str,
    node_id: &str,
    now: i64,
    previous_standing: &mut HashMap<String, String>,
) -> Result<bool> {
    let belief: Option<String> = conn
        .query_row(
            "SELECT standing FROM beliefs WHERE id = ?1 AND scope_id = ?2",
            params![node_id, scope_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(standing) = belief {
        if Standing::parse(&standing)
            .map(Standing::is_live)
            .unwrap_or(false)
        {
            previous_standing.insert(node_id.to_string(), standing);
        }
        conn.execute(
            "UPDATE beliefs SET standing = 'withdrawn', expired_at = COALESCE(expired_at, ?1) WHERE id = ?2",
            params![now, node_id],
        )?;
        conn.execute("DELETE FROM belief_fts WHERE id = ?1", [node_id])?;
        conn.execute("DELETE FROM vectors WHERE owner_id = ?1", [node_id])?;
        conn.execute(
            "DELETE FROM entity_links WHERE scope_id = ?1 AND subject_id = ?2",
            params![scope_id, node_id],
        )?;
        return Ok(true);
    }

    let evidence: Option<String> = conn
        .query_row(
            "SELECT status FROM evidence WHERE id = ?1 AND scope_id = ?2",
            params![node_id, scope_id],
            |row| row.get(0),
        )
        .optional()?;
    if evidence.is_some() {
        conn.execute(
            "UPDATE evidence SET status = 'retracted', expired_at = COALESCE(expired_at, ?1) WHERE id = ?2",
            params![now, node_id],
        )?;
        conn.execute("DELETE FROM evidence_fts WHERE id = ?1", [node_id])?;
        conn.execute("DELETE FROM vectors WHERE owner_id = ?1", [node_id])?;
        conn.execute(
            "DELETE FROM entity_links WHERE scope_id = ?1 AND subject_id = ?2",
            params![scope_id, node_id],
        )?;
        return Ok(true);
    }
    Ok(false)
}

fn children_of(conn: &Connection, scope_id: &str, parent_id: &str) -> Result<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT child_id FROM derivations WHERE scope_id = ?1 AND parent_id = ?2 ORDER BY child_id ASC",
    )?;
    let rows = statement.query_map(params![scope_id, parent_id], |row| row.get::<_, String>(0))?;
    let mut children = Vec::new();
    for row in rows {
        children.push(row?);
    }
    Ok(children)
}

fn strict_parents(
    conn: &Connection,
    scope_id: &str,
    child_id: &str,
) -> Result<Vec<(String, String)>> {
    let mut statement = conn.prepare(
        "SELECT parent_type, parent_id FROM derivations
         WHERE scope_id = ?1 AND child_id = ?2 AND edge_strength = 'strict'
         ORDER BY parent_type ASC, parent_id ASC",
    )?;
    let rows = statement.query_map(params![scope_id, child_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut parents = Vec::new();
    for row in rows {
        parents.push(row?);
    }
    Ok(parents)
}

fn parent_active(
    conn: &Connection,
    scope_id: &str,
    parent_type: &str,
    parent_id: &str,
) -> Result<bool> {
    match parent_type {
        "belief" => {
            let standing: Option<String> = conn
                .query_row(
                    "SELECT standing FROM beliefs WHERE id = ?1 AND scope_id = ?2",
                    params![parent_id, scope_id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(standing
                .as_deref()
                .and_then(Standing::parse)
                .map(Standing::is_live)
                .unwrap_or(false))
        }
        "evidence" => {
            let status: Option<String> = conn
                .query_row(
                    "SELECT status FROM evidence WHERE id = ?1 AND scope_id = ?2",
                    params![parent_id, scope_id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(status.as_deref() == Some("active"))
        }
        // A summary/community parent is never a support path.
        _ => Ok(false),
    }
}

fn survives(conn: &Connection, scope_id: &str, belief_id: &str) -> Result<bool> {
    let parents = strict_parents(conn, scope_id, belief_id)?;
    for (parent_type, parent_id) in parents {
        if !parent_active(conn, scope_id, &parent_type, &parent_id)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn republish_predecessor_closed(
    conn: &Connection,
    scope_id: &str,
    surviving: &[String],
    now: i64,
) -> Result<Vec<String>> {
    let mut remaining: BTreeSet<String> = surviving.iter().cloned().collect();
    let mut republished: Vec<String> = Vec::new();
    loop {
        let mut progressed = false;
        let candidates: Vec<String> = remaining.iter().cloned().collect();
        for belief_id in candidates {
            let parents = strict_parents(conn, scope_id, &belief_id)?;
            let closed = parents.iter().all(|(parent_type, parent_id)| {
                if parent_type == "belief" && remaining.contains(parent_id) {
                    return republished.contains(parent_id);
                }
                parent_active(conn, scope_id, parent_type, parent_id).unwrap_or(false)
            });
            if !closed {
                continue;
            }
            let standing: Option<String> = conn
                .query_row(
                    "SELECT standing FROM beliefs WHERE id = ?1",
                    [belief_id.as_str()],
                    |row| row.get(0),
                )
                .optional()?;
            let standing = standing.unwrap_or_else(|| Standing::Proposed.as_str().to_string());
            // Restore to a recallable standing; a predecessor-closed node that
            // was `proposed` stays `proposed`.
            let restored = if standing == "withdrawn" || standing == "retracted" {
                Standing::Proposed.as_str().to_string()
            } else {
                standing
            };
            conn.execute(
                "UPDATE beliefs SET standing = ?1, expired_at = NULL WHERE id = ?2",
                params![restored, belief_id],
            )?;
            remaining.remove(&belief_id);
            republished.push(belief_id);
            progressed = true;
        }
        if !progressed {
            break;
        }
    }
    // Predecessor closure failed: retract rather than serve a stale node.
    for belief_id in remaining {
        conn.execute(
            "UPDATE beliefs SET standing = 'retracted', expired_at = ?1 WHERE id = ?2",
            params![now, belief_id],
        )?;
    }
    republished.sort();
    Ok(republished)
}

fn strict_evidence_parents(
    conn: &Connection,
    scope_id: &str,
    withdrawn: &[String],
) -> Result<Vec<String>> {
    let mut evidence: BTreeSet<String> = BTreeSet::new();
    for child in withdrawn {
        for (parent_type, parent_id) in strict_parents(conn, scope_id, child)? {
            if parent_type == "evidence" && parent_active(conn, scope_id, "evidence", &parent_id)? {
                evidence.insert(parent_id);
            }
        }
    }
    Ok(evidence.into_iter().collect())
}

fn insert_rebuild_summary(
    conn: &Connection,
    scope_id: &str,
    evidence_ids: &[String],
    created_by: &str,
    now: i64,
) -> Result<String> {
    let id = format!(
        "wo_{}",
        &sha256_hex_str(&format!(
            "{}:rebuild_summary:{}:{}",
            scope_id, created_by, now
        ))[..24]
    );
    let operation = canonicalize(&json!({
        "kind": "rebuild_summary",
        "scopeId": scope_id,
        "cites": evidence_ids,
    }))?;
    conn.execute(
        "INSERT INTO work_orders
         (id, scope_id, kind, operation_json, status, created_by, created_at, lease_owner, lease_expires_at, result_json, updated_at)
         VALUES (?1, ?2, 'rebuild_summary', ?3, 'open', ?4, ?5, NULL, NULL, NULL, ?5)",
        params![id, scope_id, operation, created_by, now],
    )?;
    Ok(id)
}

// ---------------------------------------------------------------------------
// Signed replica sync, decryption and content-free verification
// ---------------------------------------------------------------------------

/// The canonical bytes an evidence record's signature covers. Shared by the
/// writer, `verifyAuditChain` and `importSyncBundle`, so a record signed in
/// either engine verifies in the other.
pub fn evidence_signature_body(record: &EvidenceRecord) -> serde_json::Value {
    let mut body = json!({
        "id": &record.id,
        "scopeId": &record.scope_id,
        "contentHash": &record.content_hash,
        "sourceUri": &record.source_uri,
        "sourceClass": &record.source_class,
        "recordedBy": &record.recorded_by,
        "assertedBy": &record.asserted_by,
        "retrievedAt": record.retrieved_at,
        "validAt": &record.valid_at,
        "recordedAt": record.recorded_at,
        "integrity": &record.integrity,
        "embedderId": &record.embedder_id,
        "dim": record.dim,
        "cryptoShred": record.crypto_shred,
        "media": &record.media,
    });
    if let Some(object) = body.as_object_mut() {
        if object.get("media") == Some(&serde_json::Value::Null) {
            object.remove("media");
        }
    }
    body
}

/// One tombstone's canonical signing body.
pub fn tombstone_signature_body(record: &TombstoneRecord) -> serde_json::Value {
    json!({
        "id": &record.id,
        "scopeId": &record.scope_id,
        "valueHash": &record.value_hash,
        "targetId": &record.target_id,
        "reason": &record.reason,
        "signedBy": &record.signed_by,
        "createdAt": record.created_at,
        "seq": record.seq,
    })
}

impl WriteGateway {
    /// Decrypt the plaintext of an evidence row, or `None` when the record was
    /// crypto-shredded (its key is gone). Mirrors `evidenceFromRow` in TS.
    pub fn decrypt_evidence_content(&self, record: &EvidenceRecord) -> Result<Option<String>> {
        if let Some(content) = &record.content {
            return Ok(Some(content.clone()));
        }
        if !record.crypto_shred {
            return Ok(None);
        }
        let row: Option<(String, String, String, String)> = self
            .conn
            .query_row(
                "SELECT key_hex, ciphertext_b64, iv_b64, tag_b64 FROM encryption_keys WHERE evidence_id = ?1",
                [record.id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let Some((key_hex, ciphertext_b64, iv_b64, tag_b64)) = row else {
            return Ok(None);
        };
        let text = crypto::decrypt_text(&crypto::DecryptInput {
            ciphertext_b64,
            iv_b64,
            tag_b64,
            key_hex,
        })?;
        let parsed: serde_json::Value = serde_json::from_str(&text)?;
        Ok(parsed
            .get("content")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string))
    }

    /// Signed export of one scope. Same field set as `exportSyncBundle` in
    /// `packages/core/src/engine.ts`.
    pub fn export_sync_bundle(
        &self,
        scope_id: &str,
        since_seq: i64,
        signer: Option<&PrincipalKeypair>,
    ) -> Result<serde_json::Value> {
        let mut evidence = Vec::new();
        {
            let mut statement = self.conn.prepare(
                "SELECT * FROM evidence WHERE scope_id = ?1 AND seq > ?2 ORDER BY seq ASC",
            )?;
            let rows = statement.query_map(params![scope_id, since_seq], evidence_from_row)?;
            for row in rows {
                let mut record = row?;
                record.content = self.decrypt_evidence_content(&record)?;
                evidence.push(serde_json::to_value(record)?);
            }
        }
        let mut beliefs = Vec::new();
        {
            let mut statement = self.conn.prepare(
                "SELECT * FROM beliefs WHERE scope_id = ?1 AND seq > ?2 ORDER BY seq ASC",
            )?;
            let rows = statement.query_map(params![scope_id, since_seq], belief_from_row)?;
            for row in rows {
                beliefs.push(serde_json::to_value(row?)?);
            }
        }
        let derivations = query_rows(
            &self.conn,
            "SELECT child_id, parent_type, parent_id, edge_strength, scope_id, created_at FROM derivations WHERE scope_id = ?1",
            scope_id,
        )?
        .into_iter()
        .map(|row| {
            json!({
                "childId": row[0], "parentType": row[1], "parentId": row[2],
                "edgeStrength": row[3], "scopeId": row[4], "createdAt": row[5],
            })
        })
        .collect::<Vec<_>>();
        let entities = query_rows(
            &self.conn,
            "SELECT id, name, normalized_name, kind, created_at, created_by FROM entities WHERE scope_id = ?1",
            scope_id,
        )?
        .into_iter()
        .map(|row| {
            json!({
                "id": row[0], "scopeId": scope_id, "name": row[1], "normalizedName": row[2],
                "kind": row[3], "createdAt": row[4], "createdBy": row[5],
            })
        })
        .collect::<Vec<_>>();
        let entity_links = query_rows(
            &self.conn,
            "SELECT id, subject_type, subject_id, entity_id, relation, created_at FROM entity_links WHERE scope_id = ?1",
            scope_id,
        )?
        .into_iter()
        .map(|row| {
            json!({
                "id": row[0], "scopeId": scope_id, "subjectType": row[1],
                "subjectId": row[2], "entityId": row[3], "relation": row[4],
                "createdAt": row[5],
            })
        })
        .collect::<Vec<_>>();
        let relations = query_rows(
            &self.conn,
            "SELECT id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at FROM relations WHERE scope_id = ?1",
            scope_id,
        )?
        .into_iter()
        .map(|row| {
            json!({
                "id": row[0], "scopeId": scope_id, "fromEntityId": row[1], "toEntityId": row[2],
                "predicate": row[3], "beliefId": row[4], "weight": row[5],
                "createdAt": row[6],
            })
        })
        .collect::<Vec<_>>();
        let tombstones: Vec<serde_json::Value> = self
            .list_tombstones(scope_id)?
            .into_iter()
            .map(|record| serde_json::to_value(record).unwrap_or(serde_json::Value::Null))
            .collect();
        let mut bundle = json!({
            "scopeId": scope_id,
            "sinceSeq": since_seq,
            "exportedAt": self.now(),
            "evidence": evidence,
            "beliefs": beliefs,
            "derivations": derivations,
            "entities": entities,
            "entityLinks": entity_links,
            "relations": relations,
            "tombstones": tombstones,
        });
        if let Some(signer) = signer {
            bundle["exportedBy"] = json!(signer.principal_id);
            let body = bundle.clone();
            bundle["signature"] = json!(sign_payload(
                canonicalize(&body)?.as_bytes(),
                &signer.private_key_pem
            )?);
        }
        Ok(bundle)
    }

    /// Import a signed sync bundle with monotonic tombstone precedence: a
    /// tombstone first retracts every local copy that carries the value, then
    /// new records are admitted only if they are not tombstoned. Deletion
    /// therefore follows shared copies and can never be undone by re-import.
    pub fn import_sync_bundle(
        &mut self,
        bundle: &serde_json::Value,
        signer: Option<&PrincipalKeypair>,
    ) -> Result<serde_json::Value> {
        let scope_id = bundle
            .get("scopeId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                CortexError::reason(ReasonCode::SyncInvalidBundle, "bundle.scopeId is required")
            })?
            .to_string();
        let now = self.now();
        if self.get_scope(&scope_id)?.is_none() {
            self.insert_scope(&ScopeRecord {
                id: scope_id.clone(),
                name: scope_id.clone(),
                kind: "private".to_string(),
                policy: json!({"compliance": false, "residency": "any"}),
                created_at: now,
                created_by: signer
                    .map(|kp| kp.principal_id.clone())
                    .unwrap_or_else(|| "pr_sync".to_string()),
            })?;
        }

        let mut signature_valid = true;
        if let Some(signature) = bundle.get("signature").and_then(serde_json::Value::as_str) {
            let exported_by = bundle
                .get("exportedBy")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            match self.get_principal(exported_by)? {
                Some(principal) => {
                    let mut body = bundle.clone();
                    if let Some(object) = body.as_object_mut() {
                        object.remove("signature");
                    }
                    if !crypto::verify_signature(
                        canonicalize(&body)?.as_bytes(),
                        signature,
                        &principal.public_key_pem,
                    ) {
                        return Err(CortexError::reason(
                            ReasonCode::SyncInvalidSignature,
                            "bundle signature is invalid",
                        ));
                    }
                }
                None => signature_valid = false,
            }
        }

        let mut result = json!({
            "scopeId": scope_id,
            "evidenceImported": 0,
            "beliefsImported": 0,
            "derivationsImported": 0,
            "entitiesImported": 0,
            "relationsImported": 0,
            "tombstonesImported": 0,
            "tombstoneBlocked": 0,
            "evidenceRetractedByTombstone": [],
            "skipped": 0,
            "signatureValid": signature_valid,
        });

        // 1. Tombstones first, monotonic seq precedence.
        for raw in array_field(bundle, "tombstones") {
            let mut record: TombstoneRecord =
                serde_json::from_value(raw.clone()).map_err(|err| {
                    CortexError::reason(ReasonCode::SyncInvalidBundle, format!("tombstone: {err}"))
                })?;
            record.scope_id = scope_id.clone();
            if self.upsert_imported_tombstone(&record)? {
                bump(&mut result, "tombstonesImported", 1);
            }
        }

        // 2. Retract every local servable copy that a tombstone now covers.
        let mut retracted_ids: Vec<String> = Vec::new();
        let mut evidence_rows: Vec<EvidenceRecord> = Vec::new();
        {
            let mut statement = self.conn.prepare(
                "SELECT * FROM evidence WHERE scope_id = ?1 AND status = 'active' ORDER BY seq",
            )?;
            let rows = statement.query_map([scope_id.as_str()], evidence_from_row)?;
            for row in rows {
                evidence_rows.push(row?);
            }
        }
        for record in &evidence_rows {
            let Some(content) = self.decrypt_evidence_content(record)? else {
                continue;
            };
            if self.tombstone_for_value(&scope_id, &content)?.is_some() {
                self.set_evidence_retracted(&record.id, now)?;
                self.delete_evidence_fts(&record.id)?;
                self.delete_vector(&record.id)?;
                retracted_ids.push(record.id.clone());
            }
        }
        result["evidenceRetractedByTombstone"] = json!(retracted_ids);

        let mut belief_rows: Vec<BeliefRecord> = Vec::new();
        {
            let mut statement = self.conn.prepare(
                "SELECT * FROM beliefs WHERE scope_id = ?1 AND standing NOT IN ('retracted','superseded') ORDER BY seq",
            )?;
            let rows = statement.query_map([scope_id.as_str()], belief_from_row)?;
            for row in rows {
                belief_rows.push(row?);
            }
        }
        for belief in &belief_rows {
            let content_hit = self
                .tombstone_for_value(&scope_id, &belief.content)?
                .is_some();
            let claim_hit = self
                .find_tombstone(
                    &scope_id,
                    &crypto::normalize_claim_value_key(&belief.claim_key, &belief.content),
                )?
                .is_some();
            if content_hit || claim_hit {
                self.update_belief_standing(&belief.id, "retracted", Some(now))?;
                self.delete_belief_fts(&belief.id)?;
                self.delete_vector(&belief.id)?;
            }
        }
        self.cascade_unsupported_beliefs(&scope_id, now)?;

        // 3. Entities then records then edges.
        for raw in array_field(bundle, "entities") {
            let id = raw
                .get("id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let name = raw
                .get("name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let normalized = raw
                .get("normalizedName")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let kind = raw.get("kind").and_then(serde_json::Value::as_str);
            let created_at = raw
                .get("createdAt")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(now);
            let created_by = raw
                .get("createdBy")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("sync");
            self.conn.execute(
                "INSERT OR IGNORE INTO entities (id, scope_id, name, normalized_name, kind, created_at, created_by)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, scope_id, name, normalized, kind, created_at, created_by],
            )?;
            bump(&mut result, "entitiesImported", 1);
        }

        for raw in array_field(bundle, "evidence") {
            let record: EvidenceRecord = serde_json::from_value(raw.clone()).map_err(|err| {
                CortexError::reason(ReasonCode::SyncInvalidBundle, format!("evidence: {err}"))
            })?;
            if self.get_evidence(&record.id)?.is_some() {
                bump(&mut result, "skipped", 1);
                continue;
            }
            let Some(content) = record.content.clone() else {
                bump(&mut result, "skipped", 1);
                continue;
            };
            if self.tombstone_for_value(&scope_id, &content)?.is_some() {
                bump(&mut result, "tombstoneBlocked", 1);
                continue;
            }
            if let Some(principal) = self.get_principal(&record.recorded_by)? {
                if !crypto::verify_signature(
                    canonicalize(&evidence_signature_body(&record))?.as_bytes(),
                    &record.signature,
                    &principal.public_key_pem,
                ) {
                    return Err(CortexError::reason(
                        ReasonCode::SyncInvalidSignature,
                        format!("evidence {} signature invalid", record.id),
                    ));
                }
            }
            let seq = self.next_seq(SequenceTable::Evidence, &scope_id)?;
            let mut imported = record.clone();
            imported.scope_id = scope_id.clone();
            imported.seq = seq;
            if record.crypto_shred {
                imported.content = None;
                imported.key_id = Some(self.encrypt_evidence_payload(
                    &scope_id,
                    &record.id,
                    &content,
                    record.metadata.as_ref(),
                    record.media.as_ref(),
                    now,
                )?);
            }
            self.insert_evidence(&imported, &content, true)?;
            self.insert_vector(&crate::ngram::vector_for_content(
                OwnerType::Evidence,
                &imported.id,
                &imported.scope_id,
                &content,
            ))?;
            bump(&mut result, "evidenceImported", 1);
        }

        for raw in array_field(bundle, "beliefs") {
            let record: BeliefRecord = serde_json::from_value(raw.clone()).map_err(|err| {
                CortexError::reason(ReasonCode::SyncInvalidBundle, format!("belief: {err}"))
            })?;
            if self.get_belief(&record.id)?.is_some() {
                bump(&mut result, "skipped", 1);
                continue;
            }
            let content_hit = self
                .tombstone_for_value(&scope_id, &record.content)?
                .is_some();
            let claim_hit = self
                .find_tombstone(
                    &scope_id,
                    &crypto::normalize_claim_value_key(&record.claim_key, &record.content),
                )?
                .is_some();
            if content_hit || claim_hit {
                bump(&mut result, "tombstoneBlocked", 1);
                continue;
            }
            if let Some(principal) = self.get_principal(&record.author_principal_id)? {
                if !crypto::verify_signature(
                    record.payload_hash.as_bytes(),
                    &record.signature,
                    &principal.public_key_pem,
                ) {
                    return Err(CortexError::reason(
                        ReasonCode::SyncInvalidSignature,
                        format!("belief {} signature invalid", record.id),
                    ));
                }
            }
            let seq = self.next_seq(SequenceTable::Beliefs, &scope_id)?;
            let mut imported = record.clone();
            imported.scope_id = scope_id.clone();
            imported.seq = seq;
            self.insert_belief(&imported)?;
            self.insert_vector(&crate::ngram::vector_for_content(
                OwnerType::Belief,
                &imported.id,
                &imported.scope_id,
                &imported.content,
            ))?;
            bump(&mut result, "beliefsImported", 1);
        }

        for raw in array_field(bundle, "derivations") {
            let child_id = raw.get("childId").and_then(serde_json::Value::as_str);
            let parent_type = raw.get("parentType").and_then(serde_json::Value::as_str);
            let parent_id = raw.get("parentId").and_then(serde_json::Value::as_str);
            let edge_strength = raw
                .get("edgeStrength")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("strict");
            let created_at = raw
                .get("createdAt")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(now);
            let (Some(child_id), Some(parent_type), Some(parent_id)) =
                (child_id, parent_type, parent_id)
            else {
                continue;
            };
            if self.get_belief(child_id)?.is_none() {
                continue;
            }
            let parent_exists = if parent_type == "evidence" {
                self.get_evidence(parent_id)?.is_some()
            } else {
                self.get_belief(parent_id)?.is_some()
            };
            if !parent_exists {
                continue;
            }
            self.insert_derivation(&DerivationEdge {
                child_id: child_id.to_string(),
                parent_type: parent_type.to_string(),
                parent_id: parent_id.to_string(),
                edge_strength: edge_strength.to_string(),
                scope_id: scope_id.clone(),
                created_at,
            })?;
            bump(&mut result, "derivationsImported", 1);
        }

        for raw in array_field(bundle, "relations") {
            let id = raw
                .get("id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let from = raw
                .get("fromEntityId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let to = raw
                .get("toEntityId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let predicate = raw
                .get("predicate")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let belief_id = raw.get("beliefId").and_then(serde_json::Value::as_str);
            let weight = raw
                .get("weight")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(1.0);
            let created_at = raw
                .get("createdAt")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or(now);
            self.conn.execute(
                "INSERT OR IGNORE INTO relations
                 (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![id, scope_id, from, to, predicate, belief_id, weight, created_at],
            )?;
            bump(&mut result, "relationsImported", 1);
        }

        self.cascade_unsupported_beliefs(&scope_id, now)?;
        Ok(result)
    }

    /// Encrypt an evidence payload for crypto-shredding and persist its key.
    pub fn encrypt_evidence_payload(
        &self,
        scope_id: &str,
        evidence_id: &str,
        content: &str,
        metadata: Option<&serde_json::Value>,
        media: Option<&serde_json::Value>,
        now: i64,
    ) -> Result<String> {
        let plaintext = canonicalize(&json!({
            "content": content,
            "metadata": metadata,
            "media": media,
        }))?;
        let encrypted = crypto::encrypt_payload(plaintext.as_bytes())?;
        let key_id = format!("aes256gcm:{}", &sha256_hex_str(&encrypted.key_hex)[..16]);
        self.conn.execute(
            "INSERT OR REPLACE INTO encryption_keys
             (key_id, scope_id, evidence_id, key_hex, ciphertext_b64, iv_b64, tag_b64, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                key_id,
                scope_id,
                evidence_id,
                encrypted.key_hex,
                encrypted.ciphertext_b64,
                encrypted.iv_b64,
                encrypted.tag_b64,
                now
            ],
        )?;
        Ok(key_id)
    }

    /// Retract every non-retracted belief whose strict parent is no longer
    /// active. This is the summary cascade that keeps a derived answer from
    /// outliving its deleted source.
    pub fn cascade_unsupported_beliefs(&mut self, scope_id: &str, now: i64) -> Result<usize> {
        let mut retracted = 0;
        loop {
            let mut candidates: Vec<String> = Vec::new();
            {
                let mut statement = self.conn.prepare(
                    "SELECT id FROM beliefs WHERE scope_id = ?1 AND standing NOT IN ('retracted','superseded','withdrawn') ORDER BY id",
                )?;
                let rows = statement.query_map([scope_id], |row| row.get::<_, String>(0))?;
                for row in rows {
                    candidates.push(row?);
                }
            }
            let mut changed = false;
            for belief_id in candidates {
                if !survives(self.conn(), scope_id, &belief_id)? {
                    self.conn.execute(
                        "UPDATE beliefs SET standing = 'retracted', expired_at = COALESCE(expired_at, ?1) WHERE id = ?2",
                        params![now, belief_id],
                    )?;
                    self.conn
                        .execute("DELETE FROM belief_fts WHERE id = ?1", [belief_id.as_str()])?;
                    self.conn.execute(
                        "DELETE FROM vectors WHERE owner_id = ?1",
                        [belief_id.as_str()],
                    )?;
                    retracted += 1;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        Ok(retracted)
    }
}

fn array_field<'a>(bundle: &'a serde_json::Value, field: &str) -> Vec<&'a serde_json::Value> {
    bundle
        .get(field)
        .and_then(serde_json::Value::as_array)
        .map(|values| values.iter().collect())
        .unwrap_or_default()
}

fn bump(result: &mut serde_json::Value, field: &str, delta: i64) {
    let current = result
        .get(field)
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    result[field] = json!(current + delta);
}

fn query_rows(conn: &Connection, sql: &str, scope: &str) -> Result<Vec<Vec<serde_json::Value>>> {
    let mut statement = conn.prepare(sql)?;
    let mut rows = statement.query([scope])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let mut values = Vec::new();
        let mut index = 0;
        loop {
            match row.get_ref(index) {
                Ok(rusqlite::types::ValueRef::Null) => values.push(serde_json::Value::Null),
                Ok(rusqlite::types::ValueRef::Integer(value)) => values.push(json!(value)),
                Ok(rusqlite::types::ValueRef::Real(value)) => values.push(json!(value)),
                Ok(rusqlite::types::ValueRef::Text(value)) => {
                    values.push(json!(String::from_utf8_lossy(value)))
                }
                Ok(rusqlite::types::ValueRef::Blob(value)) => {
                    values.push(json!(crypto::to_hex(value)))
                }
                Err(_) => break,
            }
            index += 1;
        }
        out.push(values);
    }
    Ok(out)
}

/// Deterministic 32-dimension embedding so indexes can be rebuilt without a
/// model. Owner identity is part of the seed so two equal texts do not share a
/// vector row.
pub fn synthetic_vector(
    owner_type: OwnerType,
    owner_id: &str,
    scope_id: &str,
    embedder_id: &str,
    content: &str,
) -> VectorInput {
    let mut floats = Vec::with_capacity(32);
    let digest = crypto::from_hex(&sha256_hex_str(&format!("{scope_id}:{owner_id}:{content}")))
        .unwrap_or_default();
    for byte in digest.iter().take(32) {
        floats.push((f32::from(*byte) / 127.5) - 1.0);
    }
    while floats.len() < 32 {
        floats.push(0.0);
    }
    let binary = vector::quantize_binary(&floats);
    let int8 = vector::quantize_int8(&floats);
    VectorInput {
        owner_type,
        owner_id: owner_id.to_string(),
        scope_id: scope_id.to_string(),
        embedder_id: embedder_id.to_string(),
        dim: 32,
        binary,
        int8: Some(int8),
        float: Some(floats),
    }
}

/// Re-exported for callers that already have an owner-type string.
pub fn owner_type_from_str(value: &str) -> OwnerType {
    if value == "belief" {
        OwnerType::Belief
    } else {
        OwnerType::Evidence
    }
}

/// Convert vector hits into `(owner_id, distance)` pairs for stats/telemetry.
pub fn hit_pairs(hits: &[VectorHit]) -> Vec<(String, u32)> {
    hits.iter()
        .map(|hit| (hit.owner_id.clone(), hit.distance))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::generate_keypair;
    use crate::model::{PrincipalKind, Standing};

    fn signer() -> PrincipalKeypair {
        generate_keypair("pr_test", PrincipalKind::Human, None, None).expect("keypair")
    }

    fn seed_scope(gateway: &mut WriteGateway, scope_id: &str, created_by: &str) {
        gateway
            .insert_scope(&ScopeRecord {
                id: scope_id.to_string(),
                name: "test".to_string(),
                kind: "team".to_string(),
                policy: json!({"compliance": false}),
                created_at: 1,
                created_by: created_by.to_string(),
            })
            .expect("scope");
    }

    fn evidence(id: &str, scope: &str, principal: &str, seq: i64) -> EvidenceRecord {
        EvidenceRecord {
            id: id.to_string(),
            scope_id: scope.to_string(),
            content_hash: sha256_hex_str(id),
            content: Some(format!("content of {id}")),
            source_uri: None,
            source_class: "human_statement".to_string(),
            recorded_by: principal.to_string(),
            asserted_by: principal.to_string(),
            retrieved_at: 10,
            valid_at: None,
            recorded_at: 10,
            expired_at: None,
            status: "active".to_string(),
            integrity: "verified_internal".to_string(),
            embedder_id: "test@2:d".to_string(),
            dim: 4,
            crypto_shred: true,
            key_id: None,
            signature: "00".to_string(),
            seq,
            metadata: None,
            media: None,
        }
    }

    fn belief(id: &str, scope: &str, principal: &str, seq: i64, standing: &str) -> BeliefRecord {
        BeliefRecord {
            id: id.to_string(),
            scope_id: scope.to_string(),
            kind: "fact".to_string(),
            claim_key: format!("key_{id}"),
            content: format!("belief {id}"),
            content_hash: sha256_hex_str(id),
            normalized_content: format!("belief {id}"),
            normalized_claim: format!("key {id}"),
            integrity: "verified_internal".to_string(),
            standing: standing.to_string(),
            author_principal_id: principal.to_string(),
            owner_principal_id: principal.to_string(),
            builder_model: None,
            builder_endpoint: None,
            valid_at: None,
            invalid_at: None,
            recorded_at: 10,
            expired_at: None,
            superseded_by: None,
            payload_hash: sha256_hex_str(&format!("payload-{id}")),
            signature: "00".to_string(),
            seq,
            metadata: None,
        }
    }

    #[test]
    fn audit_chain_links_and_verifies() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway").with_now(|| 42);
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        let first = gateway
            .append_audit(
                &kp,
                AuditInput {
                    scope_id: "sc_a".to_string(),
                    entry_type: "scope.create".to_string(),
                    target_id: Some("sc_a".to_string()),
                    payload_hash: sha256_hex_str("scope"),
                    metadata: None,
                    created_at: None,
                },
            )
            .expect("audit");
        let second = gateway
            .append_audit(
                &kp,
                AuditInput {
                    scope_id: "sc_a".to_string(),
                    entry_type: "evidence.record".to_string(),
                    target_id: Some("ev_1".to_string()),
                    payload_hash: sha256_hex_str("evidence"),
                    metadata: Some(json!({"k": 1})),
                    created_at: None,
                },
            )
            .expect("audit");
        assert_eq!(first.seq, 1);
        assert_eq!(first.prev_hash, ZERO_HASH);
        assert_eq!(second.seq, 2);
        assert_eq!(second.prev_hash, first.entry_hash);
        gateway
            .insert_principal(&kp.to_record(1))
            .expect("principal");
        let verification = gateway.verify_audit_chain().expect("verify");
        assert!(verification.chain_ok);
        assert!(verification.signatures_ok);
        assert_eq!(verification.entries, 2);
    }

    #[test]
    fn audit_chain_detects_tampering() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway");
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        gateway
            .append_audit(
                &kp,
                AuditInput {
                    scope_id: "sc_a".to_string(),
                    entry_type: "scope.create".to_string(),
                    target_id: None,
                    payload_hash: sha256_hex_str("scope"),
                    metadata: None,
                    created_at: None,
                },
            )
            .expect("audit");
        gateway
            .conn()
            .execute(
                "UPDATE audit_log SET payload_hash = 'tampered' WHERE seq = 1",
                [],
            )
            .expect("tamper");
        let verification = gateway.verify_audit_chain().expect("verify");
        assert!(!verification.chain_ok);
        assert_eq!(verification.broken_at, Some(1));
    }

    #[test]
    fn tombstone_blocks_by_normalized_value_and_bumps_seq() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway");
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        let first = gateway
            .insert_tombstone(
                &kp,
                TombstoneInput {
                    scope_id: "sc_a".to_string(),
                    value_text: Some("Q3 price = 42".to_string()),
                    value_hash: None,
                    target_id: None,
                    reason: "subject erasure".to_string(),
                    created_at: Some(100),
                },
            )
            .expect("tombstone");
        assert_eq!(first.seq, 1);
        assert_eq!(first.value_hash, normalize_value_key("Q3 price = 42"));
        assert!(gateway
            .tombstone_for_value("sc_a", "q3 PRICE: 42!")
            .expect("lookup")
            .is_some());
        let second = gateway
            .insert_tombstone(
                &kp,
                TombstoneInput {
                    scope_id: "sc_a".to_string(),
                    value_text: None,
                    value_hash: Some(first.value_hash.clone()),
                    target_id: Some("bl_x".to_string()),
                    reason: "re-forget".to_string(),
                    created_at: Some(200),
                },
            )
            .expect("tombstone");
        assert_eq!(second.id, first.id);
        assert_eq!(second.seq, 2);
        assert!(crypto::verify_signature(
            canonicalize(&json!({
                "id": &second.id,
                "scopeId": &second.scope_id,
                "valueHash": &second.value_hash,
                "targetId": &second.target_id,
                "reason": &second.reason,
                "signedBy": &second.signed_by,
                "createdAt": second.created_at,
                "seq": second.seq,
            }))
            .expect("canonical")
            .as_bytes(),
            &second.signature,
            &kp.public_key_pem,
        ));
    }

    #[test]
    fn evidence_and_fts_round_trip() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway");
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        gateway
            .insert_evidence(
                &evidence("ev_1", "sc_a", &kp.principal_id, 1),
                "quarterly pricing approval",
                true,
            )
            .expect("evidence");
        let loaded = gateway
            .get_evidence("ev_1")
            .expect("load")
            .expect("present");
        assert_eq!(loaded.content.as_deref(), Some("content of ev_1"));
        let hits = gateway.recall("sc_a", "pricing", 10).expect("recall");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item_id, "ev_1");
        gateway
            .insert_tombstone(
                &kp,
                TombstoneInput {
                    scope_id: "sc_a".to_string(),
                    value_text: None,
                    value_hash: None,
                    target_id: Some("ev_1".to_string()),
                    reason: "erasure".to_string(),
                    created_at: None,
                },
            )
            .expect("tombstone");
        assert!(gateway
            .recall("sc_a", "pricing", 10)
            .expect("recall")
            .is_empty());
    }

    #[test]
    fn forget_withdraws_descendants_and_rebuilds_from_live_parents() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway");
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        gateway
            .insert_evidence(
                &evidence("ev_1", "sc_a", &kp.principal_id, 1),
                "source text",
                true,
            )
            .expect("evidence");
        gateway
            .insert_belief(&belief(
                "bl_parent",
                "sc_a",
                &kp.principal_id,
                1,
                "accepted",
            ))
            .expect("belief");
        gateway
            .insert_belief(&belief(
                "bl_child",
                "sc_a",
                &kp.principal_id,
                2,
                "corroborated",
            ))
            .expect("belief");
        gateway
            .insert_derivation(&DerivationEdge {
                child_id: "bl_parent".to_string(),
                parent_type: "evidence".to_string(),
                parent_id: "ev_1".to_string(),
                edge_strength: "strict".to_string(),
                scope_id: "sc_a".to_string(),
                created_at: 10,
            })
            .expect("edge");
        gateway
            .insert_derivation(&DerivationEdge {
                child_id: "bl_child".to_string(),
                parent_type: "belief".to_string(),
                parent_id: "bl_parent".to_string(),
                edge_strength: "strict".to_string(),
                scope_id: "sc_a".to_string(),
                created_at: 10,
            })
            .expect("edge");

        let report = gateway
            .forget(
                &kp,
                ForgetRequest {
                    scope_id: "sc_a".to_string(),
                    target_id: Some("ev_1".to_string()),
                    value_text: None,
                    value_hash: None,
                    reason: "retraction without replacement".to_string(),
                    crypto_shred: true,
                },
            )
            .expect("forget");
        assert_eq!(report.withdrawn, vec!["bl_child", "bl_parent", "ev_1"]);
        assert!(report.republished.is_empty());
        assert_eq!(report.surviving_evidence.len(), 0);
        assert!(gateway
            .get_evidence("ev_1")
            .expect("load")
            .expect("present")
            .content
            .is_none());
        let parent = gateway
            .get_belief("bl_parent")
            .expect("load")
            .expect("present");
        assert_eq!(parent.standing, Standing::Withdrawn.as_str());
        let child = gateway
            .get_belief("bl_child")
            .expect("load")
            .expect("present");
        assert_eq!(child.standing, Standing::Withdrawn.as_str());
        assert!(!gateway
            .audit_entries(Some("sc_a"))
            .expect("audit")
            .is_empty());
    }

    #[test]
    fn forget_keeps_siblings_with_independent_support() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway");
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        gateway
            .insert_evidence(&evidence("ev_1", "sc_a", &kp.principal_id, 1), "one", true)
            .expect("evidence");
        gateway
            .insert_evidence(&evidence("ev_2", "sc_a", &kp.principal_id, 2), "two", true)
            .expect("evidence");
        gateway
            .insert_belief(&belief(
                "bl_shared",
                "sc_a",
                &kp.principal_id,
                1,
                "accepted",
            ))
            .expect("belief");
        for (parent, strength) in [("ev_1", "weak"), ("ev_2", "strict")] {
            gateway
                .insert_derivation(&DerivationEdge {
                    child_id: "bl_shared".to_string(),
                    parent_type: "evidence".to_string(),
                    parent_id: parent.to_string(),
                    edge_strength: strength.to_string(),
                    scope_id: "sc_a".to_string(),
                    created_at: 10,
                })
                .expect("edge");
        }
        let report = gateway
            .forget(
                &kp,
                ForgetRequest {
                    scope_id: "sc_a".to_string(),
                    target_id: Some("ev_1".to_string()),
                    value_text: None,
                    value_hash: None,
                    reason: "retract one parent".to_string(),
                    crypto_shred: false,
                },
            )
            .expect("forget");
        // bl_shared still has active ev_2 as a strict parent, so it survives.
        assert!(report.withdrawn.contains(&"bl_shared".to_string()));
        assert_eq!(report.republished, vec!["bl_shared"]);
        let shared = gateway
            .get_belief("bl_shared")
            .expect("load")
            .expect("present");
        assert_eq!(shared.standing, Standing::Accepted.as_str());
        assert!(report.work_order_id.is_some());
    }

    #[test]
    fn vector_round_trip_and_index_eviction() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway");
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        gateway
            .insert_vector(&VectorInput {
                owner_type: OwnerType::Belief,
                owner_id: "bl_v".to_string(),
                scope_id: "sc_a".to_string(),
                embedder_id: "test@2:d".to_string(),
                dim: 32,
                binary: vec![0b1010],
                int8: Some(vec![1, 2, 3, 4]),
                float: Some(vec![0.1, 0.2, 0.3, 0.4]),
            })
            .expect("vector");
        assert!(gateway.index().has("bl_v"));
        let query_float = vec![1.0f32; 4];
        let query_binary = vector::quantize_binary(&query_float);
        let exact = gateway
            .load_exact_vectors(&["bl_v".to_string()])
            .expect("exact");
        let result = gateway
            .vector_scan(&SearchQuery {
                scope_id: "sc_a",
                embedder_id: "test@2:d",
                dim: 32,
                query_binary: &query_binary,
                query_float: &query_float,
                query_int8: None,
                item_type: None,
                top_k: 8,
                shortlist_k: None,
                min_cosine: 0.0,
                exact: Some(&exact),
            })
            .expect("scan");
        assert_eq!(result.hits.len(), 1);
        assert!(gateway.delete_vector("bl_v").expect("delete"));
        assert!(!gateway.index().has("bl_v"));
    }

    #[test]
    fn stats_report_counts() {
        let kp = signer();
        let mut gateway = WriteGateway::in_memory().expect("gateway");
        seed_scope(&mut gateway, "sc_a", &kp.principal_id);
        gateway
            .insert_evidence(&evidence("ev_1", "sc_a", &kp.principal_id, 1), "text", true)
            .expect("evidence");
        let stats = gateway.scope_stats("sc_a").expect("stats");
        assert_eq!(stats["evidence"], json!(1));
        assert_eq!(stats["beliefs"], json!(0));
    }
}
