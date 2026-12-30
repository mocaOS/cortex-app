/**
 * `FilesystemSyncTransport` — replica replication over any shared directory.
 *
 * The layout is deliberately boring so that NFS, Syncthing, Dropbox, rsync, a
 * git checkout or a USB stick all behave the same:
 *
 * ```
 * <dir>/objects/<sha256>.json                    content-addressed bundles
 * <dir>/peers/<replicaId>.json                   monotonic sequence pointer
 * <dir>/receipts/<scope>/<tombstone>--<replica>.json   signed DeletionReceipts
 * ```
 *
 * Every write is `<file>.tmp-<random>` followed by `renameSync`, so readers
 * only ever observe complete JSON even when two replicas write concurrently.
 * Pointers are monotonic: a lower sequence never overwrites a higher one, which
 * makes stale synced copies harmless.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import { canonicalize, CortexError, sha256Hex, type SyncBundle } from "@mocaos/cortex-core";

import { EncryptedSegmentExchange } from "./encrypted-store.ts";
import { syncScopeHash, type SyncEncryptionOptions, type SyncSegmentEnvelope } from "./segment.ts";
import {
  bundleContentHash,
  bundleWatermark,
  type DeletionReceipt,
  type PeerBundle,
  type SyncPushOptions,
  type SyncPushOutcome,
  type SyncPullAck,
  type SyncPullOptions,
  type SyncPullOutcome,
  type SyncTransport,
} from "./types.ts";

export interface FilesystemSyncTransportOptions {
  /** Shared directory (already created or created on demand). */
  dir: string;
  replicaId: string;
  scopeId: string;
  /** Residency region this shared folder lives in. Defaults to `"local"`. */
  region?: string;
  /** Human-readable transport name used in `SyncRunResult.transport`. */
  name?: string;
  now?: () => number;
  /**
   * Opt-in `cortex/sync-segment@1` encryption. When set, the transport writes
   * hashed paths under `<dir>/segments/<scopeHash>/` and stores only sealed
   * segments, opaque heads and sealed receipts — no plaintext scope id,
   * title or evidence body. Omit for the legacy plaintext layout.
   */
  encryption?: SyncEncryptionOptions;
}

interface PeerPointer {
  version: 1;
  replicaId: string;
  scopeId: string;
  seq: number;
  /** Content hash of the replicated rows: change detection. */
  hash: string;
  /** Full canonical body hash: the object file name. */
  object: string;
  region: string;
  updatedAt: number;
}

export class FilesystemSyncTransport implements SyncTransport {
  readonly kind = "fs" as const;
  readonly scopeId: string;
  readonly replicaId: string;
  readonly region: string;
  readonly name: string;
  readonly supportsReceipts = true;

  private readonly root: string;
  private readonly objectsDir: string;
  private readonly peersDir: string;
  private readonly receiptsDir: string;
  private readonly now: () => number;
  private readonly exchange?: EncryptedSegmentExchange;
  private readonly peerState = new Map<string, { seq: number; hash: string }>();
  private readonly seenReceipts = new Set<string>();
  private readonly pendingAcks = new Map<string, () => void>();
  private ackCounter = 0;

  constructor(options: FilesystemSyncTransportOptions) {
    if (!options.dir) throw new Error("FilesystemSyncTransport: dir is required");
    if (!options.replicaId) throw new Error("FilesystemSyncTransport: replicaId is required");
    if (!options.scopeId) throw new Error("FilesystemSyncTransport: scopeId is required");
    this.root = options.dir;
    this.scopeId = options.scopeId;
    this.replicaId = options.replicaId;
    this.region = options.region ?? "local";
    this.name = options.name ?? `fs:${options.dir}`;
    this.now = options.now ?? Date.now;
    this.objectsDir = join(this.root, "objects");
    this.peersDir = join(this.root, "peers");
    this.receiptsDir = join(this.root, "receipts", safeName(this.scopeId));
    if (options.encryption) {
      const segmentsDir = join(this.root, "segments", syncScopeHash(this.scopeId));
      for (const dir of ["heads", "tombstones", "authors", "receipts"]) {
        mkdirSync(join(segmentsDir, dir), { recursive: true });
      }
      this.exchange = new EncryptedSegmentExchange({
        scopeId: this.scopeId,
        replicaId: this.replicaId,
        region: this.region,
        encryption: options.encryption,
        now: this.now,
        store: {
          list: async (prefix) => listRelativeFiles(segmentsDir, prefix),
          read: async (key) => {
            const path = join(segmentsDir, key);
            return existsSync(path) ? readFileSync(path, "utf8") : undefined;
          },
          write: async (key, body, writeOptions) => {
            const path = join(segmentsDir, key);
            mkdirSync(dirname(path), { recursive: true });
            // Segments are immutable: re-writing the same bytes is an
            // idempotent retry, a different body at the same name is
            // equivocation and must never overwrite the sealed original.
            const immutable = writeOptions?.ifNoneMatch ?? key.endsWith(".seg");
            if (immutable && existsSync(path)) {
              const existing = readFileSync(path, "utf8");
              if (existing === body) return;
              throw new CortexError(
                "equivocation",
                `segment ${key} already exists with different content; refused to overwrite`,
                { key },
              );
            }
            writeAtomic(path, body);
          },
        },
      });
    } else {
      for (const dir of [this.objectsDir, this.peersDir, this.receiptsDir]) {
        mkdirSync(dir, { recursive: true });
      }
    }
  }

