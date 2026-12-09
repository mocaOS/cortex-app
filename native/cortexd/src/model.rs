//! Record model shared by the gateway, the MCP adapter and the CLI.
//!
//! Field names are camelCase on the wire because `cortex/record@2` is frozen
//! (`docs/v2/02-RECORD-AND-DERIVATION-MODEL.md`). Database columns stay
//! snake_case and match `packages/core/src/gateway.ts` table-for-table.

use serde::{Deserialize, Serialize};

/// Integrity ladder, lowest first (doc 02 §4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntegrityLevel {
    Untrusted,
    AgentDerived,
    VerifiedInternal,
    TrustedHuman,
}

impl IntegrityLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            IntegrityLevel::Untrusted => "untrusted",
            IntegrityLevel::AgentDerived => "agent_derived",
            IntegrityLevel::VerifiedInternal => "verified_internal",
            IntegrityLevel::TrustedHuman => "trusted_human",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "untrusted" => Some(IntegrityLevel::Untrusted),
            "agent_derived" => Some(IntegrityLevel::AgentDerived),
            "verified_internal" => Some(IntegrityLevel::VerifiedInternal),
            "trusted_human" => Some(IntegrityLevel::TrustedHuman),
            _ => None,
        }
    }
}

/// Standing ladder, lowest first (doc 02 §5). `withdrawn` is the barrier
/// state used by the MemoRepair cascade and is never recallable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Standing {
    Proposed,
    Corroborated,
    Accepted,
    Contested,
    Superseded,
    Retracted,
    Withdrawn,
}

impl Standing {
    pub fn as_str(self) -> &'static str {
        match self {
            Standing::Proposed => "proposed",
            Standing::Corroborated => "corroborated",
            Standing::Accepted => "accepted",
            Standing::Contested => "contested",
            Standing::Superseded => "superseded",
            Standing::Retracted => "retracted",
            Standing::Withdrawn => "withdrawn",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "proposed" => Some(Standing::Proposed),
            "corroborated" => Some(Standing::Corroborated),
            "accepted" => Some(Standing::Accepted),
            "contested" => Some(Standing::Contested),
            "superseded" => Some(Standing::Superseded),
            "retracted" => Some(Standing::Retracted),
            "withdrawn" => Some(Standing::Withdrawn),
            _ => None,
        }
    }

    /// A standing that a recall may return (`withdrawn`/`retracted` may not).
    pub fn is_live(self) -> bool {
        matches!(
            self,
            Standing::Proposed | Standing::Corroborated | Standing::Accepted | Standing::Contested
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrincipalKind {
    Human,
    Agent,
    Service,
    Machine,
}

impl PrincipalKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PrincipalKind::Human => "human",
            PrincipalKind::Agent => "agent",
            PrincipalKind::Service => "service",
            PrincipalKind::Machine => "machine",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnerType {
    Evidence,
    Belief,
}

impl OwnerType {
    pub fn as_str(self) -> &'static str {
        match self {
            OwnerType::Evidence => "evidence",
            OwnerType::Belief => "belief",
        }
    }
}

/// A scope row. `policy` is opaque JSON on purpose: the policy vocabulary is
/// owned by `docs/v2/02` and must never be re-encoded by the storage adapter.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeRecord {
    pub id: String,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub policy: serde_json::Value,
    pub created_at: i64,
    pub created_by: String,
}

/// An Ed25519 principal. PEM in, PEM out, exactly like `crypto.ts`, so a
/// principal written by either engine verifies in the other.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrincipalRecord {
    pub principal_id: String,
    pub kind: String,
    pub public_key_pem: String,
    pub private_key_pem: String,
    pub key_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_principal_id: Option<String>,
    pub created_at: i64,
}

/// A keypair held in memory while signing. Mirrors `PrincipalKeypair`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrincipalKeypair {
    pub principal_id: String,
    pub kind: PrincipalKind,
    pub public_key_pem: String,
    pub private_key_pem: String,
    pub key_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_principal_id: Option<String>,
}

