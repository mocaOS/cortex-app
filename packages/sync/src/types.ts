/**
 * Public sync vocabulary shared by every `@mocaos/cortex-sync` transport.
 *
 * A transport only moves signed `SyncBundle`s and signed `DeletionReceipt`s.
 * It never decides *what* to replicate — the `ReplicaSyncCoordinator` owns
 * scope selection, residency checks and import ordering. That split keeps each
 * transport small enough to audit and lets a replica mix, say, a shared folder
 * with an S3 bucket in one cycle.
 */

import {
  canonicalize,
  CortexError,
  sha256Hex,
  signPayload,
  verifySignature,
  type PrincipalKeypair,
  type SyncBundle,
} from "@mocaos/cortex-core";

/** Which side of a sync cycle to execute. */
export type SyncDirection = "push" | "pull" | "both";

/** Transport family. Open-ended so downstream packages can add kinds. */
export type SyncTransportKind = "fs" | "http" | "s3" | (string & {});

/**
 * Where a scope's bytes are allowed to land.
 *
 * `allowedRegions` lists the data-residency jurisdictions this replica accepts
 * (a literal `"*"` allows any). `requireSignedReceipts` demands an Ed25519
 * `DeletionReceipt` for every tombstone a peer applies — a transport that
 * cannot publish one makes the cycle fail closed instead of silently leaving
 * unconfirmed deletions behind.
 */
export interface ResidencyPolicy {
  allowedRegions: string[];
  requireSignedReceipts: boolean;
}

/**
 * Per-replica, Ed25519-signed confirmation that a monotonic tombstone was
 * applied by the receiving replica. Receipts are the audit trail that proves a
 * deletion followed *every* copy, treating a missing receipt as a blocked
 * deletion rather than a success.
 */
export interface DeletionReceipt {
  /** Content-addressed id: `sha256(canonical body + tombstoneId + replica)`. */
  receiptId: string;
  tombstoneId: string;
  scopeId: string;
  valueHash: string;
  /** Replica that applied the tombstone and signed this receipt. */
  replicaId: string;
  /** Transport through which the tombstone arrived. */
  transport: string;
  /** Tombstone sequence watermark the replica reached. */
  seq: number;
  appliedAt: number;
  signedBy: string;
  /** Ed25519 hex signature over the canonical body (this field excluded). */
  signature: string;
}

/** Receipt without its signature — the exact payload that gets signed. */
export type DeletionReceiptBody = Omit<DeletionReceipt, "signature">;

/** Fields a replica supplies when it applies a tombstone (id is derived). */
export type NewDeletionReceipt = Omit<DeletionReceiptBody, "receiptId" | "signedBy">;

/** Peer principal descriptor, mirroring the `cortex serve` sync envelope. */
export interface SyncExporterDescriptor {
  principalId: string;
  kind: string;
  publicKeyPem: string;
  keyId: string;
  machineId?: string;
  ownerPrincipalId?: string;
}

/** Bundle pulled from a peer, tagged with the replica that published it. */
export interface PeerBundle {
  peerReplicaId: string;
  seq: number;
  bundle: SyncBundle;
}

/** Result of a transport push. */
export interface SyncPushOutcome {
  /** Highest sequence the pushed bundle contained (the new local watermark). */
  seq: number;
  /** Content address (`sha256`) of the pushed canonical bundle. */
  hash: string;
}

/** Optional pull metadata. `staged: true` defers all consumption state. */
export interface SyncPullOptions {
  staged?: boolean;
}

/** Opaque consumption acknowledgement returned by a staged pull. */
export interface SyncPullAck {
  /** One opaque token per delivered bundle, index-aligned with `bundles`. */
  bundleAcks?: readonly string[];
  /** One opaque token covering the returned receipts. */
  receiptsAck?: string;
}

/** Result of a transport pull. */
export interface SyncPullOutcome {
  bundles: PeerBundle[];
  receipts: DeletionReceipt[];
  /** Highest peer sequence observed in this pull. */
  watermark: number;
  /** Staged-pull bundle acknowledgements (index-aligned with `bundles`). */
  bundleAcks?: string[];
  /** Staged-pull receipt acknowledgement token. */
  receiptsAck?: string;
}

/** Optional push metadata (peer registration descriptor). */
export interface SyncPushOptions {
  exporter?: SyncExporterDescriptor;
}

