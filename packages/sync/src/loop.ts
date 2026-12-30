/**
 * `ReplicaSyncCoordinator` — owns the sync *policy* around pluggable transports.
 *
 * One cycle, per transport:
 * 1. enforce `ResidencyPolicy` against the transport's region
 *    (`sync.residency_violation` when a scope may not land there);
 * 2. pull every peer bundle newer than the last watermark and import it;
 * 3. for each tombstone a pulled bundle applied, sign a `DeletionReceipt` and
 *    publish it back through the same transport;
 * 4. export local records written since the last *pushed* local sequence and
 *    push them (transports dedupe content-addressed writes).
 *
 * Push and pull watermarks are deliberately separate: peer sequence numbers
 * come from a different replica and must never be used as a local export cursor.
 */

import {
  CortexError,
  type CortexEngine,
  type PrincipalKeypair,
  type SyncBundle,
} from "@mocaos/cortex-core";

import {
  countBundleRecords,
  createDeletionReceipt,
  exporterDescriptor,
  publicPrincipal,
  verifyDeletionReceipt,
  type DeletionReceipt,
  type ResidencyPolicy,
  type SyncDirection,
  type SyncPullAck,
  type SyncRunResult,
  type SyncTransport,
} from "./types.ts";

export interface ReplicaSyncCoordinatorOptions {
  engine: CortexEngine;
  replicaId: string;
  scopeId: string;
  signer: PrincipalKeypair;
  transports: SyncTransport[];
  /** Residency guard; omit to allow every transport region. */
  residency?: ResidencyPolicy;
  /** Default direction for `run()` / the background loop. Defaults to `both`. */
  direction?: SyncDirection;
  /** Background cadence for `start()`. Defaults to 60_000 ms. */
  intervalMs?: number;
  /** Public-only peer principals registered before import (pin verification). */
  peerPrincipals?: PrincipalKeypair[];
  /** Optional explicit peer replica ids for impact/offline copy projections. */
  peerReplicaIds?: string[];
  onResult?: (result: SyncRunResult) => void | Promise<void>;
  onError?: (error: unknown, transport?: SyncTransport) => void;
  now?: () => number;
}

export class ReplicaSyncCoordinator {
  private readonly engine: CortexEngine;
  private readonly replicaId: string;
  private readonly scopeId: string;
  private readonly signer: PrincipalKeypair;
  private readonly transports: SyncTransport[];
  private readonly residency?: ResidencyPolicy;
  private readonly direction: SyncDirection;
  private readonly intervalMs: number;
  private readonly peerPrincipals: PrincipalKeypair[];
  private readonly peerReplicaIds: string[];
  private readonly onResult?: (result: SyncRunResult) => void | Promise<void>;
  private readonly onError?: (error: unknown, transport?: SyncTransport) => void;
  private readonly now: () => number;

  /** Last local sequence pushed per transport (export cursor). */
  private readonly pushedSeq = new Map<string, number>();
  private readonly emittedReceipts = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private stopped = true;

  constructor(options: ReplicaSyncCoordinatorOptions) {
    if (!options.engine) throw new Error("ReplicaSyncCoordinator: engine is required");
    if (!options.replicaId) throw new Error("ReplicaSyncCoordinator: replicaId is required");
    if (!options.scopeId) throw new Error("ReplicaSyncCoordinator: scopeId is required");
    if (!options.signer) throw new Error("ReplicaSyncCoordinator: signer is required");
    if (!Array.isArray(options.transports) || options.transports.length === 0) {
      throw new Error("ReplicaSyncCoordinator: at least one transport is required");
    }
    this.engine = options.engine;
    this.replicaId = options.replicaId;
    this.scopeId = options.scopeId;
    this.signer = options.signer;
    this.transports = [...options.transports];
    this.residency = options.residency;
    this.direction = options.direction ?? "both";
    this.intervalMs = Math.max(1, options.intervalMs ?? 60_000);
    this.peerPrincipals = (options.peerPrincipals ?? []).map(publicPrincipal);
    this.peerReplicaIds = [...(options.peerReplicaIds ?? [])].filter(
      (id) => typeof id === "string" && id.length > 0 && id !== options.replicaId,
    );
    this.onResult = options.onResult;
    this.onError = options.onError;
    this.now = options.now ?? Date.now;
  }

  /** Run one cycle across every transport, returning one result per transport. */
  async run(direction: SyncDirection = this.direction): Promise<SyncRunResult[]> {
    this.registerPeerPrincipals();
    const results: SyncRunResult[] = [];
    for (const transport of this.transports) {
      // Residency is a hard gate: a forbidden target aborts the whole cycle.
      this.assertResidency(transport);
      results.push(await this.syncTransport(transport, direction));
    }
    return results;
  }

