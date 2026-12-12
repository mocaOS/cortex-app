/**
 * Shared encrypted-exchange engine behind `FilesystemSyncTransport` and
 * `S3ObjectSyncTransport`.
 *
 * Both transports differ only in *where* bytes land; the segment semantics are
 * identical (doc 11 §5.4), so they share one implementation:
 *
 * 1. push: seal the **tombstones** stream first, then the full bundle as the
 *    **records** stream, chained through `prevSegmentHash`; publish an opaque
 *    head named by `authorHash`;
 * 2. pull: read every peer head, fetch all `tombstones` segments **before** any
 *    `records` segment, verify the Ed25519 seal, decrypt with the scope key,
 *    and quarantine segment-layer equivocation instead of applying it.
 *
 * Every key is `sha256(...)`: no plaintext scope id, scope name, title or
 * evidence body reaches an object key, a head, a segment or a receipt slot.
 */

import {
  canonicalize,
  CortexError,
  sha256Hex,
  type SyncBundle,
} from "@mocaos/cortex-core";

import {
  SegmentEquivocationGuard,
  openSyncBlob,
  openSyncSegment,
  sealSyncBlob,
  sealSyncSegment,
  syncAuthorHash,
  syncScopeHash,
  tombstoneSliceBundle,
  type SealedSyncBlob,
  type SyncEncryptionOptions,
  type SyncSegmentEnvelope,
  type SyncSegmentStream,
} from "./segment.ts";
import {
  bundleContentHash,
  bundleWatermark,
  coerceSyncBundle,
  countBundleRecords,
  type DeletionReceipt,
  type PeerBundle,
  type SyncPullOutcome,
  type SyncPushOutcome,
} from "./types.ts";

/** Signed-head schema (doc 11 §5.2 head object, hashed name). */
export const SYNC_SEGMENT_HEAD_SCHEMA = "cortex/sync-head@1";

/**
 * Minimal object store the exchange needs. Keys are relative to the scope's
 * encrypted root (`<dir>/segments/<scopeHash>` or
 * `s3://<bucket>/<prefix>/v1/scopes/<scopeHash>`); a store never sees plaintext.
 */
export interface SegmentObjectStore {
  list(prefix: string): Promise<string[]>;
  read(key: string): Promise<string | undefined>;
  write(key: string, body: string): Promise<void>;
}

/** Mutable per-author pointer, themselves hashed and opaque. */
export interface EncryptedScopeHead {
  version: 1;
  schema: typeof SYNC_SEGMENT_HEAD_SCHEMA;
  scopeHash: string;
  authorHash: string;
  /** Highest local watermark observed when this head was written. */
  seq: number;
  recordsSeqTo: number | null;
  recordsSegmentHash: string | null;
  recordsHash: string | null;
  tombstonesSeqTo: number | null;
  tombstonesSegmentHash: string | null;
  tombstonesHash: string | null;
  region: string;
  updatedAt: number;
}

export interface EncryptedSegmentExchangeOptions {
  scopeId: string;
  replicaId: string;
  region: string;
  encryption: SyncEncryptionOptions;
  store: SegmentObjectStore;
  now?: () => number;
}

interface StreamState {
  recordsHash?: string | null;
  tombstonesHash?: string | null;
}

export class EncryptedSegmentExchange {
  readonly scopeHash: string;
  readonly authorHash: string;

  private readonly scopeId: string;
  private readonly replicaId: string;
  private readonly region: string;
  private readonly encryption: SyncEncryptionOptions;
  private readonly store: SegmentObjectStore;
  private readonly now: () => number;
  private readonly guard = new SegmentEquivocationGuard();
  private readonly peerState = new Map<string, StreamState>();
  private readonly seenReceipts = new Set<string>();

  constructor(options: EncryptedSegmentExchangeOptions) {
    if (!options.encryption.signer.privateKeyPem) {
      throw new Error("EncryptedSegmentExchange: signer has no private key");
    }
    this.scopeId = options.scopeId;
    this.replicaId = options.replicaId;
    this.region = options.region;
    this.encryption = options.encryption;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.scopeHash = syncScopeHash(options.scopeId);
    this.authorHash = syncAuthorHash(options.replicaId);
  }

