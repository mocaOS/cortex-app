# `@mocaos/cortex-sync`

Replica replication transports for Cortex v2. Copies signed knowledge bundles
across machines, shared folders, HTTP peers and S3/R2 buckets — and, crucially,
copies **monotonic tombstones** so a deletion on one replica reaches every other
copy, with an Ed25519-signed `DeletionReceipt` back from each replica that
applied it.

Transports also implement the opt-in `cortex/sync-segment@1` encrypted exchange
(doc 11 §5.1–§5.2): per-scope AES-256-GCM segments, X25519 + HKDF-SHA256 key
wrapping per replica, tombstones-fetched-first and segment-layer equivocation
quarantine. Omitting the `encryption` option keeps the legacy plaintext layout
byte-for-byte.

Zero runtime dependencies beyond `@mocaos/cortex-core` and `node:*` builtins
(no AWS SDK, no HTTP client library, no native addon).

```ts
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import {
  FilesystemSyncTransport,
  HttpPeerSyncTransport,
  ReplicaSyncCoordinator,
  S3ObjectSyncTransport,
} from "@mocaos/cortex-sync";

const signer = generateKeypair("machine:laptop", "machine");
const engine = new CortexEngine({ dbPath: "./cortex.db" });
engine.registerPrincipal(signer);

const coordinator = new ReplicaSyncCoordinator({
  engine,
  replicaId: "laptop",
  scopeId: "team:docs",
  signer,
  direction: "both",
  intervalMs: 30_000,
  residency: { allowedRegions: ["eu-central-1"], requireSignedReceipts: true },
  peerPrincipals: [peerPublicKeypair], // pin peers before importing
  transports: [
    new FilesystemSyncTransport({
      dir: "/mnt/shared/cortex-sync",
      replicaId: "laptop",
      scopeId: "team:docs",
      region: "eu-central-1",
    }),
    new HttpPeerSyncTransport({
      baseUrl: "https://cortex.internal:8787",
      replicaId: "laptop",
      scopeId: "team:docs",
      bearerToken: process.env.CORTEX_TOKEN,
      peerPublicKeyPem: peerPublicKeypair.publicKeyPem,
    }),
    new S3ObjectSyncTransport({
      bucket: "acme-cortex-sync",
      accessKeyId: process.env.S3_ACCESS_KEY_ID!,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
      endpoint: "https://<account>.r2.cloudflarestorage.com",
      region: "auto",
      scopeId: "team:docs",
      replicaId: "laptop",
    }),
  ],
});

coordinator.start();
// or: await coordinator.run("push" | "pull" | "both");
```

## Transports

| Transport | Medium | Tombstones | Receipts | Notes |
| --- | --- | --- | --- | --- |
| `FilesystemSyncTransport` | NFS, Syncthing, Dropbox, git, USB | yes | drop-in JSON files | atomic `renameSync`, content-addressed objects, monotonic pointers |
| `HttpPeerSyncTransport` | `cortex serve` peer | yes | `POST /v1/sync/receipts` when supported | pinned peer key, exponential backoff, Bearer/`X-API-Key` |
| `S3ObjectSyncTransport` | S3, R2, MinIO, B2 | yes | receipt objects | hand-rolled AWS SigV4 (`node:crypto` only), LIST pagination |

### Shared-folder layout (legacy, unencrypted)

```
<dir>/objects/<sha256>.json                        canonical signed bundle
<dir>/peers/<replicaId>.json                       { seq, hash, region, updatedAt }
<dir>/receipts/<scope>/<tombstone>--<replica>--<id>.json
```

Pointers are monotonic: a lower `seq` never overwrites a higher one, so stale
synced copies are harmless. Objects are content-addressed; a corrupt object is
rejected as `sync.object_corrupt` instead of imported.

### S3 layout (legacy, unencrypted)

```
<prefix>/<scope>/<replica>/<seq>.json
<prefix>/<scope>/<replica>/latest.json
<prefix>/<scope>/receipts/<tombstone>--<replica>--<id>.json
```

`signAwsV4Request()` is exported and asserted against the published AWS SigV4
test vector, so interoperating with S3-compatible providers does not require
auditing an opaque SDK.

