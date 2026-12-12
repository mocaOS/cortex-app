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
secret is returned exactly once and only `sha256(secret)` is retained. Key
metadata (hash, scopes, revocation, `lastUsedAt`) is persisted in the hub's own
additive `hub_api_keys` table inside `--db`, so a restart keeps minted keys
working and revoked keys rejected — no plaintext secret is ever written.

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
- `role: "auditor"` sits *below* `reader` on purpose: it may read receipts,
  manifests and the SIEM export, never evidence or belief plaintext.
- `/mcp` authorizes **both** singular `scope_id` and plural `scope_ids` (array
  or `"*"`), and omitted-scope calls fan out only inside the caller's resolved
  scope allowlist; the MCP handler is clipped to those scopes and
  `enforceReplicaAccess` runs against every reachable scope, so a
  non-compliant replica cannot read payload through `cortex_recall`,
  `cortex_graph`, `cortex_watch` or `cortex_work`. `resources/read` (and
  subscribe) URIs are parsed and enforced the same way:
  `cortex://scope/<scope>/…` and `cortex://belief/<id>/why` are scope-checked
  and replica-checked, `cortex://scopes` / `cortex://stats` stay readable,
  `cortex://audit/verify` requires auditor/curator/admin, and unknown or
  malformed (traversal, encoded separators) URIs fail closed. By-id tool
  targets (`cortex_work` `id`, `cortex_graph`/`cortex_forget`
  `belief_id`/`evidence_id`, `cortex_watch` ids) are resolved to their real
  scope, authorized and replica-enforced; a conflicting decoy `scope_id` is
  `403 scope_violation`.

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
| `GET\|POST /v1/graph`, `/v1/work`, `/v1/watch` | reader/writer | direct ids scope-checked; replica compliance enforced |
| `GET\|POST /v1/scopes` | reader/writer | filtered inventory |
| `GET /v1/sync/export`, `POST /v1/sync/import` | reader/writer | signed bundles; replica residency + compliance enforced |
| `GET\|POST /v1/sync/receipts` | reader/writer (auditor may read) | verified `DeletionReceipt`s; a verified receipt satisfies erasure deadlines |
| `GET /v1/curator/pending`, `POST /v1/approve` | curator | off-agent human approval |
| `POST /v1/hub/erasure-certificate` | curator/admin | crypto-shred + sealed certificate + per-replica deadlines |
| `GET /v1/hub/erasure-requests` | reader/writer/auditor | payload-free erasure manifest (metadata + subject + per-replica receipt status) |
| `GET\|POST /v1/hub/replicas` | curator/admin | registered replicas, region and held scopes |
| `GET\|POST /v1/hub/residency` | curator/admin | declare/read `scope.policy.residency` |
| `GET /v1/audit/siem` | auditor/curator/admin | content-free NDJSON audit export |
| `GET /metrics` | admin | Prometheus text exposition 0.0.4 |
| `GET\|POST\|DELETE /v1/admin/keys[/:keyId]` | admin | mint / list / revoke (durable) |
| `POST /mcp` | reader/writer | tool args scope-checked; replica compliance enforced |
| `GET /ui` | public | Inspector workbench |

## GDPR erasure certificate

