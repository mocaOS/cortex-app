/**
 * Wave 53 §5 — isolated two-peer deletion impact states.
 *
 * Two real in-memory CortexEngine replicas exchange signed bundles and
 * DeletionReceipts through a pure `SyncTransport` double. The test separates:
 *
 *  - offline: the peer is cut off and still holds the old copy;
 *  - reconnected: the peer returns and applies the tombstone;
 *  - delayed acknowledgment: the receipt was signed/published by the peer but
 *    has not reached the origin replica yet;
 *  - acknowledged: the origin observes a verifiable receipt bound to its
 *    tombstone, scope, value hash and peer replica.
 *
 * A valid local deletion certificate verifies in every state, including while
 * the remote peer is offline or has not acknowledged, proving the certificate
 * alone cannot confirm remote state (DELETION_CERT_REPLICA_LIMITATIONS_NOTE).
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  DELETION_CERT_REPLICA_LIMITATIONS_NOTE,
  generateKeypair,
  issueDeletionCertificate,
  verifyDeletionCertificateOffline,
  type PrincipalKeypair,
  type SyncBundle,
} from "@mocaos/cortex-core";

import {
  ReplicaSyncCoordinator,
  bundleContentHash,
  bundleWatermark,
  createDeletionReceipt,
  verifyDeletionReceipt,
  type DeletionReceipt,
  type PeerBundle,
  type SyncPullOutcome,
  type SyncPushOutcome,
  type SyncTransport,
} from "../src/index.ts";

const SCOPE_ID = DEFAULT_PRIVATE_SCOPE_ID;
const NOW = 1_700_000_000_000;
const SECRET = "Workshop allowance for project-a: four hours through Friday.";

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

interface StoredBundle {
  version: number;
  bundle: SyncBundle;
}

/**
 * Pure in-memory shared relay behind the SyncTransport seam. It can take one
 * replica offline, hold a replica's published receipts back from peers, and
 * reject receipt publication to exercise the fail-closed residency check.
 */
class MemorySyncHub {
  private readonly peers = new Map<string, StoredBundle>();
  private readonly visible: DeletionReceipt[] = [];
  private readonly held = new Map<string, DeletionReceipt[]>();
  private readonly offlineReplicas = new Set<string>();
  private readonly holdingReplicas = new Set<string>();
  private readonly rejectingReplicas = new Set<string>();
  private version = 0;

  disconnect(replicaId: string): void {
    this.offlineReplicas.add(replicaId);
  }

  reconnect(replicaId: string): void {
    this.offlineReplicas.delete(replicaId);
  }

  isOnline(replicaId: string): boolean {
    return !this.offlineReplicas.has(replicaId);
  }

  holdReceiptPublication(replicaId: string): void {
    this.holdingReplicas.add(replicaId);
  }

  releaseHeldReceipts(replicaId: string): void {
    this.holdingReplicas.delete(replicaId);
    const pending = this.held.get(replicaId) ?? [];
    this.held.delete(replicaId);
    for (const receipt of pending) this.exposeReceipt(receipt);
  }

  rejectReceiptPublication(replicaId: string, reject = true): void {
    if (reject) this.rejectingReplicas.add(replicaId);
    else this.rejectingReplicas.delete(replicaId);
  }

  visibleReceipts(): DeletionReceipt[] {
    return this.visible.map(cloneJson);
  }

  publishBundle(replicaId: string, bundle: SyncBundle): SyncPushOutcome {
    this.version += 1;
    this.peers.set(replicaId, { version: this.version, bundle: cloneJson(bundle) });
    return { seq: bundleWatermark(bundle), hash: bundleContentHash(bundle) };
  }