/**
 * Minimal transport contract. Implementations must be safe to call repeatedly:
 * `pull()` returns every peer bundle newer than the watermark it last saw,
 * `push()` overwrites an idempotent content-addressed slot, and
 * `publishReceipt()` is a no-op-safe drop-in.
 */
export interface SyncTransport {
  readonly kind: SyncTransportKind;
  readonly name: string;
  /** Data-residency region this transport writes to (checked by the coordinator). */
  readonly region: string;
  readonly scopeId: string;
  readonly replicaId: string;
  readonly supportsReceipts: boolean;
  push(bundle: SyncBundle, options?: SyncPushOptions): Promise<SyncPushOutcome>;
  pull(options?: SyncPullOptions): Promise<SyncPullOutcome>;
  /**
   * Commit the consumption state represented by a staged pull's opaque acks.
   * Never called before the caller durably imported the bundle and published
   * any required receipts.
   */
  acknowledgePull?(ack: SyncPullAck | string): void | Promise<void>;
  publishReceipt(receipt: DeletionReceipt): Promise<boolean>;
}

/** One transport's contribution to a sync cycle. */
export interface SyncRunResult {
  transport: string;
  kind: SyncTransportKind;
  region: string;
  direction: SyncDirection;
  /** Records (evidence + beliefs + entities + relations + tombstones) pushed. */
  pushed: number;
  /** Records pulled from peer bundles. */
  pulled: number;
  tombstonesApplied: number;
  receiptsPublished: number;
  receiptsReceived: number;
  /** Highest local sequence reached after the cycle. */
  watermark: number;
  /** Non-fatal transport/import errors, one line each. */
  errors: string[];
  startedAt: number;
  finishedAt: number;
}

/** Highest monotonic sequence present in a bundle (used as its watermark). */
export function bundleWatermark(bundle: SyncBundle): number {
  let max = Number.isFinite(bundle.sinceSeq) ? Math.max(0, Math.trunc(bundle.sinceSeq)) : 0;
  const rows: unknown[] = [...bundle.evidence, ...bundle.beliefs, ...bundle.tombstones];
  for (const row of rows) {
    const seq = (row as { seq?: unknown }).seq;
    if (typeof seq === "number" && Number.isFinite(seq) && seq > max) max = Math.trunc(seq);
  }
  return max;
}

/**
 * Content hash of the replicated rows only — stable when a peer re-exports an
 * unchanged scope with a new `exportedAt`. Used for change detection; the full
 * canonical body hash still addresses the stored object.
 */
export function bundleContentHash(bundle: SyncBundle): string {
  return sha256Hex(
    canonicalize({
      scopeId: bundle.scopeId,
      evidence: bundle.evidence,
      beliefs: bundle.beliefs,
      derivations: bundle.derivations,
      entities: bundle.entities,
      entityLinks: bundle.entityLinks,
      relations: bundle.relations,
      tombstones: bundle.tombstones,
    }),
  );
}

/** Number of replicated rows in a bundle. */
export function countBundleRecords(bundle: SyncBundle): number {
  return (
    bundle.evidence.length +
    bundle.beliefs.length +
    bundle.derivations.length +
    bundle.entities.length +
    bundle.entityLinks.length +
    bundle.relations.length +
    bundle.tombstones.length
  );
}

/**
 * Project untrusted JSON onto the exact `SyncBundle` shape.
 *
 * Envelopes from `cortex serve` add an `exporter` descriptor next to the
 * bundle; keeping only documented fields preserves the exporter's canonical
 * signature and keeps import deterministic across transports.
 */
