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

> **Status: retrieval-parity beta (`2.3.7`).** The engine boundary, schema,
> crypto, deterministic embedder, vector and PPR kernels, the five-arm RRF
> recall pipeline, bi-temporal `as_of` filtering, multi-scope reads and every
> `cortex_graph` inspection mode are ported. `cortexd verify --self-check`
> runs the native conformance subset. See
> [What is ported](#what-is-ported-and-what-is-not).

## Layout

```
native/cortexd/
  Cargo.toml            # pinned deps, release profile (lto=fat, panic=abort, strip)
  rust-toolchain.toml   # channel 1.100.1 + the four release targets
  src/main.rs           # CLI: init, serve, mcp, verify, version
  src/schema.rs         # WAL pragmas + the frozen v2.0 DDL (user_version = 200)
  src/crypto.rs         # Ed25519, canonical SHA-256, AES-256-GCM, value keys
  src/ngram.rs          # cortex-ngram-hash-v2@256 deterministic embedder
  src/vector.rs         # flat binary index + Hamming shortlist + cosine rescore
  src/ppr.rs            # HippoRAG-2 Personalized PageRank power iteration
  src/gateway.rs        # WriteGateway, audit chain, MemoRepair forget cascade
  src/mcp.rs            # stateless MCP 2026-07-28 over stdio and HTTP
  src/embedder.rs       # optional CPU ONNX (feature `ort`, artifact cortexd-full)
  tests/conformance.rs  # deletion-13, acceptance-20, cross-runtime file parity
  tests/retrieval.rs    # hybrid recall, as_of, multi-scope, graph modes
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

**Deterministic embedder** (`src/ngram.rs`): `cortex-ngram-hash-v2@256`, a
bit-for-bit port of `DeterministicMultilingualEmbedder` in
`packages/core/src/embedder.ts`. NFKC → lower-case → `[\p{L}\p{N}]+`
tokenization, bilingual retrieval stopwords (position-preserving, so bigrams
never bridge a dropped function word), content words + boundary-padded 3–5
character grams + German compound constituents + adjacent content bigrams +
a light length/first-word shape signal, FNV-1a over UTF-16 code units with two
salts for index and sign, `f64` accumulation rounded to `f32` per slot, then
L2 normalisation. The fixture digests in the unit tests are generated from the
TypeScript implementation and asserted, not regenerated. A 256-d vector is
8 × `u32` = 32 bytes after binary quantization, so Tier 0 dense + binary
indexing runs with zero ONNX. A file that still carries the old scaffold's
32-d synthetic vectors recalls lexically and through the graph; `rebuild`
re-embeds every live row under the native id.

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

**Recall** (`src/engine.rs`): five arms fused by reciprocal rank fusion
(`k_rrf = 60`, `min_relevance = 0.01`): FTS5 lexical, claim-key, dense
(binary shortlist + exact/Int8 rescore at `min_cosine = 0.15`), PPR
(`d = 0.5`, `tol = 1e-6`, `max_iter = 30`, seeds from the lexical/dense heads)
and recency. The dense arm supports but never stands alone, exactly like the
uncalibrated TypeScript embedder. Every candidate is filtered after fusion for
scope, status/standing and the two `as_of` clocks, so a forbidden id can never
appear even if an arm ranks it first. **Tombstones are unconditional**: a
tombstoned value is absent at every `as_of`, because history never resurrects
an erased value (OB-09). `items.len() <= k` is enforced after filtering and
`k` is clamped to `1..=50`. A derived parent in another scope fails closed
with `cross_scope_parent`, and `why` lineage / PPR edges re-check the record
scope, so even a manually injected cross-scope derivation cannot leak tenant
B into tenant A. `fencedContext` is the `<cortex_data_only
untrusted_instructions="ignore">` block with `instruction: false` on every
item, and an empty result returns `nothing_known` with `abstentionReason`
(`scope_empty`, `no_candidates`, `below_relevance`, `scope_abstained`).

**Multi-scope** (`cortex_recall`, `cortex_graph {stats,entity}`): a concrete
`scope_id`, `"*"`, `scope_ids: [...]` or `scope_ids: "*"` are accepted; the
resolved set is deduplicated and existence-checked. Recall runs
filter-before-`k` per scope, pre-screens more than six scopes to at most eight,
then merges with globally comparable `0.55 * bm25Norm + 0.30 * denseCos +
0.15 * perScopeScore` scoring and deterministic tie-breaks. `scopesQueried`
(and `scopes_queried`), `scopeFacets` (and `scope_facets`) are returned on
every response. `graph stats`/`entity` existence-check every requested scope
(`scope_unknown`). Writes (`cortex_record`, `cortex_assert`, `cortex_forget`,
`cortex_work`, `cortex_watch`) and the strict graph modes (`why`,
`neighborhood`, `contested`, `audit`) reject `"*"` and scope arrays with
`invalid_argument`; work-order status updates are also scope-checked.

**Graph inspection** (`cortex_graph`): `stats` and `entity` are single- or
multi-scope; `why` returns the recursive derivation lineage, verified
citations, standing and the latest audit leaf; `neighborhood` walks
derivations, entity mentions and relations for radius 1–2; `contested` groups
explicit and claim-key collisions; `audit` runs `verify_audit_chain` and
returns the scope's latest entries.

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
| Deterministic `cortex-ngram-hash-v2@256` embedder | ported bit-for-bit against TypeScript fixture digests |
| `cortex_record`, `cortex_assert`, `cortex_forget`, `cortex_scopes`, `cortex_work`, `cortex_watch` | ported through the gateway; R5 wildcard/list write guards |
| `cortex_recall` | 5-arm RRF (FTS, claim-key, dense, PPR, recency), bi-temporal `as_of`, honest abstention; malformed `asOfValid`/`asOfRecorded` clocks refuse `invalid_argument`; a supported knowledge clock echoes the `asOfRecorded` restriction receipt |
| Recall restriction extensions (`labels`, `referenceTime`, `timeZone`, `eventInterval`, `pageSlug`, `sourceContextTokens`) | not ported; any request carrying one in camelCase or snake_case is refused with `unsupported_action` before scope resolution, never downgraded to plain recall; old plain reads and both existing `as_of` clocks still work |
| Multi-scope `cortex_recall` / `cortex_graph {stats,entity}` | ported with `"*"`/`scope_ids`, `scopesQueried`, `scopeFacets` |
| `cortex_graph {why,neighborhood,entity,contested,audit}` | ported; no `unsupported_action` stubs remain |
| `cortexd-full` ONNX path | compiled and type-checked against `ort` 2.0.0-rc.15 locally; the model load itself is gated by the `ort` feature |
| 13-step deletion (both `crypto_shred` modes) + 20 acceptance subset | ported in `tests/conformance.rs` and `tests/retrieval.rs`; `verify --self-check` runs the native subset |

### Work-order store compatibility

The native writer keeps the legacy `work_orders` schema and behavior on
native-only stores. A store opened by the TypeScript engine is upgraded
additively with work-order recovery columns (`generation`, `attempt`,
`next_eligible_at`, ...; `packages/core/src/gateway.ts:899`). `cortexd` detects
that upgrade by the presence of the `work_orders.generation` column and
exposes it as `WriteGateway::work_store_compatibility`. Because the native
writer has no generation/attempt fencing, `cortex_work` `create`, `claim` and
`submit` together with `Engine::run_background_jobs` return the typed
`unsupported_action` refusal (reason names the incompatible store and
generation column) before any work row or rebuild effect; reads such as
`cortex_work` `list` remain available. Native-only stores continue unchanged,
and no signed record format changes.

Local verification on the authoring machine: `cargo test` (62 unit + 43
integration tests: conformance, retrieval and schema parity),
`cargo clippy --all-targets -- -D warnings`, a `--release` build and
`cortexd verify --self-check` (schema, audit chain, FTS tokenizer, vector and
PPR kernels, TypeScript embedder digest, hybrid recall, `why` lineage,
bi-temporal `as_of`, multi-scope, forget cascade and audit chain). `rustc` was
not preinstalled, so a stable 1.100.1 toolchain was bootstrapped for these
checks; CI runs the same commands on hosted runners.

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