  bundlesAfter(
    replicaId: string,
    seenVersions: Map<string, number>,
  ): { bundles: PeerBundle[]; watermark: number } {
    const bundles: PeerBundle[] = [];
    let watermark = 0;
    for (const [peerId, entry] of this.peers) {
      if (peerId === replicaId) continue;
      const seq = bundleWatermark(entry.bundle);
      watermark = Math.max(watermark, seq);
      if (entry.version <= (seenVersions.get(peerId) ?? 0)) continue;
      seenVersions.set(peerId, entry.version);
      bundles.push({
        peerReplicaId: peerId,
        seq,
        bundle: cloneJson(entry.bundle),
      });
    }
    return { bundles, watermark };
  }

  receiptsAfter(replicaId: string, seenReceiptIds: Set<string>): DeletionReceipt[] {
    const out: DeletionReceipt[] = [];
    for (const receipt of this.visible) {
      if (receipt.replicaId === replicaId) continue;
      if (seenReceiptIds.has(receipt.receiptId)) continue;
      seenReceiptIds.add(receipt.receiptId);
      out.push(cloneJson(receipt));
    }
    return out;
  }

  publishReceipt(replicaId: string, receipt: DeletionReceipt): boolean {
    if (this.rejectingReplicas.has(replicaId)) return false;
    const clone = cloneJson(receipt);
    if (this.holdingReplicas.has(replicaId)) {
      const pending = this.held.get(replicaId) ?? [];
      pending.push(clone);
      this.held.set(replicaId, pending);
      return true;
    }
    this.exposeReceipt(clone);
    return true;
  }

  private exposeReceipt(receipt: DeletionReceipt): void {
    if (!this.visible.some((existing) => existing.receiptId === receipt.receiptId)) {
      this.visible.push(receipt);
    }
  }
}

class MemoryPeerTransport implements SyncTransport {
  readonly kind = "memory";
  readonly name: string;
  readonly region = "eu-central-1";
  readonly scopeId = SCOPE_ID;
  readonly supportsReceipts = true;
  private readonly seenVersions = new Map<string, number>();
  private readonly seenReceiptIds = new Set<string>();

  constructor(
    private readonly hub: MemorySyncHub,
    readonly replicaId: string,
  ) {
    this.name = `memory:${replicaId}`;
  }

  private assertOnline(): void {
    if (!this.hub.isOnline(this.replicaId)) {
      throw new Error(`sync.offline: replica ${this.replicaId} is offline`);
    }
  }

  async push(bundle: SyncBundle): Promise<SyncPushOutcome> {
    this.assertOnline();
    if (bundle.scopeId !== this.scopeId) {
      throw new Error(`sync.scope_mismatch: ${bundle.scopeId}`);
    }
    return this.hub.publishBundle(this.replicaId, bundle);
  }

  async pull(): Promise<SyncPullOutcome> {
    this.assertOnline();
    const { bundles, watermark } = this.hub.bundlesAfter(this.replicaId, this.seenVersions);
    return {
      bundles,
      receipts: this.hub.receiptsAfter(this.replicaId, this.seenReceiptIds),
      watermark,
    };
  }

  async publishReceipt(receipt: DeletionReceipt): Promise<boolean> {
    this.assertOnline();
    if (receipt.scopeId !== this.scopeId) {
      throw new Error(`sync.scope_mismatch: ${receipt.scopeId}`);
    }
    return this.hub.publishReceipt(this.replicaId, receipt);
  }
}

interface PeerReplica {
  replicaId: string;
  engine: CortexEngine;
  signer: PrincipalKeypair;
}

interface PeerFixture {
  hub: MemorySyncHub;
  a: PeerReplica;
  b: PeerReplica;
  coordinatorA: ReplicaSyncCoordinator;
  coordinatorB: ReplicaSyncCoordinator;
}

interface AcknowledgmentTarget {
  tombstoneId: string;
  scopeId: string;
  valueHash: string;
  replicaId: string;
  publicKeyPem: string;
}

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

function makePeer(replicaId: string, label: string): PeerReplica {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const signer = generateKeypair(`human:${label}`, "human");
  engine.registerPrincipal(signer);
  return { replicaId, engine, signer };
}

