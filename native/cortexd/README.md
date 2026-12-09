# cortexd — the Cortex v2 native engine

`cortexd` is the *same* engine as `packages/core` shipped as one static binary
with no Node or Bun at runtime: the same canonical records, the same SQLite
file, the same MCP `2026-07-28` contract, the same reason codes. It exists for
three concrete problems, not a language preference (docs/v2/11 §6.1):

1. machines with no runtime — Hermes catalog entries, air-gapped installs,
   minimal containers;
2. idle RSS and cold start — a static binary instead of a Node process;
3. the vector and PPR kernels, where a runtime without `popcnt` leaves
   measurable performance on the table.

> **Status: alpha scaffold (`2.0.0-alpha.1`).** The engine boundary, schema,
> crypto, vector and PPR kernels are ported; the arms that are not yet ported
> return a stable reason code rather than a plausible number. See
> [What is ported](#what-is-ported-and-what-is-not).

## Layout

```
native/cortexd/
  Cargo.toml            # pinned deps, release profile (lto=fat, panic=abort, strip)
  rust-toolchain.toml   # channel 1.100.1 + the four release targets
  src/main.rs           # CLI: init, serve, mcp, verify, version
  src/schema.rs         # WAL pragmas + the frozen v2.0 DDL (user_version = 200)
  src/crypto.rs         # Ed25519, canonical SHA-256, AES-256-GCM, value keys
  src/vector.rs         # flat binary index + Hamming shortlist + cosine rescore
  src/ppr.rs            # HippoRAG-2 Personalized PageRank power iteration
  src/gateway.rs        # WriteGateway, audit chain, MemoRepair forget cascade
  src/mcp.rs            # stateless MCP 2026-07-28 over stdio and HTTP
  src/embedder.rs       # optional CPU ONNX (feature `ort`, artifact cortexd-full)
  tests/schema_parity.rs
```

## Build

```bash
cd native/cortexd
cargo build --release --locked          # default artifact: no ORT, no model
cargo test                              # unit + schema-parity tests
cargo clippy --all-targets -- -D warnings
```

The release profile is `opt-level = 3`, `lto = "fat"`, `codegen-units = 1`,
`panic = "abort"`, `strip = "symbols"` (docs/v2/11 §6.3). The default artifact
targets ≤ 15 MB stripped; it is not made smaller by deleting a feature.

`Cargo.lock` is committed, so `--locked` builds resolve exactly the verified
versions. `--frozen` builds additionally require a committed `vendor/`
directory (`cargo vendor`), which is the intended air-gapped path.

## Cross-compile

```bash
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl \
  aarch64-apple-darwin x86_64-apple-darwin

# Linux static (musl) — use cross or zigbuild for the aarch64 linker
cargo install cross --locked
cross build --release --locked --target aarch64-unknown-linux-musl

# Local musl build on glibc
cargo build --release --locked --target x86_64-unknown-linux-musl

# Darwin universal-ish matrix entries
cargo build --release --locked --target aarch64-apple-darwin
cargo build --release --locked --target x86_64-apple-darwin
```

CI uses `houseabsolute/actions-rust-cross` on hosted runners only. Every
`uses:` in `.github/workflows/rust-release.yml` is pinned to a commit SHA.

## Features

| Feature | Artifact | What it adds |
|---|---|---|
| *(default)* | `cortexd` | tokio (current-thread), serde, ed25519-dalek, aes-gcm, sha2, rusqlite (bundled, FTS5), axum, clap. Hermetic: no model, no ONNX. |
| `ort` | `cortexd-full` | statically linked ONNX Runtime CPU for bundled embeddings. Separately attested, up to 38 MB, never replaces the default on a no-model machine. |

```bash
cargo build --release --locked --features ort   # cortexd-full
```

`ort` is still a 2.0 release candidate; the module is feature-gated and the
default build never links it. Model weights are never embedded — a pinned
SHA-256 in `models.lock` is verified before load, and `embedder_id` stamps the
dtype and ORT minor version because ONNX kernels are not bit-exact across
versions (§1.2).

## Run

```bash
# create the database, schema, first principal and a personal scope
cortexd --db .cortex/scope.db init --scope sc_local --kind personal

# MCP over stdio (default) or Streamable HTTP (POST /mcp only)
cortexd --db .cortex/scope.db serve
cortexd --db .cortex/scope.db serve --http 127.0.0.1:8787
cortexd --db .cortex/scope.db mcp

# local verification: integrity_check, table parity, FTS tokenizer, audit
# chain, vector kernel and the PPR fixture; exits 1 on any failure
cortexd --db .cortex/scope.db verify --self-check

# semver + commit + build id
cortexd version
```

Wire shape (doc 04 §3):

```json
{"jsonrpc":"2.0","id":"1","method":"server/discover"}
```

`server/discover` is mandatory on both transports. `tools/list` returns exactly
eight verbs in deterministic order: `cortex_recall`, `cortex_record`,
`cortex_assert`, `cortex_forget`, `cortex_graph`, `cortex_work`,
`cortex_watch`, `cortex_scopes`. Every success carries `structuredContent`,
a fenced `content[0].text` rendering of it, `serverInfo`, and
`_meta:{ttlMs,cacheScope}`; tool failures are `result.isError = true` with the
stable `{code, reason, retryable, details}` body, never a protocol error.
`GET`/`DELETE /mcp` are `405 Allow: POST`.

## Schema parity

`src/schema.rs` is a column-for-column port of
`packages/core/src/gateway.ts`: `scopes`, `principals`, `evidence`,
`encryption_keys`, `evidence_fts`, `vectors`, `beliefs`, `belief_fts`,
`derivations`, `entities`, `entity_links`, `auto_entity_links`,
`auto_entity_stats`, `relations`, `tombstones`, `audit_log`, `work_orders`,
`watches`, `watch_events`, `intents`, `handoffs`, `replica_heads`.
`UNIQUE(scope_id, seq)`, the tombstone `UNIQUE(scope_id, value_hash)`, the
append-only audit table and the indexes match. `PRAGMA user_version = 200`,
`journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`. FTS5 uses
`tokenize = 'porter unicode61 remove_diacritics 2'`; `verify` fails if either
virtual table lost stemming.

The parity gate is bidirectional: a file written here opens in the Node engine
and vice versa (`schema_parity`, docs/v2/11 §1.1 B-2).

## Cryptography and value keys

- Ed25519 over canonical bytes; PEM PKCS#8/SPKI, so keys minted by `crypto.ts`
  verify here and vice versa. `key_id = ed25519:<16 hex of sha256(public PEM)>`.
- Canonical JSON: object keys sorted, `undefined`/`None` fields omitted,
  shortest round-trip numbers (`serde_json` without `preserve_order`).
- AES-256-GCM per record (12-byte nonce, 32-byte key, tag stored separately in
  `encryption_keys`). Deleting the key is the shred; hash and signature survive.
- `normalize_value_key`: NFKC → lower-case → NFKD → drop marks → homoglyph fold
  (Cyrillic/Greek look-alikes + digit substitutions) → punctuation/symbol and
  control runs to single spaces → trim → SHA-256 hex. Identical to
  `normalizeValueText`/`normalizeValueKey`.

## Kernels

**Vector** (`src/vector.rs`): flat `Vec<u32>` partitions keyed by
`(scope_id, embedder_id, dim)`. Stage 1 is a tight XOR + `u32::count_ones()`
loop over binary codes with a bounded max-heap shortlist; ties break by
`(distance, slot)`. Stage 2 re-scores the shortlist with exact `f32` cosine,
falling back to Int8 cosine. `count_ones()` is the scalar twin of the SIMD
kernel: popcount is an integer, so SIMD and scalar shortlists are identical
(`rust.bitvector_parity`).

**PPR** (`src/ppr.rs`): sparse power iteration, `damping = 0.5` (HippoRAG-2) or
`0.85`, `tolerance = 1e-6`, `max_iterations = 30`. Traversal order is part of
the contract: node ids sorted ascending, neighbours accumulated in ascending
node index, `f64` accumulation, `f32` output, final ties by id ascending. Unit
tests pin the two-node analytical fixed point (2/3, 1/3) and edge-order
independence.

**Audit chain**: `entry_hash = sha256(canonical({seq, scopeId, entryType,
targetId, payloadHash, prevHash, signedBy, createdAt}))`, `prevHash` starts at
64 zeroes and links every entry. `verify` recomputes the chain and every
signature whose principal key is still in the database; a missing key fails the
gate rather than passing silently.

**MemoRepair `forget`** (`src/gateway.rs`): tombstone → withdraw barrier over
the strict closure → compute survival from strict parents → rebuild → republish
predecessor-closed in deterministic id order → `rebuild_summary` work order
citing surviving evidence → content-free audit entry, followed by crypto-shred
of the target. A node whose predecessor closure fails is retracted, never
served stale.

## What is ported and what is not

| Area | State |
|---|---|
| Schema, WAL pragmas, FTS5 tokenizer migration | ported |
| Ed25519, canonical JSON/SHA-256, AES-256-GCM, value keys | ported |
| Binary vector index + exact/Int8 rescore | ported |
| PPR power iteration | ported |
| Audit chain + verification | ported |
| `forget` barrier-first cascade | ported (single-scope, single-thread) |
| `cortex_record`, `cortex_assert`, `cortex_forget`, `cortex_scopes`, `cortex_graph {stats}`, `cortex_work`, `cortex_watch` | scaffolded through the gateway |
| `cortex_recall` | lexical (FTS5) arm only; dense/graph/recency arms and `why` return `unsupported_action` |
| `cortexd-full` ONNX path | compiled and type-checked against `ort` 2.0.0-rc.15 locally; the model load itself is gated by the `ort` feature |
| 13-step deletion + 20 acceptance conformance subset | next wave; `verify --self-check` runs the invariants implemented here |

Local verification on the authoring machine: `cargo test` (55 unit + 3
integration tests), `cargo test --features ort`, `cargo clippy --all-targets -- -D
warnings` (both feature sets), a `--release` build (4.5 MB stripped) and a live
stdio + HTTP MCP smoke test. `rustc` was not preinstalled, so a stable 1.100.1
toolchain was bootstrapped for these checks; CI runs the same commands on hosted
runners.

## Release and Hermes catalog attestation

The catalog rejects any binary not built by this repository's public workflow
with `actions/attest-build-provenance` and pinned by checksum (doc 06 §4.7,
doc 11 §7). The workflow builds four targets, writes `SHA256SUMS`, generates a
CycloneDX SBOM, attests each artifact, rebuilds linux-x86_64 on a second runner
and fails the release on a digest mismatch.

Verification runbook (offline after the first command):

```bash
gh attestation verify ./cortexd-x86_64-unknown-linux-musl --repo <owner>/<repo>
sha256sum -c SHA256SUMS --ignore-missing
./cortexd version               # semver + commit must equal source_commit
./cortexd --db /tmp/check.db verify --self-check
```

Catalog entry fields: `source_commit` (full 40-char SHA), per-artifact `sha256`,
`size`, `provenance` (`*.sigstore.json`), `sbom`, `licences: [Apache-2.0, MIT,
BSD-3-Clause]`, `updater: none`, `network: localhost-only-by-default`.
There is no self-updater: upgrade = download, check SHA-256, replace, run
`cortexd verify`.

## Licence

Apache-2.0. See `LICENSE`. Dependency licenses are allowlisted to
`Apache-2.0`/`MIT`/`BSD-3-Clause`; `openssl` is denied in favour of `rustls`
when the HTTP client arm lands.