  /** Directory this transport reads and writes (handy for diagnostics). */
  get directory(): string {
    return this.root;
  }

  async push(bundle: SyncBundle, _options?: SyncPushOptions): Promise<SyncPushOutcome> {
    if (bundle.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `bundle scope ${bundle.scopeId} does not match transport scope ${this.scopeId}`,
      );
    }
    if (this.exchange) return this.exchange.push(bundle);
    const body = canonicalize(bundle);
    const objectHash = sha256Hex(body);
    const hash = bundleContentHash(bundle);
    const objectPath = join(this.objectsDir, `${objectHash}.json`);
    if (!existsSync(objectPath)) writeAtomic(objectPath, body);

    const seq = bundleWatermark(bundle);
    const pointerPath = join(this.peersDir, `${safeName(this.replicaId)}.json`);
    const pointer: PeerPointer = {
      version: 1,
      replicaId: this.replicaId,
      scopeId: this.scopeId,
      seq,
      hash,
      object: objectHash,
      region: this.region,
      updatedAt: this.now(),
    };
    // Monotonic pointer: never regress the sequence, but a same-sequence
    // bundle with new content (a tombstone can share a row sequence) must
    // still win, which the content hash detects.
    const existing = this.readPointer(pointerPath);
    if (!existing || existing.seq < seq || existing.hash !== hash) {
      writeAtomic(pointerPath, JSON.stringify(pointer, null, 2));
    }
    return { seq, hash: objectHash };
  }

  async pull(options?: SyncPullOptions): Promise<SyncPullOutcome> {
    if (this.exchange) return this.exchange.pull(options);
    const staged = options?.staged === true;
    const bundles: PeerBundle[] = [];
    const pendingPeers: Array<{ replicaId: string; seq: number; hash: string }> = [];
    const pendingReceiptIds = new Set<string>();
    let watermark = 0;
    for (const entry of readdirSync(this.peersDir)) {
      if (!entry.endsWith(".json")) continue;
      const pointer = this.readPointer(join(this.peersDir, entry));
      if (!pointer || pointer.scopeId !== this.scopeId) continue;
      if (pointer.replicaId === this.replicaId) continue;
      watermark = Math.max(watermark, pointer.seq);
      const seen = this.peerState.get(pointer.replicaId);
      if (seen && seen.hash === pointer.hash) continue;
      if (seen && pointer.seq < seen.seq) continue;

      const objectPath = join(this.objectsDir, `${pointer.object}.json`);
      if (!existsSync(objectPath)) {
        throw new CortexError(
          "sync.object_missing",
          `peer ${pointer.replicaId} points at missing bundle ${pointer.object}`,
        );
      }
      const body = readFileSync(objectPath, "utf8");
      if (sha256Hex(body) !== pointer.object) {
        throw new CortexError(
          "sync.object_corrupt",
          `bundle ${pointer.object} from ${pointer.replicaId} failed content addressing`,
        );
      }
      const bundle = JSON.parse(body) as SyncBundle;
      if (bundle.scopeId !== this.scopeId) {
        throw new CortexError(
          "sync.scope_mismatch",
          `peer ${pointer.replicaId} published scope ${bundle.scopeId}`,
        );
      }
      bundles.push({ peerReplicaId: pointer.replicaId, seq: pointer.seq, bundle });
      pendingPeers.push({ replicaId: pointer.replicaId, seq: pointer.seq, hash: pointer.hash });
    }

    // Receipt ids are staged too: a failed scan cannot consume any receipt.
    const receipts = this.readReceipts(pendingReceiptIds);
    if (staged) {
      const commitPeers = (items: typeof pendingPeers): void => {
        for (const item of items) {
          this.peerState.set(item.replicaId, { seq: item.seq, hash: item.hash });
        }
      };
      const bundleAcks = pendingPeers.map((item) => {
        const token = `fs:${++this.ackCounter}`;
        this.pendingAcks.set(token, () => commitPeers([item]));
        return token;
      });
      let receiptsAck: string | undefined;
      if (pendingReceiptIds.size > 0) {
        receiptsAck = `fs:${++this.ackCounter}`;
        this.pendingAcks.set(receiptsAck, () => {
          for (const id of pendingReceiptIds) this.seenReceipts.add(id);
        });
      }
      return {
        bundles,
        receipts,
        watermark,
        ...(bundleAcks.length > 0 ? { bundleAcks } : {}),
        ...(receiptsAck !== undefined ? { receiptsAck } : {}),
      };
    }
    for (const item of pendingPeers) {
      this.peerState.set(item.replicaId, { seq: item.seq, hash: item.hash });
    }
    for (const id of pendingReceiptIds) this.seenReceipts.add(id);
    return { bundles, receipts, watermark };
  }

  acknowledgePull(ack: SyncPullAck | string): void {
    if (this.exchange) {
      this.exchange.acknowledgePull(ack);
      return;
    }
    const tokens = typeof ack === "string"
      ? [ack]
      : [...(ack.bundleAcks ?? []), ...(ack.receiptsAck !== undefined ? [ack.receiptsAck] : [])];
    for (const token of tokens) {
      const action = this.pendingAcks.get(token);
      if (!action) continue;
      this.pendingAcks.delete(token);
      action();
    }
  }

  async publishReceipt(receipt: DeletionReceipt): Promise<boolean> {
    if (receipt.scopeId !== this.scopeId) {
      throw new CortexError(
        "sync.scope_mismatch",
        `receipt scope ${receipt.scopeId} does not match ${this.scopeId}`,
      );
    }
    if (this.exchange) return this.exchange.publishReceipt(receipt);
    const path = this.receiptPath(receipt);
    if (!existsSync(path)) writeAtomic(path, JSON.stringify(receipt, null, 2));
    return true;
  }

  /** Segments quarantined for equivocation in encrypted mode (never applied). */
  quarantinedSegments(): SyncSegmentEnvelope[] {
    return this.exchange?.quarantinedSegments() ?? [];
  }

  /** Receipts this replica has not observed yet (newest drop-ins). */
  private readReceipts(pendingSeen: Set<string>): DeletionReceipt[] {
    if (!existsSync(this.receiptsDir)) return [];
    const out: DeletionReceipt[] = [];
    for (const entry of readdirSync(this.receiptsDir)) {
      if (!entry.endsWith(".json")) continue;
      let receipt: DeletionReceipt;
      try {
        receipt = JSON.parse(readFileSync(join(this.receiptsDir, entry), "utf8")) as DeletionReceipt;
      } catch {
        continue;
      }
      if (!receipt || receipt.scopeId !== this.scopeId) continue;
      if (receipt.replicaId === this.replicaId) continue;
      if (this.seenReceipts.has(receipt.receiptId) || pendingSeen.has(receipt.receiptId)) continue;
      pendingSeen.add(receipt.receiptId);
      out.push(receipt);
    }
    return out;
  }

  private receiptPath(receipt: DeletionReceipt): string {
    const name = `${safeName(receipt.tombstoneId)}--${safeName(receipt.replicaId)}--${safeName(
      receipt.receiptId,
    )}.json`;
    return join(this.receiptsDir, name);
  }

  private readPointer(path: string): PeerPointer | undefined {
    if (!existsSync(path)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as PeerPointer;
      if (!parsed || typeof parsed.hash !== "string" || typeof parsed.seq !== "number") {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }
}

/** `writeAtomic` — temp file in the same directory, then `renameSync`. */
export function writeAtomic(path: string, contents: string): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, contents, { encoding: "utf8", mode: 0o644 });
  renameSync(tmp, path);
}

/** Relative POSIX paths under `root` (used by the encrypted object store). */
function listRelativeFiles(root: string, prefix: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel))) {
      const relPath = rel ? `${rel}/${entry}` : entry;
      const full = join(root, relPath);
      let directory: boolean;
      try {
        directory = statSync(full).isDirectory();
      } catch {
        continue; // a concurrent atomic replace removed it between readdir and stat
      }
      if (directory) walk(relPath);
      else if (relPath.startsWith(prefix)) out.push(relPath);
    }
  };
  walk("");
  return out.sort();
}

/** Filesystem-safe segment; keeps ids readable in shared folders. */
export function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}
