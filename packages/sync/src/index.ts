/**
 * `@mocaos/cortex-sync` — replica replication transports for Cortex v2.
 *
 * Carries signed `SyncBundle`s **and** monotonic tombstones between machines,
 * so a deletion on one replica reaches every other copy and each receiver
 * returns an Ed25519-signed `DeletionReceipt` proving it applied the tombstone.
 *
 * Zero runtime dependencies beyond `@mocaos/cortex-core` and `node:*` builtins.
 */

export {
  bundleContentHash,
  bundleWatermark,
  coerceSyncBundle,
  countBundleRecords,
  createDeletionReceipt,
  deletionReceiptId,
  exporterDescriptor,
  publicPrincipal,
  verifyDeletionReceipt,
  type DeletionReceipt,
  type DeletionReceiptBody,
  type NewDeletionReceipt,
  type PeerBundle,
  type ResidencyPolicy,
  type SyncDirection,
  type SyncExporterDescriptor,
  type SyncPullOutcome,
  type SyncPushOptions,
  type SyncPushOutcome,
  type SyncRunResult,
  type SyncTransport,
  type SyncTransportKind,
} from "./types.ts";

export {
  FilesystemSyncTransport,
  safeName as filesystemSafeName,
  writeAtomic,
  type FilesystemSyncTransportOptions,
} from "./fs-transport.ts";

export {
  HttpPeerSyncTransport,
  type HttpPeerSyncTransportOptions,
} from "./http-transport.ts";

export {
  S3ObjectSyncTransport,
  encodeRfc3986,
  formatAmzDate,
  signAwsV4Request,
  type AwsCredentials,
  type S3ObjectSyncTransportOptions,
  type SigV4Input,
  type SigV4Result,
} from "./s3-transport.ts";

export {
  ReplicaSyncCoordinator,
  verifyReceiptBatch,
  type ReplicaSyncCoordinatorOptions,
} from "./loop.ts";