## Encrypted segments (`cortex/sync-segment@1`)

Pass `encryption` to either transport to switch the medium to sealed segments.
The format is shared by both transports (doc 11 §5.4), so a scope can publish to
a folder and a bucket in the same cycle.

```ts
import {
  generateScopeSyncKey,
  generateSyncExchangeKeypair,
  wrapScopeKeyForReplica,
  unwrapScopeKeyForReplica,
} from "@mocaos/cortex-sync";

// 1. Create the per-scope key once, then distribute it out of band.
const scope = generateScopeSyncKey(); // { scopeKey: 32 bytes, keyId: "sk_…" }

// 2. Wrap it for a replica's X25519 exchange key (ephemeral ECDH + HKDF-SHA256).
const replicaKey = generateSyncExchangeKeypair(); // the peer generates this
const wrapped = wrapScopeKeyForReplica(scope.scopeKey, scope.keyId, replicaKey.publicKeyPem);

// 3. The replica unwraps with its own private key; the bucket never sees it.
const { scopeKey, keyId } = unwrapScopeKeyForReplica(wrapped, replicaKey.privateKeyPem);

const transport = new S3ObjectSyncTransport({
  bucket: "acme-cortex-sync",
  accessKeyId: process.env.S3_ACCESS_KEY_ID!,
  secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
  endpoint: "https://<account>.r2.cloudflarestorage.com",
  region: "auto",
  scopeId: "team:docs",
  replicaId: "laptop",
  encryption: {
    scopeKey,
    keyId,
    signer, // Ed25519 principal that seals this replica's segments
    peerPublicKeys: { "replica-b": peer.publicKeyPem }, // keyed by replica id or authorHash
  },
});
```

### Segment envelope

```ts
interface SyncSegmentEnvelope {
  schema: "cortex/sync-segment@1";
  stream: "tombstones" | "records";
  scopeHash: string;                 // sha256(scopeId)
  authorHash: string;                // sha256(principalId)
  seqFrom: number;
  seqTo: number;
  prevSegmentHash: string | null;    // per-author chain; an omission is detectable
  sealedAt: string;
  cipher: { alg: "A256GCM"; ivB64: string; tagB64: string; keyId: string };
  ciphertextB64: string;             // AES-256-GCM(canonical SyncBundle)
  signature: string;                 // Ed25519 over canonical header + sha256(ciphertext)
  segmentHash: string;               // sha256(canonical(envelope minus signature/segmentHash))
}
```

- **Nothing plaintext leaves the replica.** Object keys and paths use
  `scopeHash`/`authorHash`; heads carry only hashes, numbers, a region and a
  signature; deletion receipts are sealed with the same scope key. The bucket
  operator sees opaque blobs plus sha256 hashes, never a scope id, scope name,
  title, evidence body or replica id.
- **Metadata is authenticated.** The AES-GCM AAD binds `{schema, stream,
  scopeHash, authorHash, seqFrom, seqTo, prevSegmentHash, sealedAt, keyId}`, so a
  relay that rewrites `seqTo` breaks the tag even if it recomputes the public
  `segmentHash`. The Ed25519 seal additionally proves transport authorship
  without decrypting. The transport also requires
  `envelope.authorHash === head/path authorHash` (`sync.peer_key_mismatch`), so
  a pinned peer cannot sign a segment that claims another author's name.
- **Tombstones first, re-delivered until the whole pull succeeds.** `push()`
  seals the `tombstones` stream before the full `records` stream; `pull()`
  fetches every peer's tombstone segments before any record segment and commits
  its per-peer "seen" state only after the whole pull can return, so a failed
  record phase retries the tombstones instead of silently consuming them.
- **Immutable names, quarantine on equivocation.** Segments are named by
  `(authorHash, stream, seqTo)`. S3 writes with `If-None-Match: *`; the shared
  folder refuses to replace an existing segment with different bytes. A second
  segment at the same name with a different `segmentHash` raises
  `CortexError("equivocation")` and is held in
  `transport.quarantinedSegments()` instead of applied.
