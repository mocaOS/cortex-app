# `@mocaos/cortex-hub`

The **always-on, multi-tenant institutional Team Hub** for Cortex v2. One
process, one `CortexEngine`, one Web-Standard HTTP router, many teams — with
scoped credentials, OIDC-bound principals, Prometheus metrics, curator
governance, GDPR erasure certificates and the Inspector + MCP surfaces mounted
without a build step.

The hub is not a fourth product. It is the same engine as `embedded` with an
identity binding and an always-available write authority (doc 11 §2).

## Quick start

```bash
# 0600 Ed25519 identity is created next to the DB on first start.
CORTEX_HUB_ADMIN_KEY="$(openssl rand -hex 32)" \
  bun run src/bin.ts --db .cortex/hub.db --port 7420
```

`GET /health` is public; everything else needs `X-API-Key` or a bearer token.
The admin key can mint scoped keys at `POST /v1/admin/keys`; the plaintext
secret is returned exactly once and only `sha256(secret)` is retained.

```bash
curl -s localhost:7420/v1/admin/keys \
  -H "x-api-key: $ADMIN" -H 'content-type: application/json' \
  -d '{"name":"finance-agent","role":"writer","allowedScopes":["dept:finance"],"qpm":120,"kind":"agent"}'
```

## Multi-tenant rules

- Every key has an explicit `allowedScopes` allowlist (`*` and `dept:*` are the
  only wildcards). A `dept:finance` key receives **403 `scope_violation`** on
  `dept:hr` for read, write **and** direct-id access (`forget`, `graph why`,
  work-order claim/submit).
- `GET /v1/scopes` only lists scopes the caller may touch.
- `POST /v1/curator/pending` and `POST /v1/approve` require `role === "curator"`.
  A writer or `kind: "agent"` key is `403 curator_required`.
- `gateway.model_cannot_claim_human_authority`: neither an agent-kind API key
  nor an agent-kind JWT may be minted with (or mapped to) `curator`/`admin`.
- Per-key token bucket (`qpm`); exhaustion is `429 rate_limited` with
  `Retry-After`.

## OIDC / JWT

Set `CORTEX_HUB_JWT_ISSUER` (exact allowlist, comma separated) plus
`CORTEX_HUB_JWT_HS256_SECRET` or `CORTEX_HUB_JWT_EDDSA_PUBLIC_KEY`. The verifier
accepts `HS256` and `EdDSA` only (never `none`), pins `aud="cortex"`, enforces
`exp`/`nbf` with ≤60 s skew and maps an **explicit** group allowlist onto roles
and scopes. `sub` binds to the token's `principal_id` claim or a stable derived
`pr_oidc_*` id; the IdP authenticates, the registered Ed25519 principal signs.

## Routes

| Route | Role | Notes |
|---|---|---|
| `POST /v1/record`, `/v1/assert`, `/v1/forget` | writer | scope-checked |
| `POST /v1/recall` | reader | records `cortex_hub_recall_latency_ms` |
| `GET\|POST /v1/graph`, `/v1/work`, `/v1/watch` | reader/writer | direct ids scope-checked |
| `GET\|POST /v1/scopes` | reader/writer | filtered inventory |
| `GET /v1/sync/export`, `POST /v1/sync/import` | reader/writer | signed bundles |
| `GET\|POST /v1/sync/receipts` | reader/writer | verified `DeletionReceipt`s |
| `GET /v1/curator/pending`, `POST /v1/approve` | curator | off-agent human approval |
| `POST /v1/hub/erasure-certificate` | curator/admin | crypto-shred + sealed certificate |
| `GET /metrics` | admin | Prometheus text exposition 0.0.4 |
| `GET\|POST\|DELETE /v1/admin/keys[/:keyId]` | admin | mint / list / revoke |
| `POST /mcp` | reader/writer | tool args scope-checked |
| `GET /ui` | public | Inspector workbench |

## GDPR erasure certificate

`POST /v1/hub/erasure-certificate` runs `forget(..., cryptoShred: true)`,
derives the hub's signed `DeletionReceipt`, verifies each `replicaReceipts[]`
entry (content address + Ed25519 signature against the registered replica
principal + this scope's tombstone), then seals `cortex/erasure-certificate@1`
with the audit-chain result and a hub signature. `verifyErasureCertificate()`
re-verifies the certificate, hub receipt and every replica receipt **offline**
with public keys only.

## Metrics

`GET /metrics` (admin only) exposes `cortex_hub_requests_total`,
`cortex_hub_recall_latency_ms`, `cortex_hub_evidence_total`,
`cortex_hub_beliefs_total`, `cortex_hub_tombstones_total`,
`cortex_hub_audit_valid` and `cortex_hub_sync_receipts_total`. Zero
dependencies; label values are escaped.

## Verify

```bash
bun test packages/hub/test
npx tsc --noEmit -p packages/hub/tsconfig.json
```

## Operational notes

- The key registry is in-memory in this package; pass `bootstrapKeys` at
  start-up and mint with `adminKey`, or persist `HubAuth.listKeys()` metadata in
  a deployment-specific store (hashes only, never plaintext).
- TLS terminates in front of the hub (reverse proxy / service mesh). The hub
  speaks plain HTTP/1.1 and never trusts `X-Forwarded-*` for identity.
- Residency and blind-hub operation are sync-time properties (doc 11 §4.3,
  §5.5); the hub operator can read payloads unless a later blind-hub mode is
  enabled.
