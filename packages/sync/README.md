# `@mocaos/cortex-sync`

Replica replication transports for Cortex v2. Copies signed knowledge bundles
across machines, shared folders, HTTP peers and S3/R2 buckets — and, crucially,
copies **monotonic tombstones** so a deletion on one replica reaches every other
copy, with an Ed25519-signed `DeletionReceipt` back from each replica that
applied it.

Zero runtime dependencies beyond `@mocaos/cortex-core` and `node:*` builtins
(no AWS SDK, no HTTP client library).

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

### Shared-folder layout

```
<dir>/objects/<sha256>.json                        canonical signed bundle
<dir>/peers/<replicaId>.json                       { seq, hash, region, updatedAt }
<dir>/receipts/<scope>/<tombstone>--<replica>--<id>.json
```

Pointers are monotonic: a lower `seq` never overwrites a higher one, so stale
synced copies are harmless. Objects are content-addressed; a corrupt object is
rejected as `sync.object_corrupt` instead of imported.

### S3 layout

```
<prefix>/<scope>/<replica>/<seq>.json
<prefix>/<scope>/<replica>/latest.json
<prefix>/<scope>/receipts/<tombstone>--<replica>--<id>.json
```

`signAwsV4Request()` is exported and asserted against the published AWS SigV4
test vector, so interoperating with S3-compatible providers does not require
auditing an opaque SDK.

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
