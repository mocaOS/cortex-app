/**
 * Wave 112 p112-24 (Lane 8, positive) — End-to-end positive control for the
 * distributed convergence harness at evals/reproduce/src/p112-distributed-convergence.ts.
 *
 * Runs the harness against real file-backed CortexEngine replicas, encrypted
 * filesystem sync segments, the multi-tenant TeamHub Web-Standard handler,
 * real vector replay/slab telemetry and real-reader post-churn freshness
 * without mocks or module stubs. Confirms:
 *   A. replica_sync converges records and tombstones over ciphertext-only sync
 *      artifacts with zero plaintext leaks, zero errors and verified deletion receipts;
 *   B. hub_multi_tenant isolates both tenants with denied cross-tenant requests,
 *      admin-only metrics, a valid audit chain and a verified erasure certificate;
 *   C. vector_telemetry reports finite, non-negative, internally consistent
 *      replay/reload/slab counters with reserved slab bytes within the cap;
 *   D. reader_freshness reports zero stale hits, zero forbidden hits and zero
 *      cross-tenant leaks across both engine and hub readers.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  P112_DEFAULT_REGION,
  P112_DEFAULT_SCOPE_IDS,
  P112_DISTRIBUTED_CONVERGENCE_SCHEMA,
  P112_GATE_IDS,
  canonicalP112Json,
  runP112DistributedConvergence,
  verifyP112DistributedConvergence,
  verifyP112DistributedConvergenceReceipt,
} from '../src/p112-distributed-convergence.ts';

const TMP_BASE = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();
const WORK_BASE = mkdtempSync(join(TMP_BASE, 'p112-24-distributed-convergence-'));
const MAX_VECTOR_SLAB_BYTES = 64 * 1024 * 1024;
const EXPECTED_REPLAY_KEYS = [
  'incrementalReplays',
  'fullReloads',
  'fallbackRebuilds',
  'replayAttempts',
  'replayRowsRead',
  'replayRowsApplied',
  'replayRowsRejected',
  'discards',
  'scopes',
  'lastAppliedSeq',
  'lastObservedSeq',
  'lastAppliedGeneration',
  'lastFallbackReason',
] as const;
const EXPECTED_SLAB_KEYS = [
  'capBytes',
  'reservedBytes',
  'peakReservedBytes',
  'allocations',
  'releases',
  'evictions',
  'refusals',
  'fallbacks',
  'streamingFallbacks',
] as const;

afterAll(() => {
  rmSync(WORK_BASE, { recursive: true, force: true });
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function expectNonNegativeInteger(value: unknown): void {
  expect(typeof value).toBe('number');
  expect(Number.isFinite(value as number)).toBe(true);
  expect(Number.isInteger(value as number)).toBe(true);
  expect(value as number).toBeGreaterThanOrEqual(0);
}

interface SyncEvidence {
  replicas: number;
  pushedA: number;
  pulledB: number;
  convergedIds: string[];
  tombstonesApplied: number;
  receiptsPublished: number;
  receiptsVerified: number;
  rawFilesScanned: number;
  plaintextLeaks: number;
  errors: string[];
}

interface HubEvidence {
  tenants: number;
  crossTenantStatuses: number[];
  crossTenantDenied: boolean;
  crossTenantLeakHits: number;
  adminMetricsStatus: number;
  tenantMetricsStatus: number;
  auditValid: boolean;
  auditEntries: number;
  erasureCertificateOk: boolean;
  replicasVerified: number;
  cryptoShredded: boolean;
}

interface ReplayEvidence {
  incrementalReplays: number;
  fullReloads: number;
  fallbackRebuilds: number;
  replayAttempts: number;
  replayRowsRead: number;
  replayRowsApplied: number;
  replayRowsRejected: number;
  discards: number;
  scopes: number;
  lastAppliedSeq: number | null;
  lastObservedSeq: number | null;
  lastAppliedGeneration: string | null;
  lastFallbackReason: string | null;
}

interface ReloadEvidence {
  scopeId: string;
  fullReloads: number;
  incrementalUpdates: number;
  pagesRead: number;
  externalEpochChanges: number;
}

interface SlabEvidence {
  capBytes: number | null;
  reservedBytes: number;
  peakReservedBytes: number;
  allocations: number;
  releases: number;
  evictions: number;
  refusals: number;
  fallbacks: number;
  streamingFallbacks: number;
}

interface VectorEvidence {
  replay: ReplayEvidence;
  reload: ReloadEvidence | null;
  slab: SlabEvidence;
  violations: string[];
}

interface FreshnessCheck {
  target: string;
  fixtureKey: string;
  expected: string;
  observed: string;
  query: string;
  observedIds: string[];
  passed: boolean;
}

interface FreshnessEvidence {
  checks: FreshnessCheck[];
  staleHitCount: number;
  forbiddenHitCount: number;
  crossTenantLeakCount: number;
  freshReads: number;
}

interface ClonedGate {
  id: string;
  ok: boolean;
  evidence: Record<string, unknown>;
  evidenceDigest: string;
}

interface ClonedReceipt {
  receiptDigest: string;
  gates: ClonedGate[];
}

describe('p112-24 distributed convergence positive control', () => {
  test('exports the frozen schema, gate ids, canonical JSON serializer and verifier surface', () => {
    expect(P112_DISTRIBUTED_CONVERGENCE_SCHEMA).toBe('cortex/p112-distributed-convergence@1');
    expect([...P112_GATE_IDS]).toEqual([
      'replica_sync',
      'hub_multi_tenant',
      'vector_telemetry',
      'reader_freshness',
    ]);
    expect(typeof P112_DEFAULT_REGION).toBe('string');
    expect(P112_DEFAULT_REGION.length).toBeGreaterThan(0);
    expect(Object.keys(P112_DEFAULT_SCOPE_IDS).sort()).toEqual(['replica', 'tenantA', 'tenantB']);
    for (const scopeId of Object.values(P112_DEFAULT_SCOPE_IDS)) {
      expect(typeof scopeId).toBe('string');
      expect(scopeId.length).toBeGreaterThan(0);
    }
    expect(typeof runP112DistributedConvergence).toBe('function');
    expect(typeof verifyP112DistributedConvergence).toBe('function');
    expect(typeof verifyP112DistributedConvergenceReceipt).toBe('function');
    expect(typeof canonicalP112Json).toBe('function');

    const serialized = canonicalP112Json({
      zeta: 'last',
      alpha: { delta: 4, beta: 'two' },
      unicode: 'naïve — 数据',
      rational: '3/2',
    });
    expect(serialized).toBe(
      '{"alpha":{"beta":"two","delta":4},"rational":"3/2","unicode":"naïve — 数据","zeta":"last"}',
    );
    expect(serialized.endsWith('\n')).toBe(false);
    expect(canonicalP112Json(JSON.parse(serialized))).toBe(serialized);
  });

  test('runs all four gates end-to-end with zero stale hits, zero cross-tenant leaks and honest replay/slab telemetry', async () => {
    const receipt = await runP112DistributedConvergence({
      workRoot: WORK_BASE,
      keepTemp: false,
      maxVectorSlabBytes: MAX_VECTOR_SLAB_BYTES,
    });

    expect(receipt.schema).toBe(P112_DISTRIBUTED_CONVERGENCE_SCHEMA);
    expect(receipt.ok).toBe(true);
    expect(receipt.passed).toBe(true);
    expect(receipt.reasons).toEqual([]);
    expect(receipt.workDirRemoved).toBe(true);
    expect(receipt.config.region).toBe(P112_DEFAULT_REGION);
    expect(receipt.config.maxVectorSlabBytes).toBe(MAX_VECTOR_SLAB_BYTES);
    expect(receipt.config.gateIds).toEqual([...P112_GATE_IDS]);

    expect(receipt.gates.map((gate) => gate.id)).toEqual([...P112_GATE_IDS]);
    expect(new Set(receipt.gates.map((gate) => gate.id)).size).toBe(P112_GATE_IDS.length);
    expect(Object.keys(receipt.evidenceDigests).length).toBeGreaterThanOrEqual(P112_GATE_IDS.length);
    for (const gate of receipt.gates) {
      expect(gate.ok).toBe(true);
      expect(gate.failClosed).toBe(true);
      expect(gate.reasons).toEqual([]);
      expect(gate.evidenceDigest).toBe(sha256Hex(canonicalP112Json(gate.evidence)));
      expect(receipt.evidenceDigests[gate.id]).toBe(gate.evidenceDigest);
    }

    const { receiptDigest: recordedReceiptDigest, ...receiptWithoutDigest } = receipt;
    expect(recordedReceiptDigest).toBe(sha256Hex(canonicalP112Json(receiptWithoutDigest)));
    const structural = verifyP112DistributedConvergenceReceipt(receipt);
    expect(structural.ok).toBe(true);
    expect(structural.reasons).toEqual([]);

    const gateById = new Map(receipt.gates.map((gate) => [gate.id, gate] as const));

    // Gate A: real encrypted replica sync, tombstone propagation and signed receipts.
    const syncGate = gateById.get('replica_sync');
    expect(syncGate).toBeDefined();
    const sync = syncGate!.evidence as unknown as SyncEvidence;
    expect(sync.replicas).toBeGreaterThanOrEqual(2);
    expectNonNegativeInteger(sync.pushedA);
    expect(sync.pushedA).toBeGreaterThan(0);
    expectNonNegativeInteger(sync.pulledB);
    expect(sync.pulledB).toBeGreaterThan(0);
    expect(Array.isArray(sync.convergedIds)).toBe(true);
    expect(sync.convergedIds.length).toBeGreaterThan(0);
    expect(new Set(sync.convergedIds).size).toBe(sync.convergedIds.length);
    for (const id of sync.convergedIds) {
      expect(typeof id).toBe('string');
      expect(id.length).toBeGreaterThan(0);
    }
    expectNonNegativeInteger(sync.tombstonesApplied);
    expect(sync.tombstonesApplied).toBeGreaterThanOrEqual(1);
    expectNonNegativeInteger(sync.receiptsPublished);
    expect(sync.receiptsPublished).toBeGreaterThanOrEqual(1);
    expectNonNegativeInteger(sync.receiptsVerified);
    expect(sync.receiptsVerified).toBeGreaterThanOrEqual(1);
    expectNonNegativeInteger(sync.rawFilesScanned);
    expect(sync.rawFilesScanned).toBeGreaterThan(0);
    expect(sync.plaintextLeaks).toBe(0);
    expect(sync.errors).toEqual([]);

    // Gate B: multi-tenant hub isolation, metrics, audit chain and erasure certificate.
    const hubGate = gateById.get('hub_multi_tenant');
    expect(hubGate).toBeDefined();
    const hub = hubGate!.evidence as unknown as HubEvidence;
    expect(hub.tenants).toBeGreaterThanOrEqual(2);
    expect(Array.isArray(hub.crossTenantStatuses)).toBe(true);
    expect(hub.crossTenantStatuses.length).toBeGreaterThan(0);
    for (const status of hub.crossTenantStatuses) {
      expect(Number.isInteger(status)).toBe(true);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
    }
    expect(hub.crossTenantStatuses.some((status) => status === 403)).toBe(true);
    expect(hub.crossTenantDenied).toBe(true);
    expect(hub.crossTenantLeakHits).toBe(0);
    expect(hub.adminMetricsStatus).toBe(200);
    expect([401, 403]).toContain(hub.tenantMetricsStatus);
    expect(hub.auditValid).toBe(true);
    expectNonNegativeInteger(hub.auditEntries);
    expect(hub.auditEntries).toBeGreaterThan(0);
    expect(hub.erasureCertificateOk).toBe(true);
    expectNonNegativeInteger(hub.replicasVerified);
    expect(hub.replicasVerified).toBeGreaterThanOrEqual(1);
    expect(hub.cryptoShredded).toBe(true);

    // Gate C: real vector replay/reload/slab telemetry honesty.
    const vectorGate = gateById.get('vector_telemetry');
    expect(vectorGate).toBeDefined();
    const vector = vectorGate!.evidence as unknown as VectorEvidence;
    expect(Array.isArray(vector.violations)).toBe(true);
    expect(vector.violations).toEqual([]);
    expect(vector.replay).toBeTruthy();
    expect(typeof vector.replay).toBe('object');
    for (const key of EXPECTED_REPLAY_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(vector.replay, key)).toBe(true);
    }
    const replay = vector.replay;
    for (const field of [
      'incrementalReplays',
      'fullReloads',
      'fallbackRebuilds',
      'replayAttempts',
      'replayRowsRead',
      'replayRowsApplied',
      'replayRowsRejected',
      'discards',
      'scopes',
    ] as const) {
      expectNonNegativeInteger(replay[field]);
    }
    expect(replay.scopes).toBeGreaterThan(0);
    expect(replay.replayAttempts).toBeGreaterThan(0);
    expect(replay.replayRowsApplied).toBeLessThanOrEqual(replay.replayRowsRead);
    expect(replay.replayRowsRejected).toBeLessThanOrEqual(replay.replayRowsRead);
    if (replay.lastAppliedSeq !== null) {
      expectNonNegativeInteger(replay.lastAppliedSeq);
    }
    if (replay.lastObservedSeq !== null) {
      expectNonNegativeInteger(replay.lastObservedSeq);
    }
    if (replay.lastAppliedSeq !== null && replay.lastObservedSeq !== null) {
      expect(replay.lastAppliedSeq).toBeLessThanOrEqual(replay.lastObservedSeq);
    }
    expect(typeof replay.lastAppliedGeneration).toBe('string');
    expect((replay.lastAppliedGeneration as string).length).toBeGreaterThan(0);
    if (replay.fallbackRebuilds > 0 || replay.discards > 0) {
      expect(typeof replay.lastFallbackReason).toBe('string');
      expect((replay.lastFallbackReason as string).length).toBeGreaterThan(0);
    } else {
      expect(replay.lastFallbackReason === null || typeof replay.lastFallbackReason === 'string').toBe(true);
    }

    expect(vector.reload).not.toBeNull();
    expect(typeof vector.reload).toBe('object');
    const reload = vector.reload as ReloadEvidence;
    expect(typeof reload.scopeId).toBe('string');
    expect(reload.scopeId.length).toBeGreaterThan(0);
    for (const field of [
      'fullReloads',
      'incrementalUpdates',
      'pagesRead',
      'externalEpochChanges',
    ] as const) {
      expectNonNegativeInteger(reload[field]);
    }
    expect(reload.incrementalUpdates + reload.fullReloads).toBeGreaterThan(0);

    expect(vector.slab).toBeTruthy();
    expect(typeof vector.slab).toBe('object');
    for (const key of EXPECTED_SLAB_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(vector.slab, key)).toBe(true);
    }
    const slab = vector.slab;
    expect(slab.capBytes).toBe(MAX_VECTOR_SLAB_BYTES);
    for (const field of [
      'reservedBytes',
      'peakReservedBytes',
      'allocations',
      'releases',
      'evictions',
      'refusals',
      'fallbacks',
      'streamingFallbacks',
    ] as const) {
      expectNonNegativeInteger(slab[field]);
    }
    expect(slab.peakReservedBytes).toBeGreaterThanOrEqual(slab.reservedBytes);
    expect(slab.reservedBytes).toBeLessThanOrEqual(slab.capBytes as number);
    expect(slab.releases).toBeLessThanOrEqual(slab.allocations);
    expect(slab.allocations).toBeGreaterThan(0);

    // Gate D: real-reader post-churn freshness with zero stale/forbidden/leak hits.
    const freshnessGate = gateById.get('reader_freshness');
    expect(freshnessGate).toBeDefined();
    const freshness = freshnessGate!.evidence as unknown as FreshnessEvidence;
    expect(Array.isArray(freshness.checks)).toBe(true);
    expect(freshness.checks.length).toBeGreaterThan(0);
    expect(freshness.staleHitCount).toBe(0);
    expect(freshness.forbiddenHitCount).toBe(0);
    expect(freshness.crossTenantLeakCount).toBe(0);
    expectNonNegativeInteger(freshness.freshReads);
    expect(freshness.freshReads).toBeGreaterThan(0);
    const allowedTargets = new Set(['engine:A', 'engine:B', 'hub:tenantA', 'hub:tenantB']);
    const seenTargets = new Set<string>();
    for (const check of freshness.checks) {
      expect(allowedTargets.has(check.target)).toBe(true);
      seenTargets.add(check.target);
      expect(typeof check.fixtureKey).toBe('string');
      expect(check.fixtureKey.length).toBeGreaterThan(0);
      expect(['present', 'deleted', 'absent']).toContain(check.expected);
      expect(['present', 'deleted', 'absent']).toContain(check.observed);
      expect(typeof check.query).toBe('string');
      expect(Array.isArray(check.observedIds)).toBe(true);
      for (const id of check.observedIds) {
        expect(typeof id).toBe('string');
      }
      expect(check.passed).toBe(true);
      if (check.expected === 'present') {
        expect(check.observed).toBe('present');
      } else {
        expect(check.observed).not.toBe('present');
      }
    }
    for (const target of allowedTargets) {
      expect(seenTargets.has(target)).toBe(true);
    }

    // Structural verifier must reject fail-closed on tampering or missing gates.
    const badDigest = JSON.parse(JSON.stringify(receipt)) as ClonedReceipt;
    badDigest.receiptDigest = '0'.repeat(64);
    const badDigestResult = verifyP112DistributedConvergenceReceipt(badDigest);
    expect(badDigestResult.ok).toBe(false);
    expect(badDigestResult.reasons.length).toBeGreaterThan(0);

    const badEvidence = JSON.parse(JSON.stringify(receipt)) as ClonedReceipt;
    const firstGate = badEvidence.gates[0]!;
    firstGate.evidence = { ...firstGate.evidence, tampered: true };
    const badEvidenceResult = verifyP112DistributedConvergenceReceipt(badEvidence);
    expect(badEvidenceResult.ok).toBe(false);
    expect(badEvidenceResult.reasons.length).toBeGreaterThan(0);

    const missingGate = JSON.parse(JSON.stringify(receipt)) as ClonedReceipt;
    missingGate.gates = missingGate.gates.slice(0, 3);
    const missingGateResult = verifyP112DistributedConvergenceReceipt(missingGate);
    expect(missingGateResult.ok).toBe(false);
    expect(missingGateResult.reasons.length).toBeGreaterThan(0);
  }, 180_000);
});