function setupPeers(): PeerFixture {
  const a = makePeer("replica-a", "alice");
  const b = makePeer("replica-b", "bob");
  const hub = new MemorySyncHub();
  const transportA = new MemoryPeerTransport(hub, a.replicaId);
  const transportB = new MemoryPeerTransport(hub, b.replicaId);
  const residency = { allowedRegions: ["eu-central-1"], requireSignedReceipts: true };
  const coordinatorA = new ReplicaSyncCoordinator({
    engine: a.engine,
    replicaId: a.replicaId,
    scopeId: SCOPE_ID,
    signer: a.signer,
    transports: [transportA],
    residency,
    peerPrincipals: [b.signer],
    now: () => NOW,
  });
  const coordinatorB = new ReplicaSyncCoordinator({
    engine: b.engine,
    replicaId: b.replicaId,
    scopeId: SCOPE_ID,
    signer: b.signer,
    transports: [transportB],
    residency,
    peerPrincipals: [a.signer],
    now: () => NOW,
  });
  return { hub, a, b, coordinatorA, coordinatorB };
}

async function seedBothReplicas(fixture: PeerFixture): Promise<string> {
  const record = await fixture.a.engine.recordEvidence(
    { scopeId: SCOPE_ID, content: SECRET, sourceClass: "test", cryptoShred: true },
    fixture.a.signer,
  );
  const pushed = await fixture.coordinatorA.run("push");
  expect(pushed[0]?.errors).toEqual([]);
  const pulled = await fixture.coordinatorB.run("pull");
  expect(pulled[0]?.errors).toEqual([]);
  expect(fixture.b.engine.getEvidence(record.id)?.content).toBe(SECRET);
  return record.id;
}

/** Return only receipts bound to the target and verifiable by the peer key. */
function matchingAcknowledgments(
  receipts: DeletionReceipt[],
  target: AcknowledgmentTarget,
): DeletionReceipt[] {
  return receipts.filter(
    (receipt) =>
      receipt.replicaId === target.replicaId &&
      receipt.tombstoneId === target.tombstoneId &&
      receipt.scopeId === target.scopeId &&
      receipt.valueHash === target.valueHash &&
      verifyDeletionReceipt(receipt, target.publicKeyPem),
  );
}

