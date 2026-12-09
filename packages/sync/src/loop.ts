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
  type DeletionReceipt,
  type ResidencyPolicy,
  type SyncDirection,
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
      if (existing) continue;
      this.engine.registerPrincipal(peer);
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

    if (pulls) {
      try {
        const pulled = await transport.pull();
        result.receiptsReceived = pulled.receipts.length;
        result.watermark = Math.max(result.watermark, pulled.watermark);
        for (const peer of pulled.bundles) {
          const imported = await this.engine.importSyncBundle(peer.bundle, this.signer);
          result.pulled += countBundleRecords(peer.bundle);
          result.tombstonesApplied += imported.tombstonesImported;
          await this.publishReceipts(transport, peer.bundle, result);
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