  async push(bundle: SyncBundle): Promise<SyncPushOutcome> {
    if (bundle.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `bundle scope ${bundle.scopeId} does not match transport scope ${this.scopeId}`,
      );
    }
    const objectHash = sha256Hex(canonicalize(bundle));
    const watermark = bundleWatermark(bundle);
    const existing = await this.readHead(this.authorHash);
    const head: EncryptedScopeHead = existing ?? {
      version: 1,
      schema: SYNC_SEGMENT_HEAD_SCHEMA,
      scopeHash: this.scopeHash,
      authorHash: this.authorHash,
      seq: 0,
      recordsSeqTo: null,
      recordsSegmentHash: null,
      recordsHash: null,
      tombstonesSeqTo: null,
      tombstonesSegmentHash: null,
      tombstonesHash: null,
      region: this.region,
      updatedAt: 0,
    };
    head.seq = Math.max(head.seq, watermark);
    head.region = this.region;
    let dirty = false;

    // Tombstones travel in their own stream, always sealed before any record
    // segment so a peer can apply the denylist first (doc 11 §5.1).
    if (bundle.tombstones.length > 0) {
      const slice = tombstoneSliceBundle(bundle);
      const seqs = bundle.tombstones
        .map((tombstone) => Math.trunc(tombstone.seq))
        .filter((seq) => Number.isFinite(seq));
      const seqTo = seqs.reduce((max, seq) => Math.max(max, seq), 0);
      const seqFrom = seqs.reduce((min, seq) => Math.min(min, seq), seqTo);
      const contentHash = bundleContentHash(slice);
      if (existing?.tombstonesHash !== contentHash || existing?.tombstonesSeqTo !== seqTo) {
        const envelope = sealSyncSegment({
          scopeId: this.scopeId,
          authorId: this.replicaId,
          stream: "tombstones",
          seqFrom: Math.max(0, seqFrom - 1),
          seqTo,
          prevSegmentHash: existing?.tombstonesSegmentHash ?? null,
          payload: slice,
          scopeKey: this.encryption.scopeKey,
          keyId: this.encryption.keyId,
          signer: this.encryption.signer,
          sealedAt: this.sealedAt(),
        });
        await this.store.write(this.segmentKey("tombstones", this.authorHash, seqTo), canonicalize(envelope));
        head.tombstonesSeqTo = seqTo;
        head.tombstonesSegmentHash = envelope.segmentHash;
        head.tombstonesHash = contentHash;
        dirty = true;
      }
    }

    const recordCount = countBundleRecords(bundle) - bundle.tombstones.length;
    if (recordCount > 0) {
      const seqTo = watermark;
      const contentHash = bundleContentHash(bundle);
      if (existing?.recordsHash !== contentHash || existing?.recordsSeqTo !== seqTo) {
        const envelope = sealSyncSegment({
          scopeId: this.scopeId,
          authorId: this.replicaId,
          stream: "records",
          seqFrom: bundle.sinceSeq,
          seqTo,
          prevSegmentHash: existing?.recordsSegmentHash ?? null,
          payload: bundle,
          scopeKey: this.encryption.scopeKey,
          keyId: this.encryption.keyId,
          signer: this.encryption.signer,
          sealedAt: this.sealedAt(),
        });
        await this.store.write(this.segmentKey("records", this.authorHash, seqTo), canonicalize(envelope));
        head.recordsSeqTo = seqTo;
        head.recordsSegmentHash = envelope.segmentHash;
        head.recordsHash = contentHash;
        dirty = true;
      }
    }

