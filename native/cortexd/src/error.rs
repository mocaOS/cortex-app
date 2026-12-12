//! Typed errors. The `code` strings are the frozen MCP reason codes from
//! `docs/v2/04-MCP-AND-PROTOCOL-CONTRACT.md` §3.7; a new code is a contract
//! change, not an implementation detail.

use serde::{Deserialize, Serialize};

pub type Result<T> = std::result::Result<T, CortexError>;

/// Stable tool-level reason codes. Only the subset the scaffold can raise is
/// enumerated; unknown codes are preserved verbatim on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasonCode {
    TombstoneBlocked,
    ScopeUnknown,
    ScopeViolation,
    CrossScopeParent,
    AuthorityViolation,
    InvalidArgument,
    NotFound,
    UnsupportedAction,
    EmbedderMismatch,
    InternalError,
    ParseError,
    /// An agent/machine principal tried to claim human approval authority.
    GatewayModelCannotClaimHumanAuthority,
    ApprovalSelf,
    ApprovalHashMismatch,
    ApprovalNotCurator,
    HandoffCrossScope,
    QuoteNotFound,
    QuoteNoEvidenceParent,
    BeliefNotFound,
    EvidenceEmpty,
    PrincipalNotRegistered,
    SupersedeNoTarget,
    SyncInvalidBundle,
    SyncInvalidSignature,
}

impl ReasonCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ReasonCode::TombstoneBlocked => "tombstone_blocked",
            ReasonCode::ScopeUnknown => "scope_unknown",
            ReasonCode::ScopeViolation => "scope_violation",
            ReasonCode::CrossScopeParent => "cross_scope_parent",
            ReasonCode::AuthorityViolation => "authority_violation",
            ReasonCode::InvalidArgument => "invalid_argument",
            ReasonCode::NotFound => "not_found",
            ReasonCode::UnsupportedAction => "unsupported_action",
            ReasonCode::EmbedderMismatch => "embedder_mismatch",
            ReasonCode::InternalError => "internal_error",
            ReasonCode::ParseError => "parse_error",
            ReasonCode::GatewayModelCannotClaimHumanAuthority => {
                "gateway.model_cannot_claim_human_authority"
            }
            ReasonCode::ApprovalSelf => "approval.self",
            ReasonCode::ApprovalHashMismatch => "approval.hash_mismatch",
            ReasonCode::ApprovalNotCurator => "approval.not_curator",
            ReasonCode::HandoffCrossScope => "handoff.cross_scope",
            ReasonCode::QuoteNotFound => "quote_not_found",
            ReasonCode::QuoteNoEvidenceParent => "quote.no_evidence_parent",
            ReasonCode::BeliefNotFound => "belief.not_found",
            ReasonCode::EvidenceEmpty => "evidence.empty",
            ReasonCode::PrincipalNotRegistered => "principal.not_registered",
            ReasonCode::SupersedeNoTarget => "supersede.no_target",
            ReasonCode::SyncInvalidBundle => "sync.invalid_bundle",
            ReasonCode::SyncInvalidSignature => "sync.invalid_signature",
        }
    }
}

#[derive(Debug)]
pub enum CortexError {
    /// Storage failure (rusqlite).
    Sql(rusqlite::Error),
    /// JSON encode/decode failure.
    Json(serde_json::Error),
    /// Filesystem failure.
    Io(std::io::Error),
    /// Cryptographic failure: bad PEM, bad signature encoding, AEAD failure.
    Crypto(String),
    /// A contract-level denial with a stable reason code.
    Reason {
        code: ReasonCode,
        reason: String,
        retryable: bool,
    },
}

impl CortexError {
    pub fn reason(code: ReasonCode, reason: impl Into<String>) -> Self {
        CortexError::Reason {
            code,
            reason: reason.into(),
            retryable: false,
        }
    }

    pub fn retryable(mut self, retryable: bool) -> Self {
        if let CortexError::Reason { retryable: r, .. } = &mut self {
            *r = retryable;
        }
        self
    }

    pub fn code(&self) -> &'static str {
        match self {
            CortexError::Reason { code, .. } => code.as_str(),
            CortexError::Sql(_) | CortexError::Json(_) | CortexError::Io(_) => "internal_error",
            CortexError::Crypto(_) => "invalid_argument",
        }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            CortexError::Reason {
                retryable: true,
                ..
            } | CortexError::Sql(_)
        )
    }
}

impl std::fmt::Display for CortexError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CortexError::Sql(err) => write!(f, "sqlite: {err}"),
            CortexError::Json(err) => write!(f, "json: {err}"),
            CortexError::Io(err) => write!(f, "io: {err}"),
            CortexError::Crypto(message) => write!(f, "crypto: {message}"),
            CortexError::Reason { code, reason, .. } => {
                write!(f, "{}: {reason}", code.as_str())
            }
        }
    }
}

impl std::error::Error for CortexError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            CortexError::Sql(err) => Some(err),
            CortexError::Json(err) => Some(err),
            CortexError::Io(err) => Some(err),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for CortexError {
    fn from(err: rusqlite::Error) -> Self {
        CortexError::Sql(err)
    }
}

impl From<serde_json::Error> for CortexError {
    fn from(err: serde_json::Error) -> Self {
        CortexError::Json(err)
    }
}

impl From<std::io::Error> for CortexError {
    fn from(err: std::io::Error) -> Self {
        CortexError::Io(err)
    }
}

impl From<std::string::FromUtf8Error> for CortexError {
    fn from(err: std::string::FromUtf8Error) -> Self {
        CortexError::Crypto(format!("invalid utf-8: {err}"))
    }
}