- **Heads are signed and monotonic.** `EncryptedScopeHead` is signed by the
  author (`syncHeadSigningPayload` minus `signature`), verified against the
  pinned peer key, and its `seq` may never regress: a tampered head is
  `sync.invalid_head_signature`, a rollback is `sync.head_rollback`.
- **Fail closed.** `sync.invalid_segment_signature`, `sync.segment_corrupt`,
  `sync.segment_key_mismatch` and `sync.segment_decrypt_failed` abort the
  segment; a missing or mismatched peer key is `sync.peer_key_mismatch`.
- **Key wrapping.** X25519 ECDH + HKDF-SHA256 with domain-separated
  `info = "cortex/sync-key-wrap@1:<keyId>"` and a non-empty salt derived from
  the ephemeral public key's SPKI DER (RFC 5869), then AES-256-GCM.

### Signed head

```ts
interface EncryptedScopeHead {
  version: 1;
  schema: "cortex/sync-head@1";
  scopeHash: string;
  authorHash: string;
  seq: number;
  recordsSeqTo: number | null;
  recordsSegmentHash: string | null;
  recordsHash: string | null;
  tombstonesSeqTo: number | null;
  tombstonesSegmentHash: string | null;
  tombstonesHash: string | null;
  region: string;               // transport residency, not payload
  updatedAt: number;
  signature: string;            // Ed25519 over canonical fields minus signature
}
```

### Encrypted layouts

Shared folder:

```
<dir>/segments/<scopeHash>/heads/<authorHash>.json
<dir>/segments/<scopeHash>/tombstones/<authorHash>/<seqTo10>.seg
<dir>/segments/<scopeHash>/authors/<authorHash>/<seqTo10>.seg
<dir>/segments/<scopeHash>/receipts/<replicaHash>/<receiptId>.json
```

S3-compatible bucket:

```
<prefix>/v1/scopes/<scopeHash>/heads/<authorHash>.json
<prefix>/v1/scopes/<scopeHash>/tombstones/<authorHash>/<seqTo10>.seg
<prefix>/v1/scopes/<scopeHash>/authors/<authorHash>/<seqTo10>.seg
<prefix>/v1/scopes/<scopeHash>/receipts/<replicaHash>/<receiptId>.json
```

Gates: `sync.segment_encrypted` (bucket/folder bytes contain no payload, title or
plaintext scope id; the replica still decrypts and recalls the record) and
`sync.s3_convergence` (offline divergence converges in one round, tombstones at
max seq, re-offered copies blocked, receipts verify, second sync is a no-op).

## Deletion receipts

```ts
import { createDeletionReceipt, verifyDeletionReceipt } from "@mocaos/cortex-sync";

// a replica that applied a tombstone signs this:
const receipt = createDeletionReceipt(
  { tombstoneId, scopeId, valueHash, replicaId, transport: "s3", seq, appliedAt: Date.now() },
  replicaSigner,
);

// any holder of the replica's public key can prove the deletion landed:
verifyDeletionReceipt(receipt, replicaSigner.publicKeyPem); // true
```

`receiptId` is content-addressed over `(tombstoneId, scopeId, valueHash,
replicaId)`, so retries and duplicate drops upsert the same receipt. With
`ResidencyPolicy.requireSignedReceipts`, a cycle where a tombstone applied but no
receipt could be published is reported as `sync.receipt_required` — failed
closed, not silently treated as success.

## Residency

`ResidencyPolicy.allowedRegions` is checked against each transport's declared
`region` before any bytes move; a forbidden target throws
`sync.residency_violation` and aborts the cycle. `"*"` is the explicit opt-out.
`requireSignedReceipts` additionally refuses to count a deletion as replicated
without proof.

## Design notes

- Transports move only signed `SyncBundle`s; policy lives in
  `ReplicaSyncCoordinator`.
- Push and pull cursors are separate: a peer's sequence space is never used as a
  local export cursor.
- Import is idempotent, so re-pulling after a restart is safe.
- `fetch` and `sleep` are injectable in the HTTP/S3 transports and tests are
  fully hermetic (`bun test packages/sync/test`).

## License

Apache-2.0