  /** Start the background interval loop (immediate first cycle + every interval). */
  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  /** Stop the background loop; an in-flight cycle finishes. */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  get running(): boolean {
    return this.timer !== undefined;
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      const results = await this.run();
      for (const result of results) {
        await this.onResult?.(result);
      }
    } catch (error) {
      this.onError?.(error);
    } finally {
      this.ticking = false;
    }
  }

  private registerPeerPrincipals(): void {
    for (const peer of this.peerPrincipals) {
      const existing = this.engine.getPrincipal(peer.principalId);
      if (!existing) this.engine.registerPrincipal(peer);
      // Principal ids are not replica ids; keep only a fallback marker that the
      // impact projection drops as soon as a real replica id/ack is observed.
      this.recordPeerState({
        replicaId: peer.principalId,
        lastSeenAt: this.now(),
        lastSeq: 0,
        fallback: true,
      });
    }
  }

  /** Optional additive engine hooks (kept structural for old core doubles). */
  private impactEngine(): CortexEngine & {
    recordSyncPeerState?: (input: {
      scopeId?: string;
      replicaId: string;
      lastSeq?: number;
      lastSeenAt?: number;
      lastVerifiedRevision?: string;
      fallback?: boolean;
    }) => void;
    recordSyncReceipt?: (receipt: DeletionReceipt) => boolean;
  } {
    return this.engine as CortexEngine & {
      recordSyncPeerState?: (input: {
        scopeId?: string;
        replicaId: string;
        lastSeq?: number;
        lastSeenAt?: number;
        lastVerifiedRevision?: string;
        fallback?: boolean;
      }) => void;
      recordSyncReceipt?: (receipt: DeletionReceipt) => boolean;
    };
  }

  private recordPeerState(input: {
    replicaId: string;
    lastSeq?: number;
    lastSeenAt?: number;
    lastVerifiedRevision?: string;
    fallback?: boolean;
  }): void {
    if (!input.replicaId || input.replicaId === this.replicaId) return;
    const hook = this.impactEngine().recordSyncPeerState;
    if (typeof hook === "function") {
      try {
        hook.call(this.engine, { scopeId: this.scopeId, ...input });
      } catch {
        /* additive state; a legacy engine keeps syncing */
      }
    }
  }

  private discoverPeerReplicaIds(transport: SyncTransport): string[] {
    const found = new Set<string>();
    const seen = new WeakSet<object>();
    const add = (value: unknown): void => {
      if (typeof value !== "string") return;
      const trimmed = value.trim();
      if (trimmed.length === 0 || trimmed === this.replicaId) return;
      if (!/^[A-Za-z0-9._:-]+$/u.test(trimmed)) return;
      if (/^human:|^agent:|^curator:|^service:/u.test(trimmed)) return;
      found.add(trimmed);
    };
    const inspect = (value: unknown, depth: number): void => {
      if (!value || typeof value !== "object" || depth > 3) return;
      if (seen.has(value as object)) return;
      seen.add(value as object);
      if (value instanceof Map) {
        for (const key of value.keys()) add(key);
        return;
      }
      if (value instanceof Set) {
        for (const entry of value.values()) {
          if (typeof entry === "string" && /replica/iu.test(entry)) add(entry);
        }
        return;
      }
      const record = value as Record<string, unknown>;
      if (Array.isArray(record["peerReplicaIds"])) {
        for (const id of record["peerReplicaIds"] as unknown[]) add(id);
      }
      if (typeof record["knownPeerReplicaIds"] === "function") {
        try {
          const listed = (record["knownPeerReplicaIds"] as () => unknown)();
          if (Array.isArray(listed)) for (const id of listed) add(id);
        } catch {
          /* optional discovery */
        }
      }
      for (const key of Object.keys(record)) {
        const child = record[key];
        if (key === "hub" || key === "peers" || key === "offlineReplicas" || key === "replicas") {
          inspect(child, depth + 1);
        } else if (child instanceof Map || child instanceof Set) {
          inspect(child, depth + 1);
        } else if (key === "transport" || key === "transports" || key === "store" || key === "exchange") {
          inspect(child, depth + 1);
        }
      }
    };
    inspect(transport, 0);
    return [...found].sort();
  }

  private recordTransportPeers(transport: SyncTransport): void {
    for (const replicaId of this.peerReplicaIds) {
      this.recordPeerState({ replicaId, lastSeenAt: this.now(), lastSeq: 0 });
    }
    for (const replicaId of this.discoverPeerReplicaIds(transport)) {
      this.recordPeerState({ replicaId, lastSeenAt: this.now(), lastSeq: 0 });
    }
  }

  private verifyAndRecordReceipts(
    transport: SyncTransport,
    receipts: readonly DeletionReceipt[],
  ): { verified: DeletionReceipt[]; failed: number } {
    if (receipts.length === 0) return { verified: [], failed: 0 };
    const pinned = new Map<string, string>();
    for (const peer of this.peerPrincipals) pinned.set(peer.principalId, peer.publicKeyPem);
    const verified: DeletionReceipt[] = [];
    let failed = 0;
    for (const receipt of receipts) {
      const registered = this.engine.getPrincipal(receipt.signedBy)?.publicKeyPem;
      const candidates = [
        ...(pinned.get(receipt.signedBy) ? [pinned.get(receipt.signedBy) as string] : []),
        ...(registered ? [registered] : []),
        ...pinned.values(),
      ];
      const ok = candidates.some((pem) => {
        try {
          return verifyDeletionReceipt(receipt, pem);
        } catch {
          return false;
        }
      });
      if (!ok) {
        failed += 1;
        continue;
      }
      verified.push(receipt);
      const hook = this.impactEngine().recordSyncReceipt;
      if (typeof hook === "function") {
        try {
          hook.call(this.engine, receipt);
        } catch {
          /* additive state; a legacy engine keeps syncing */
        }
      }
    }
    return { verified, failed };
  }

  private recordVerifiedReceiptStates(receipts: readonly DeletionReceipt[]): void {
    for (const receipt of receipts) {
      this.recordPeerState({
        replicaId: receipt.replicaId,
        lastSeq: receipt.seq,
        lastSeenAt: receipt.appliedAt,
      });
    }
  }

  private async reconcileAfterPull(
    bundles: readonly SyncBundle[],
  ): Promise<void> {
    const engineAny = this.engine as unknown as {
      reconcileAfterSyncImport?: (input: {
        scopeId: string;
        bundles: readonly SyncBundle[];
      }) => void | Promise<void>;
      invalidateAfterImpactWrite?: (scopeId: string) => void;
      cascadeUnsupportedBeliefs?: (scopeId: string, now: number) => string[];
      rebuildFromEvidence?: (scopeId?: string, signer?: PrincipalKeypair) => Promise<unknown>;
    };
    if (typeof engineAny.reconcileAfterSyncImport === "function") {
      const outcome = engineAny.reconcileAfterSyncImport({
        scopeId: this.scopeId,
        bundles,
      });
      if (outcome !== undefined) await outcome;
    }
    if (typeof engineAny.cascadeUnsupportedBeliefs === "function") {
      engineAny.cascadeUnsupportedBeliefs(this.scopeId, this.now());
    }
    if (typeof engineAny.invalidateAfterImpactWrite === "function") {
      engineAny.invalidateAfterImpactWrite(this.scopeId);
    }
  }

  private assertResidency(transport: SyncTransport): void {
    if (!this.residency) return;
    const allowed = this.residency.allowedRegions;
    const permitted =
      allowed.includes("*") || allowed.includes(transport.region);
    if (!permitted) {
      throw new CortexError(
        "sync.residency_violation",
        `scope ${this.scopeId} may not replicate to region ${transport.region} via ${transport.name}`,
        {
          scopeId: this.scopeId,
          transport: transport.name,
          region: transport.region,
          allowedRegions: allowed,
        },
      );
    }
  }

  private async syncTransport(
    transport: SyncTransport,
    direction: SyncDirection,
  ): Promise<SyncRunResult> {
    const startedAt = this.now();
    const result: SyncRunResult = {
      transport: transport.name,
      kind: transport.kind,
      region: transport.region,
      direction,
      pushed: 0,
      pulled: 0,
      tombstonesApplied: 0,
      receiptsPublished: 0,
      receiptsReceived: 0,
      watermark: this.pushedSeq.get(transport.name) ?? 0,
      errors: [],
      startedAt,
      finishedAt: startedAt,
    };
    const pulls = direction !== "push";
    this.recordTransportPeers(transport);

    if (pulls) {
      try {
        const pulled = await transport.pull({ staged: true });
        result.receiptsReceived = pulled.receipts.length;
        const orderedBundles = pulled.bundles
          .map((peer, index) => ({ peer, index }))
          .sort((left, right) => {
            const leftTombstone = left.peer.bundle.tombstones.length > 0 ? 0 : 1;
            const rightTombstone = right.peer.bundle.tombstones.length > 0 ? 0 : 1;
            if (leftTombstone !== rightTombstone) return leftTombstone - rightTombstone;
            if (left.peer.peerReplicaId !== right.peer.peerReplicaId) {
              return left.peer.peerReplicaId < right.peer.peerReplicaId ? -1 : 1;
            }
            if (left.peer.seq !== right.peer.seq) return left.peer.seq - right.peer.seq;
            return left.index - right.index;
          });
        const errorsBeforePull = result.errors.length;
        const pendingPeerStates: Array<{
          replicaId: string;
          lastSeq?: number;
          lastSeenAt?: number;
        }> = [];
        for (const { peer } of orderedBundles) {
          const imported = await this.engine.importSyncBundle(peer.bundle, this.signer);
          result.pulled += countBundleRecords(peer.bundle);
          result.tombstonesApplied += imported.tombstonesImported;
          await this.publishReceipts(transport, peer.bundle, result);
          pendingPeerStates.push({
            replicaId: peer.peerReplicaId,
            lastSeq: peer.seq,
            lastSeenAt: this.now(),
          });
        }
        await this.reconcileAfterPull(orderedBundles.map((entry) => entry.peer.bundle));
        const receiptsCheck = this.verifyAndRecordReceipts(transport, pulled.receipts);
        const pullErrors = result.errors.length - errorsBeforePull;
        const pullSucceeded = pullErrors === 0 && receiptsCheck.failed === 0;
        if (pullSucceeded) {
          if (transport.acknowledgePull) {
            const ack: SyncPullAck = {};
            if (pulled.bundleAcks && pulled.bundleAcks.length > 0) {
              ack.bundleAcks = [...pulled.bundleAcks];
            }
            if (pulled.receiptsAck !== undefined) {
              ack.receiptsAck = pulled.receiptsAck;
            }
            await transport.acknowledgePull(ack);
          }
          result.watermark = Math.max(result.watermark, pulled.watermark);
          for (const peerState of pendingPeerStates) {
            this.recordPeerState(peerState);
          }
          this.recordVerifiedReceiptStates(receiptsCheck.verified);
        } else if (receiptsCheck.failed > 0) {
          result.errors.push(
            `sync.receipt_required: ${receiptsCheck.failed} returned receipt(s) failed verification`,
          );
        }
      } catch (error) {
        result.errors.push(errorMessage(error));
      }
    }

    if (direction !== "pull") {
      try {
        const since = this.pushedSeq.get(transport.name) ?? 0;
        const bundle = this.engine.exportSyncBundle(this.scopeId, since, this.signer);
        const outcome = await transport.push(bundle, { exporter: exporterDescriptor(this.signer) });
        result.pushed += countBundleRecords(bundle);
        this.pushedSeq.set(transport.name, Math.max(since, outcome.seq));
        result.watermark = Math.max(result.watermark, outcome.seq);
        this.recordTransportPeers(transport);
      } catch (error) {
        result.errors.push(errorMessage(error));
      }
    }

    if (this.residency?.requireSignedReceipts && result.tombstonesApplied > result.receiptsPublished) {
      result.errors.push(
        `sync.receipt_required: ${result.tombstonesApplied} tombstone(s) applied but only ${result.receiptsPublished} signed receipt(s) published`,
      );
    }

    result.finishedAt = this.now();
    return result;
  }

  private async publishReceipts(
    transport: SyncTransport,
    bundle: SyncBundle,
    result: SyncRunResult,
  ): Promise<void> {
    if (bundle.tombstones.length === 0) return;
    if (!transport.supportsReceipts) {
      result.errors.push(
        `sync.receipt_required: transport ${transport.name} cannot publish deletion receipts`,
      );
      return;
    }
    for (const tombstone of bundle.tombstones) {
      const receipt = createDeletionReceipt(
        {
          tombstoneId: tombstone.id,
          scopeId: tombstone.scopeId,
          valueHash: tombstone.valueHash,
          replicaId: this.replicaId,
          transport: transport.kind,
          seq: tombstone.seq,
          appliedAt: this.now(),
        },
        this.signer,
      );
      if (this.emittedReceipts.has(receipt.receiptId)) {
        // Already published on an earlier cycle: the tombstone stays covered.
        result.receiptsPublished += 1;
        continue;
      }
      try {
        if (await transport.publishReceipt(receipt)) {
          this.emittedReceipts.add(receipt.receiptId);
          result.receiptsPublished += 1;
        } else {
          result.errors.push(
            `sync.receipt_required: transport ${transport.name} rejected deletion receipt`,
          );
        }
      } catch (error) {
        result.errors.push(errorMessage(error));
      }
    }
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof CortexError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/** Convenience: verify a batch of receipts against known replica keys. */
export function verifyReceiptBatch(
  receipts: DeletionReceipt[],
  publicKeys: Record<string, string>,
  verify: (receipt: DeletionReceipt, publicKeyPem: string) => boolean,
): DeletionReceipt[] {
  return receipts.filter((receipt) => {
    const pem = publicKeys[receipt.replicaId];
    return typeof pem === "string" && verify(receipt, pem);
  });
}
