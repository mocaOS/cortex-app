//! Cortex v2 native engine (`cortexd`).
//!
//! Same records, same SQLite file, same MCP `2026-07-28` contract as
//! `packages/core`, as one static binary with no Node or Bun at runtime
//! (docs/v2/11 §6).
//!
//! Module map:
//! - [`schema`] — WAL pragmas + the frozen v2.0 DDL (`user_version = 200`)
//! - [`crypto`] — Ed25519, canonical SHA-256, AES-256-GCM shredding,
//!   Unicode-hardened value keys
//! - [`vector`] — flat binary-quantized index + Hamming shortlist + exact
//!   cosine rescore
//! - [`ppr`] — HippoRAG-2 Personalized PageRank power iteration
//! - [`gateway`] — the single `WriteGateway`, audit chain and MemoRepair cascade
//! - [`mcp`] — stateless MCP over stdio and HTTP

pub mod crypto;
pub mod engine;
pub mod error;
pub mod gateway;
pub mod http;
pub mod mcp;
pub mod model;
pub mod ngram;
pub mod ppr;
pub mod recall_compat;
pub mod schema;
pub mod vector;

#[cfg(feature = "ort")]
pub mod embedder;

pub use error::{CortexError, ReasonCode, Result};

/// Crate version (`2.3.5`).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Frozen record/recall contract ids this binary speaks.
pub const CONTRACTS: [&str; 2] = ["cortex/record@2", "cortex/recall@2"];