impl PrincipalKeypair {
    /// The accountable principal: a service/agent key never stands alone
    /// (Sybil resistance, doc 02 §3.2).
    pub fn owner_principal_id(&self) -> &str {
        self.owner_principal_id
            .as_deref()
            .unwrap_or(self.principal_id.as_str())
    }

    pub fn to_record(&self, created_at: i64) -> PrincipalRecord {
        PrincipalRecord {
            principal_id: self.principal_id.clone(),
            kind: self.kind.as_str().to_string(),
            public_key_pem: self.public_key_pem.clone(),
            private_key_pem: self.private_key_pem.clone(),
            key_id: self.key_id.clone(),
            machine_id: self.machine_id.clone(),
            owner_principal_id: self.owner_principal_id.clone(),
            created_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceRecord {
    pub id: String,
    pub scope_id: String,
    pub content_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_uri: Option<String>,
    pub source_class: String,
    pub recorded_by: String,
    pub asserted_by: String,
    pub retrieved_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_at: Option<i64>,
    pub recorded_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expired_at: Option<i64>,
    pub status: String,
    pub integrity: String,
    pub embedder_id: String,
    pub dim: i64,
    #[serde(default = "default_true")]
    pub crypto_shred: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    pub signature: String,
    pub seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<serde_json::Value>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeliefRecord {
    pub id: String,
    pub scope_id: String,
    pub kind: String,
    pub claim_key: String,
    pub content: String,
    pub content_hash: String,
    pub normalized_content: String,
    pub normalized_claim: String,
    pub integrity: String,
    pub standing: String,
    pub author_principal_id: String,
    pub owner_principal_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builder_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builder_endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invalid_at: Option<i64>,
    pub recorded_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expired_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    pub payload_hash: String,
    pub signature: String,
    pub seq: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TombstoneRecord {
    pub id: String,
    pub scope_id: String,
    pub value_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub reason: String,
    pub signed_by: String,
    pub signature: String,
    pub created_at: i64,
    pub seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub seq: i64,
    pub scope_id: String,
    pub entry_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub payload_hash: String,
    pub prev_hash: String,
    pub entry_hash: String,
    pub signature: String,
    pub signed_by: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivationEdge {
    pub child_id: String,
    pub parent_type: String,
    pub parent_id: String,
    /// `strict` edges gate survival; `weak` edges are alternatives.
    pub edge_strength: String,
    pub scope_id: String,
    pub created_at: i64,
}

/// Input to [`crate::gateway::WriteGateway::insert_vector`].
#[derive(Debug, Clone)]
pub struct VectorInput {
    pub owner_type: OwnerType,
    pub owner_id: String,
    pub scope_id: String,
    pub embedder_id: String,
    pub dim: u32,
    /// Binary-quantized code, `ceil(dim/32)` little-endian u32 words.
    pub binary: Vec<u32>,
    /// Optional Int8 payload used when no exact f32 copy is available.
    pub int8: Option<Vec<i8>>,
    /// Exact f32 vector used by stage-2 cosine rescore.
    pub float: Option<Vec<f32>>,
}

/// One recall hit. `score` is a rank-only value until the FS arm is ported;
/// the field set is the contract, not the number.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecallHit {
    pub item_type: String,
    pub item_id: String,
    pub score: f64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standings_round_trip() {
        for standing in [
            Standing::Proposed,
            Standing::Corroborated,
            Standing::Accepted,
            Standing::Contested,
            Standing::Superseded,
            Standing::Retracted,
            Standing::Withdrawn,
        ] {
            assert_eq!(Standing::parse(standing.as_str()), Some(standing));
        }
        assert!(Standing::Accepted.is_live());
        assert!(!Standing::Withdrawn.is_live());
        assert!(!Standing::Retracted.is_live());
    }

    #[test]
    fn owner_principal_defaults_to_self() {
        let kp = PrincipalKeypair {
            principal_id: "pr_human".to_string(),
            kind: PrincipalKind::Human,
            public_key_pem: String::new(),
            private_key_pem: String::new(),
            key_id: String::new(),
            machine_id: None,
            owner_principal_id: None,
        };
        assert_eq!(kp.owner_principal_id(), "pr_human");
    }
}