`POST /v1/hub/erasure-certificate` runs `forget(..., cryptoShred: true)`,
derives the hub's signed `DeletionReceipt`, verifies each `replicaReceipts[]`
entry (content address + Ed25519 signature against the registered replica
principal + this scope's tombstone), then seals `cortex/erasure-certificate@1`
with the audit-chain result and a hub signature. `verifyErasureCertificate()`
re-verifies the certificate, hub receipt and every replica receipt **offline**
with public keys only.

## Replica registry and `hub.erasure_receipt`

Register every replica that holds a scope before compliance mode is used:

```bash
curl -s localhost:7420/v1/hub/replicas \
  -H "x-api-key: $CURATOR" -H 'content-type: application/json' \
  -d '{"replicaId":"rep-eu-1","principalId":"pr_replica_eu","scopeIds":["org:finance"],"region":"eu-west-1"}'
```

Each erasure certificate then records a hub-authoritative deadline
(`receiptDeadlineHours`, default `72`) for **every registered replica holding
the scope** at seal time (the holder list is a snapshot; replicas registered
later are not retroactively bound to earlier requests) and reports per replica:

- `verified` — a signed positive `DeletionReceipt`, or an explicit negative
  receipt (`targets: []`, `reason: "never_held"`); silence is never a receipt.
  `replicas.verified` counts **distinct registered replicas**, so duplicate
  receipts and receipts from unregistered replicas never inflate it.
- `pending` — the deadline is still open.
- `non_compliant` — the deadline was missed. Reads of that scope attributed to
  the replica are refused on `POST /v1/recall`, `GET|POST /v1/graph`,
  `GET /v1/sync/export`, `POST /mcp` (payload tools, including
  `cortex_recall`, `cortex_graph`, `cortex_watch`, `cortex_work`) and
  `GET|POST /v1/work` / `/v1/watch` with **403 `replica_non_compliant`** until
  a verified receipt lands via `POST /v1/sync/receipts`; then the replica
  returns to `compliant` and reads succeed again.

Receipt provenance is bound to the registry: a receipt for a registered replica
**must** be signed by that replica's `principalId` (`403
sync.receipt_principal_mismatch` otherwise), and `POST /v1/sync/receipts`
rejects receipts from unregistered replicas (`403 replica_unknown`). The
certificate endpoint still accepts an unregistered replica's receipt as
offline-verifiable evidence, but it never counts toward compliance.

Attribution is explicit: a key minted with `replicaId` is authoritative, and an
`X-Cortex-Replica-Id` header that conflicts with it is `403 replica_mismatch`
(never an override); a key bound to an unregistered replica fails closed with
`403 replica_unknown`. An unbound key may name any registered replica.

`GET /v1/hub/erasure-requests?scope=…` prints the same **payload-free**
erasure manifest — request metadata (scope, tombstone, subject, deadlines) plus
per-replica receipt status (`verified` / `pending` / `non_compliant`), never
evidence or belief content — and is readable by `reader`, `auditor`, `curator`
and `admin`, matching doc 11 §4.2.

## Residency (`hub.residency`)

Declare the regions a scope may land in:

```bash
curl -s localhost:7420/v1/hub/residency \
  -H "x-api-key: $CURATOR" -H 'content-type: application/json' \
  -d '{"scope":"org:finance","regions":["eu"]}'
```

`"eu"` matches `eu` and `eu-west-1`-style regions; `"any"` disables the
restriction. A registered replica whose region is not allowed is refused a
`GET /v1/sync/export` on that scope with **403 `residency_violation`**;
unattributed hub reads are unaffected.

## SIEM audit export

`GET /v1/audit/siem?scope=<id>&afterSeq=<n>&limit=<1..1000>` (auditor, curator
or admin) returns `application/x-ndjson`: one content-free hash-chain entry per
line (`seq`, `scopeId`, `entryType`, `targetId`, `payloadHash`, `prevHash`,
`entryHash`, `signedBy`, `signature`, `createdAt`) followed by a final
hub-signed `cortex/audit-siem-checkpoint@1` line. No evidence or belief
plaintext and no `metadata_json` — hashes and audit rows only. Paginate with
`afterSeq` (also returned as `x-cortex-next-seq`).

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

- The key registry persists in the hub's own additive tables
  (`hub_api_keys`, `hub_replicas`, `hub_erasure_requests`,
  `hub_erasure_replicas`, `hub_scope_residency`) inside `--db`. Core tables and
  `user_version` are untouched; only `sha256(secret)` is ever stored. A
  `HubAuth` constructed without a `db` stays in-memory.
- TLS terminates in front of the hub (reverse proxy / service mesh). The hub
  speaks plain HTTP/1.1 and never trusts `X-Forwarded-*` for identity.
- Residency and blind-hub operation are sync-time properties (doc 11 §4.3,
  §5.5); the hub operator can read payloads unless a later blind-hub mode is
  enabled.