export function coerceSyncBundle(value: unknown): SyncBundle {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CortexError("sync.invalid_bundle", "sync bundle must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const scopeId = typeof record["scopeId"] === "string" ? record["scopeId"] : "";
  if (!scopeId) throw new CortexError("sync.invalid_bundle", "bundle.scopeId is required");
  const exportedBy = typeof record["exportedBy"] === "string" ? record["exportedBy"] : undefined;
  const signature = typeof record["signature"] === "string" ? record["signature"] : undefined;
  const num = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) ? v : fallback;
  const rows = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  // D1 signs the exact temporal boundary each belief was signed with; dropping
  // it here invalidated every signed bundle whose exporter carried one.
  const signedTemporalBoundaries = coerceSignedTemporalBoundaries(
    record["signedTemporalBoundaries"],
  );
  const signedIntegrities = coerceSignedIntegrities(record["signedIntegrities"]);
  return {
    scopeId,
    sinceSeq: Math.max(0, Math.trunc(num(record["sinceSeq"], 0))),
    exportedAt: num(record["exportedAt"], Date.now()),
    ...(exportedBy ? { exportedBy } : {}),
    evidence: rows(record["evidence"]),
    beliefs: rows(record["beliefs"]),
    derivations: rows(record["derivations"]),
    entities: rows(record["entities"]),
    entityLinks: rows(record["entityLinks"]),
    relations: rows(record["relations"]),
    tombstones: rows(record["tombstones"]),
    ...(signedTemporalBoundaries !== undefined ? { signedTemporalBoundaries } : {}),
    ...(signedIntegrities !== undefined ? { signedIntegrities } : {}),
    ...(signature ? { signature } : {}),
  } as SyncBundle;
}

function coerceSignedIntegrities(
  value: unknown,
): Array<{ beliefId: string; integrity: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Array<{ beliefId: string; integrity: string }> = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const beliefId = record["beliefId"];
    const integrity = record["integrity"];
    if (typeof beliefId !== "string" || typeof integrity !== "string") continue;
    out.push({ beliefId, integrity });
  }
  return out;
}

/**
 * Project the signed `signedTemporalBoundaries` list onto its documented shape.
 *
 * `undefined` when the exporter omitted the field (pre-D1 bundle); an array
 * (possibly empty) is preserved exactly, because the exporter signed whichever
 * form it sent. Malformed entries are dropped — the signature check then fails
 * closed instead of importing an unauthenticated boundary.
 */
function coerceSignedTemporalBoundaries(
  value: unknown,
): Array<{ beliefId: string; invalidAt: number | null }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Array<{ beliefId: string; invalidAt: number | null }> = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const beliefId = record["beliefId"];
    if (typeof beliefId !== "string") continue;
    const invalidAt = record["invalidAt"];
    out.push({
      beliefId,
      invalidAt: typeof invalidAt === "number" && Number.isFinite(invalidAt) ? invalidAt : null,
    });
  }
  return out;
}

/** Public-only descriptor for bundle-signing principals. */
export function exporterDescriptor(signer: PrincipalKeypair): SyncExporterDescriptor {
  return {
    principalId: signer.principalId,
    kind: signer.kind,
    publicKeyPem: signer.publicKeyPem,
    keyId: signer.keyId,
    ...(signer.machineId ? { machineId: signer.machineId } : {}),
    ...(signer.ownerPrincipalId ? { ownerPrincipalId: signer.ownerPrincipalId } : {}),
  };
}

/** Strip a private key so a peer principal can verify but never sign for us. */
export function publicPrincipal(signer: PrincipalKeypair): PrincipalKeypair {
  return { ...signer, privateKeyPem: "" };
}

/**
 * Deterministic receipt id: content-addressed over the tombstone identity and
 * the replica that applied it. Stable across retries so drop-in files upsert.
 */
export function deletionReceiptId(
  input: Pick<NewDeletionReceipt, "tombstoneId" | "scopeId" | "valueHash" | "replicaId">,
): string {
  return sha256Hex(
    canonicalize({
      tombstoneId: input.tombstoneId,
      scopeId: input.scopeId,
      valueHash: input.valueHash,
      replicaId: input.replicaId,
    }),
  );
}

/** Sign a receipt for a tombstone this replica just applied. */
export function createDeletionReceipt(
  input: NewDeletionReceipt,
  signer: PrincipalKeypair,
): DeletionReceipt {
  if (!signer.privateKeyPem) {
    throw new Error("createDeletionReceipt: signer has no private key");
  }
  const body: DeletionReceiptBody = {
    ...input,
    receiptId: deletionReceiptId(input),
    signedBy: signer.principalId,
  };
  return {
    ...body,
    signature: signPayload(canonicalize(body), signer.privateKeyPem),
  };
}

/** Verify a receipt's Ed25519 signature against a pinned replica public key. */
export function verifyDeletionReceipt(
  receipt: DeletionReceipt,
  publicKeyPem: string,
): boolean {
  if (!receipt || typeof receipt !== "object" || typeof receipt.signature !== "string") {
    return false;
  }
  const { signature, ...body } = receipt;
  return verifySignature(canonicalize(body), signature, publicKeyPem);
}