    if (dirty) {
      head.updatedAt = this.now();
      await this.store.write(this.headKey(this.authorHash), canonicalize(head));
    }
    return { seq: head.seq, hash: objectHash };
  }

  async pull(): Promise<SyncPullOutcome> {
    const heads: Array<{ authorHash: string; head: EncryptedScopeHead }> = [];
    for (const key of await this.store.list("heads/")) {
      if (!key.endsWith(".json")) continue;
      const authorHash = key.slice("heads/".length, -".json".length);
      if (!authorHash || authorHash === this.authorHash) continue;
      const head = await this.readHead(authorHash);
      if (head) heads.push({ authorHash, head });
    }
    // Deterministic order: the segment format makes ordering irrelevant for
    // correctness, but a stable pull makes cycle reports reproducible.
    heads.sort((left, right) => (left.authorHash < right.authorHash ? -1 : 1));

    let watermark = 0;
    for (const { head } of heads) watermark = Math.max(watermark, head.seq);

    const bundles: PeerBundle[] = [];

    // Phase 1 — every peer's tombstone stream, before any record segment.
    for (const { authorHash, head } of heads) {
      if (!head.tombstonesSegmentHash || head.tombstonesSeqTo === null) continue;
      if (this.peerState.get(authorHash)?.tombstonesHash === head.tombstonesSegmentHash) continue;
      const bundle = await this.readSegment(
        authorHash,
        "tombstones",
        head.tombstonesSeqTo,
        head.tombstonesSegmentHash,
        head.seq,
      );
      bundles.push({ peerReplicaId: authorHash, seq: head.seq, bundle });
      this.state(authorHash).tombstonesHash = head.tombstonesSegmentHash;
    }

    // Phase 2 — record segments, only after the denylist is on the way.
    for (const { authorHash, head } of heads) {
      if (!head.recordsSegmentHash || head.recordsSeqTo === null) continue;
      if (this.peerState.get(authorHash)?.recordsHash === head.recordsSegmentHash) continue;
      const bundle = await this.readSegment(
        authorHash,
        "records",
        head.recordsSeqTo,
        head.recordsSegmentHash,
        head.seq,
      );
      bundles.push({ peerReplicaId: authorHash, seq: head.seq, bundle });
      this.state(authorHash).recordsHash = head.recordsSegmentHash;
    }

    const receipts = await this.readReceipts();
    return { bundles, receipts, watermark };
  }

  async publishReceipt(receipt: DeletionReceipt): Promise<boolean> {
    if (receipt.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `receipt scope ${receipt.scopeId} does not match ${this.scopeId}`,
      );
    }
    const blob = sealSyncBlob({
      scopeId: this.scopeId,
      authorId: this.replicaId,
      kind: "receipt",
      payload: receipt,
      scopeKey: this.encryption.scopeKey,
      keyId: this.encryption.keyId,
      sealedAt: this.sealedAt(),
    });
    await this.store.write(
      `receipts/${this.authorHash}/${safePath(receipt.receiptId)}.json`,
      canonicalize(blob),
    );
    return true;
  }

  /** Segments quarantined for equivocation (never applied). */
  quarantinedSegments(): SyncSegmentEnvelope[] {
    return this.guard.quarantined();
  }

  private async readSegment(
    authorHash: string,
    stream: SyncSegmentStream,
    seqTo: number,
    expectedSegmentHash: string,
    peerSeq: number,
  ): Promise<SyncBundle> {
    const key = this.segmentKey(stream, authorHash, seqTo);
    const raw = await this.store.read(key);
    if (raw === undefined) {
      throw new CortexError(
        "sync.object_missing",
        `peer ${authorHash} head points at missing ${stream} segment ${seqTo}`,
      );
    }
    let envelope: SyncSegmentEnvelope;
    try {
      envelope = JSON.parse(raw) as SyncSegmentEnvelope;
    } catch {
      throw new CortexError(
        "sync.segment_corrupt",
        `peer ${authorHash} ${stream} segment ${seqTo} is not JSON`,
      );
    }
    if (envelope.segmentHash !== expectedSegmentHash) {
      throw new CortexError(
        "sync.segment_corrupt",
        `peer ${authorHash} ${stream} segment ${seqTo} does not match its head (${expectedSegmentHash})`,
      );
    }
    const authorPublicKeyPem = this.peerPublicKey(authorHash);
    if (!authorPublicKeyPem) {
      throw new CortexError(
        "sync.peer_key_mismatch",
        `no pinned Ed25519 key for peer authorHash ${authorHash}`,
      );
    }
    const opened = openSyncSegment<SyncBundle>(
      envelope,
      this.encryption.scopeKey,
      authorPublicKeyPem,
      { scopeId: this.scopeId, stream },
    );
    // Only an authentically sealed segment participates in equivocation
    // tracking; a forged blob fails the signature first.
    this.guard.observe(envelope);
    const bundle = coerceSyncBundle(opened.payload);
    if (bundle.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `peer ${authorHash} published a bundle for another scope`,
      );
    }
    if (bundleWatermark(bundle) > peerSeq) {
      // The head is the peer's monotonic pointer; a segment beyond it means the
      // head was rolled back (or the segment was replayed out of range).
      throw new CortexError(
        "sync.segment_corrupt",
        `peer ${authorHash} ${stream} segment ${seqTo} exceeds its head watermark ${peerSeq}`,
      );
    }
    return bundle;
  }

  private async readHead(authorHash: string): Promise<EncryptedScopeHead | undefined> {
    const raw = await this.store.read(this.headKey(authorHash));
    if (raw === undefined) return undefined;
    let head: EncryptedScopeHead;
    try {
      head = JSON.parse(raw) as EncryptedScopeHead;
    } catch {
      throw new CortexError("sync.segment_corrupt", `head ${authorHash} is not JSON`);
    }
    if (!head || head.schema !== SYNC_SEGMENT_HEAD_SCHEMA) {
      throw new CortexError("sync.segment_corrupt", `head ${authorHash} has an unknown schema`);
    }
    if (head.scopeHash !== this.scopeHash || head.authorHash !== authorHash) {
      throw new CortexError("sync.segment_corrupt", `head ${authorHash} binds another scope/author`);
    }
    if (!Number.isFinite(head.seq) || head.seq < 0) {
      throw new CortexError("sync.segment_corrupt", `head ${authorHash} has an invalid seq`);
    }
    return head;
  }

  private async readReceipts(): Promise<DeletionReceipt[]> {
    const out: DeletionReceipt[] = [];
    for (const key of await this.store.list("receipts/")) {
      if (!key.endsWith(".json")) continue;
      if (key.startsWith(`receipts/${this.authorHash}/`)) continue;
      const raw = await this.store.read(key);
      if (raw === undefined) continue;
      let blob: SealedSyncBlob;
      try {
        blob = JSON.parse(raw) as SealedSyncBlob;
      } catch {
        continue;
      }
      let receipt: DeletionReceipt;
      try {
        receipt = openSyncBlob<DeletionReceipt>(blob, this.encryption.scopeKey).payload;
      } catch {
        // A receipt sealed for another scope key (or corrupt) never blocks a
        // cycle; the coordinator's receipt gate decides what is missing.
        continue;
      }
      if (!receipt || typeof receipt.receiptId !== "string") continue;
      if (receipt.scopeId !== this.scopeId) continue;
      if (receipt.replicaId === this.replicaId) continue;
      if (this.seenReceipts.has(receipt.receiptId)) continue;
      this.seenReceipts.add(receipt.receiptId);
      out.push(receipt);
    }
    return out;
  }

  private peerPublicKey(authorHash: string): string | undefined {
    const pins = this.encryption.peerPublicKeys ?? {};
    for (const [id, pem] of Object.entries(pins)) {
      if (typeof pem !== "string") continue;
      if (id === authorHash) return pem;
      if (sha256Hex(id) === authorHash) return pem;
    }
    return undefined;
  }

  private state(authorHash: string): StreamState {
    let state = this.peerState.get(authorHash);
    if (!state) {
      state = {};
      this.peerState.set(authorHash, state);
    }
    return state;
  }

  private headKey(authorHash: string): string {
    return `heads/${authorHash}.json`;
  }

  private segmentKey(
    stream: SyncSegmentStream,
    authorHash: string,
    seqTo: number,
  ): string {
    const dir = stream === "tombstones" ? "tombstones" : "authors";
    return `${dir}/${authorHash}/${String(seqTo).padStart(10, "0")}.seg`;
  }

  private sealedAt(): string {
    return new Date(this.now()).toISOString();
  }
}

function safePath(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}