describe("W53 peer deletion impact states", () => {
  test("offline, reconnected, delayed acknowledgment and acknowledged states are distinct", async () => {
    const fixture = setupPeers();
    const evidenceId = await seedBothReplicas(fixture);

    const forgotten = fixture.a.engine.forget(
      { evidenceId, reason: "workshop correction", cryptoShred: true },
      fixture.a.signer,
    );
    const tombstoneId = forgotten.tombstoneIds[0];
    if (!tombstoneId) throw new Error("forget did not write a tombstone");
    const localCert = issueDeletionCertificate(fixture.a.engine, fixture.a.signer, {
      tombstoneId,
      issuedAt: NOW,
    });
    const localVerification = verifyDeletionCertificateOffline(localCert);
    expect(localVerification.ok).toBe(true);
    expect(localVerification.proofLevel).toBe("full_cryptographic_bundle");
    expect(localVerification.checks.cryptoShredAttested).toBe(true);
    expect(localCert.targetId).toBe(evidenceId);
    expect(localCert.cryptoShredded).toBe(true);
    expect(localCert.cryptographicProofs?.shredScope.replicaLimitationsNote).toBe(
      DELETION_CERT_REPLICA_LIMITATIONS_NOTE,
    );
    expect(localCert.cryptographicProofs?.shredScope.replicaLimitationsNote).toContain(
      "cannot prove erasure on unacknowledged offline backups or replicas",
    );
    // The certificate is a local artefact: it names no remote replica or ack.
    expect(JSON.stringify(localCert)).not.toContain(fixture.b.replicaId);
    expect(Object.keys(localCert.cryptographicProofs ?? {})).toEqual([
      "tombstone",
      "forgetAuditEntry",
      "shredScope",
    ]);

    const target: AcknowledgmentTarget = {
      tombstoneId,
      scopeId: SCOPE_ID,
      valueHash: localCert.valueHash,
      replicaId: fixture.b.replicaId,
      publicKeyPem: fixture.b.signer.publicKeyPem,
    };

    // 1. Offline: B is disconnected and still has the old active copy. The
    //    local certificate verifies, but no remote acknowledgment exists.
    fixture.hub.disconnect(fixture.b.replicaId);
    expect(fixture.a.engine.listEvidence(SCOPE_ID)).toHaveLength(0);
    expect(fixture.a.engine.getEvidence(evidenceId)?.content).toBeNull();
    const pushDelete = await fixture.coordinatorA.run("push");
    expect(pushDelete[0]?.errors).toEqual([]);
    const offlinePull = await fixture.coordinatorB.run("pull");
    expect(offlinePull[0]?.errors.some((line) => line.includes("sync.offline"))).toBe(true);
    expect(offlinePull[0]?.tombstonesApplied).toBe(0);
    expect(fixture.b.engine.listEvidence(SCOPE_ID)).toHaveLength(1);
    expect(fixture.b.engine.getEvidence(evidenceId)?.status).toBe("active");
    expect(fixture.b.engine.getEvidence(evidenceId)?.content).toBe(SECRET);
    expect(matchingAcknowledgments(fixture.hub.visibleReceipts(), target)).toEqual([]);
    expect(verifyDeletionCertificateOffline(localCert).ok).toBe(true);

    // 2. Reconnected + delayed acknowledgment: B applies the tombstone and
    //    signs/publishes its receipt, but A cannot see it until delivery.
    fixture.hub.holdReceiptPublication(fixture.b.replicaId);
    fixture.hub.reconnect(fixture.b.replicaId);
    const reconnectPull = await fixture.coordinatorB.run("pull");
    expect(reconnectPull[0]?.errors).toEqual([]);
    expect(reconnectPull[0]?.tombstonesApplied).toBeGreaterThan(0);
    expect(reconnectPull[0]?.receiptsPublished).toBeGreaterThan(0);
    expect(fixture.b.engine.getEvidence(evidenceId)?.status).toBe("retracted");
    expect(fixture.b.engine.listEvidence(SCOPE_ID)).toHaveLength(0);
    const delayedPull = await fixture.coordinatorA.run("pull");
    expect(delayedPull[0]?.errors).toEqual([]);
    expect(delayedPull[0]?.receiptsReceived).toBe(0);
    expect(matchingAcknowledgments(fixture.hub.visibleReceipts(), target)).toEqual([]);
    expect(verifyDeletionCertificateOffline(localCert).ok).toBe(true);

    // 3. Acknowledged: the held signed receipt is delivered and verified.
    fixture.hub.releaseHeldReceipts(fixture.b.replicaId);
    const acknowledgedPull = await fixture.coordinatorA.run("pull");
    expect(acknowledgedPull[0]?.errors).toEqual([]);
    expect(acknowledgedPull[0]?.receiptsReceived).toBe(1);
    const acknowledged = matchingAcknowledgments(fixture.hub.visibleReceipts(), target);
    expect(acknowledged).toHaveLength(1);
    const receipt = acknowledged[0] as DeletionReceipt;
    expect(verifyDeletionReceipt(receipt, fixture.b.signer.publicKeyPem)).toBe(true);
    expect(receipt.replicaId).toBe(fixture.b.replicaId);
    expect(receipt.tombstoneId).toBe(tombstoneId);
    expect(receipt.scopeId).toBe(SCOPE_ID);
    expect(receipt.valueHash).toBe(localCert.valueHash);
    expect(receipt.transport).toBe("memory");
    expect(verifyDeletionCertificateOffline(localCert).ok).toBe(true);
  });

  test("negative controls: rejected, tampered or wrong-target receipts do not confirm the remote copy", async () => {
    const fixture = setupPeers();
    const evidenceId = await seedBothReplicas(fixture);
    const forgotten = fixture.a.engine.forget(
      { evidenceId, reason: "workshop correction", cryptoShred: true },
      fixture.a.signer,
    );
    const tombstoneId = forgotten.tombstoneIds[0];
    if (!tombstoneId) throw new Error("forget did not write a tombstone");
    const localCert = issueDeletionCertificate(fixture.a.engine, fixture.a.signer, {
      tombstoneId,
      issuedAt: NOW,
    });
    const target: AcknowledgmentTarget = {
      tombstoneId,
      scopeId: SCOPE_ID,
      valueHash: localCert.valueHash,
      replicaId: fixture.b.replicaId,
      publicKeyPem: fixture.b.signer.publicKeyPem,
    };
    const pushDelete = await fixture.coordinatorA.run("push");
    expect(pushDelete[0]?.errors).toEqual([]);

    // The receiving transport rejects the signed receipt. The tombstone is
    // applied remotely, but residency fails closed and no ack is visible.
    fixture.hub.rejectReceiptPublication(fixture.b.replicaId);
    const rejectedPull = await fixture.coordinatorB.run("pull");
    expect(rejectedPull[0]?.tombstonesApplied).toBe(1);
    expect(rejectedPull[0]?.receiptsPublished).toBe(0);
    expect(rejectedPull[0]?.errors.some((line) => line.includes("sync.receipt_required"))).toBe(true);
    expect(fixture.b.engine.getEvidence(evidenceId)?.status).toBe("retracted");
    expect(matchingAcknowledgments(fixture.hub.visibleReceipts(), target)).toEqual([]);
    expect(verifyDeletionCertificateOffline(localCert).ok).toBe(true);

    // A later sync cycle (new published bundle) lets B retry the receipt.
    fixture.hub.rejectReceiptPublication(fixture.b.replicaId, false);
    const repush = await fixture.coordinatorA.run("push");
    expect(repush[0]?.errors).toEqual([]);
    const retriedPull = await fixture.coordinatorB.run("pull");
    expect(retriedPull[0]?.errors).toEqual([]);
    expect(retriedPull[0]?.receiptsPublished).toBeGreaterThan(0);
    const genuine = matchingAcknowledgments(fixture.hub.visibleReceipts(), target);
    expect(genuine).toHaveLength(1);
    const receipt = genuine[0] as DeletionReceipt;

    // Tampering with the value hash breaks the signature.
    const tamperedValue = { ...receipt, valueHash: "00".repeat(32) };
    expect(verifyDeletionReceipt(tamperedValue, fixture.b.signer.publicKeyPem)).toBe(false);
    expect(matchingAcknowledgments([tamperedValue], target)).toEqual([]);

    // A valid signature under the wrong pinned key is not an acknowledgment.
    expect(verifyDeletionReceipt(receipt, fixture.a.signer.publicKeyPem)).toBe(false);

    // A genuine signed receipt for another tombstone does not match the target.
    const wrongTombstone = createDeletionReceipt(
      {
        tombstoneId: "tombstone:project-b",
        scopeId: SCOPE_ID,
        valueHash: receipt.valueHash,
        replicaId: fixture.b.replicaId,
        transport: "memory",
        seq: receipt.seq,
        appliedAt: NOW,
      },
      fixture.b.signer,
    );
    expect(verifyDeletionReceipt(wrongTombstone, fixture.b.signer.publicKeyPem)).toBe(true);
    expect(matchingAcknowledgments([wrongTombstone], target)).toEqual([]);
    expect(
      matchingAcknowledgments([tamperedValue, wrongTombstone, receipt], target).map(
        (candidate) => candidate.receiptId,
      ),
    ).toEqual([receipt.receiptId]);
  });
});
