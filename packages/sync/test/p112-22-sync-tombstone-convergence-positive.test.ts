import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CortexEngine, generateKeypair, type PrincipalKeypair } from '@mocaos/cortex-core';
import { FilesystemSyncTransport, ReplicaSyncCoordinator, generateScopeSyncKey, publicPrincipal, verifyDeletionReceipt, type ScopeSyncKey } from '../src/index.ts';

const NOW = 1_700_000_000_000;
const REGION = 'eu-central-1';
const REPLICA_A = 'replica-a';
const REPLICA_B = 'replica-b';
const FORGOTTEN_EVIDENCE_TOKEN = 'P11222-FORGOTTEN-FAILOVER';
const FORGOTTEN_BELIEF_TOKEN = 'P11222-FORGOTTEN-BELIEF';
const SURVIVING_TOKEN = 'P11222-SURVIVING-REPLICALAG';
const POST_FORGET_TOKEN = 'P11222-POSTFORGET-CONTROL';
const POST_REOPEN_TOKEN = 'P11222-POSTREOPEN-CONTROL';
const dirs: string[] = [];
const liveEngines = new Set<CortexEngine>();

afterEach(() => {
  for (const engine of [...liveEngines]) {
    liveEngines.delete(engine);
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function openEngine(dbPath: string): CortexEngine {
  const engine = new CortexEngine({ dbPath, now: () => NOW });
  liveEngines.add(engine);
  return engine;
}

function closeEngine(engine: CortexEngine): void {
  if (!liveEngines.delete(engine)) return;
  engine.close();
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

interface Stack {
  transportA: FilesystemSyncTransport;
  transportB: FilesystemSyncTransport;
  coordA: ReplicaSyncCoordinator;
  coordB: ReplicaSyncCoordinator;
}

function buildStack(input: {
  engineA: CortexEngine;
  engineB: CortexEngine;
  syncDir: string;
  scopeId: string;
  scope: ScopeSyncKey;
  signerA: PrincipalKeypair;
  signerB: PrincipalKeypair;
}): Stack {
  const transportA = new FilesystemSyncTransport({
    dir: input.syncDir,
    replicaId: REPLICA_A,
    scopeId: input.scopeId,
    region: REGION,
    name: 'encrypted-fs-a',
    now: () => 1_000,
    encryption: {
      scopeKey: input.scope.scopeKey,
      keyId: input.scope.keyId,
      signer: input.signerA,
      peerPublicKeys: { [REPLICA_B]: input.signerB.publicKeyPem },
    },
  });
  const transportB = new FilesystemSyncTransport({
    dir: input.syncDir,
    replicaId: REPLICA_B,
    scopeId: input.scopeId,
    region: REGION,
    name: 'encrypted-fs-b',
    now: () => 1_000,
    encryption: {
      scopeKey: input.scope.scopeKey,
      keyId: input.scope.keyId,
      signer: input.signerB,
      peerPublicKeys: { [REPLICA_A]: input.signerA.publicKeyPem },
    },
  });
  const coordA = new ReplicaSyncCoordinator({
    engine: input.engineA,
    replicaId: REPLICA_A,
    scopeId: input.scopeId,
    signer: input.signerA,
    transports: [transportA],
    residency: { allowedRegions: [REGION], requireSignedReceipts: true },
    peerPrincipals: [input.signerB],
    peerReplicaIds: [REPLICA_B],
  });
  const coordB = new ReplicaSyncCoordinator({
    engine: input.engineB,
    replicaId: REPLICA_B,
    scopeId: input.scopeId,
    signer: input.signerB,
    transports: [transportB],
    residency: { allowedRegions: [REGION], requireSignedReceipts: true },
    peerPrincipals: [input.signerA],
    peerReplicaIds: [REPLICA_A],
  });
  return { transportA, transportB, coordA, coordB };
}

function registerReplicas(engineA: CortexEngine, engineB: CortexEngine, signerA: PrincipalKeypair, signerB: PrincipalKeypair): void {
  engineA.registerPrincipal(signerA);
  engineA.registerPrincipal(publicPrincipal(signerB));
  engineB.registerPrincipal(signerB);
  engineB.registerPrincipal(publicPrincipal(signerA));
}

function survivingEvidence(engine: CortexEngine, scopeId: string): Array<{ id: string; content: string }> {
  return engine
    .listEvidence(scopeId)
    .map((record) => ({ id: record.id, content: record.content ?? '' }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function survivingBeliefs(engine: CortexEngine, scopeId: string): Array<{ id: string; claimKey: string; content: string }> {
  return engine
    .listBeliefs(scopeId)
    .filter((belief) => belief.standing !== 'retracted' && belief.standing !== 'superseded')
    .map((belief) => ({ id: belief.id, claimKey: belief.claimKey, content: belief.content }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

function allEvidenceIds(engine: CortexEngine, scopeId: string): string[] {
  return engine
    .listEvidence(scopeId, true, true)
    .map((record) => record.id)
    .sort();
}

function allBeliefIds(engine: CortexEngine, scopeId: string): string[] {
  return engine
    .listBeliefs(scopeId, true)
    .map((belief) => belief.id)
    .sort();
}

async function assertNoStaleHits(engine: CortexEngine, scopeId: string, forbiddenIds: Set<string>, forbiddenTokens: string[]): Promise<void> {
  for (const token of forbiddenTokens) {
    const response = await engine.recall({ scopeId, query: token, k: 20 });
    const itemHits = response.items.filter((item) => forbiddenIds.has(item.id) || item.content.includes(token));
    expect(itemHits).toEqual([]);
    expect(response.fencedContext.includes(token)).toBe(false);
    for (const forbiddenId of forbiddenIds) {
      expect(response.fencedContext.includes(forbiddenId)).toBe(false);
    }
  }
}

async function expectPositiveRecall(engine: CortexEngine, scopeId: string, token: string): Promise<void> {
  const response = await engine.recall({ scopeId, query: token, k: 10 });
  expect(response.status).toBe('ok');
  expect(response.fencedContext).toContain(token);
  expect(response.items.some((item) => item.content.includes(token))).toBe(true);
}

function expectValidAuditChain(engine: CortexEngine): void {
  const report = engine.verifyAuditChain();
  expect(report.ok).toBe(true);
  expect(report.failures).toEqual([]);
  expect(report.auditEntries).toBeGreaterThan(0);
}

describe('p112-22 positive: encrypted sync tombstone convergence', () => {
  test('two real engines converge on deletion, survive close/reopen and resume cursors idempotently', async () => {
    const dir = tempDir('cortex-p112-22-positive-');
    const dbA = join(dir, 'peer-a.db');
    const dbB = join(dir, 'peer-b.db');
    const syncDir = join(dir, 'sync');
    const scopeId = 'scope:p112-22-tombstone-convergence';
    const scope = generateScopeSyncKey();
    const signerA = generateKeypair('human:p112-22-alice', 'human');
    const signerB = generateKeypair('human:p112-22-bob', 'human');

    let engineA = openEngine(dbA);
    let engineB = openEngine(dbB);
    registerReplicas(engineA, engineB, signerA, signerB);
    engineA.createScope({ id: scopeId, name: 'P112-22 Tombstone Convergence', kind: 'private' });
    engineB.createScope({ id: scopeId, name: 'P112-22 Tombstone Convergence', kind: 'private' });

    const forgottenEvidence = await engineA.recordEvidence(
      { scopeId, content: `${FORGOTTEN_EVIDENCE_TOKEN} Aurora failover RTO is four minutes.`, sourceClass: 'test' },
      signerA,
    );
    const forgottenBelief = await engineA.assertBelief(
      {
        scopeId,
        kind: 'fact',
        claimKey: 'p11222.aurora.failover',
        content: `${FORGOTTEN_BELIEF_TOKEN} Aurora promotes Frankfurt with a four minute RTO.`,
        derivedFrom: [forgottenEvidence.id],
      },
      signerA,
    );
    const survivingEvidenceRow = await engineA.recordEvidence(
      { scopeId, content: `${SURVIVING_TOKEN} replica lag stayed under 250 ms.`, sourceClass: 'test' },
      signerA,
    );
    const survivingBeliefRow = await engineA.assertBelief(
      {
        scopeId,
        kind: 'fact',
        claimKey: 'p11222.aurora.lag',
        content: `${SURVIVING_TOKEN} replica lag stays under 250 ms under load.`,
        derivedFrom: [survivingEvidenceRow.id],
      },
      signerA,
    );

    let stack = buildStack({ engineA, engineB, syncDir, scopeId, scope, signerA, signerB });
    const initialPush = await stack.coordA.run('push');
    expect(initialPush[0]?.errors).toEqual([]);
    expect(initialPush[0]?.pushed).toBeGreaterThan(0);
    const initialPull = await stack.coordB.run('pull');
    expect(initialPull[0]?.errors).toEqual([]);
    expect(initialPull[0]?.pulled).toBeGreaterThan(0);
    expect(engineB.getEvidence(forgottenEvidence.id)?.status).toBe('active');
    expect(engineB.getBelief(forgottenBelief.id)?.standing).not.toBe('retracted');
    expect(survivingEvidenceIds(engineB, scopeId)).toContain(forgottenEvidence.id);
    expect(survivingBeliefIds(engineB, scopeId)).toContain(forgottenBelief.id);
    await expectPositiveRecall(engineB, scopeId, FORGOTTEN_BELIEF_TOKEN);

    const forgotten = engineA.forget(
      { evidenceId: forgottenEvidence.id, reason: 'p11222 gdpr erasure', cryptoShred: true },
      signerA,
    );
    expect(forgotten.retractedEvidenceIds).toContain(forgottenEvidence.id);
    expect(forgotten.retractedBeliefIds).toContain(forgottenBelief.id);
    expect(forgotten.tombstoneIds.length).toBeGreaterThan(0);
    expect(engineA.getEvidence(forgottenEvidence.id)?.status).toBe('retracted');
    expect(engineA.getBelief(forgottenBelief.id)?.standing).toBe('retracted');

    const postForgetEvidence = await engineA.recordEvidence(
      { scopeId, content: `${POST_FORGET_TOKEN} backend freshness check after deletion.`, sourceClass: 'test' },
      signerA,
    );
    const postForgetBelief = await engineA.assertBelief(
      {
        scopeId,
        kind: 'fact',
        claimKey: 'p11222.aurora.freshness',
        content: `${POST_FORGET_TOKEN} backend freshness is checked after deletion.`,
        derivedFrom: [postForgetEvidence.id],
      },
      signerA,
    );

    const tombstonePush = await stack.coordA.run('push');
    expect(tombstonePush[0]?.errors).toEqual([]);
    expect(tombstonePush[0]?.pushed).toBeGreaterThan(0);
    const tombstonePull = await stack.coordB.run('pull');
    expect(tombstonePull[0]?.errors).toEqual([]);
    expect(tombstonePull[0]?.tombstonesApplied).toBeGreaterThan(0);
    expect(tombstonePull[0]?.receiptsPublished).toBeGreaterThan(0);
    expect(engineB.getEvidence(forgottenEvidence.id)?.status).toBe('retracted');
    expect(engineB.getBelief(forgottenBelief.id)?.standing).toBe('retracted');
    expect(engineB.getEvidence(survivingEvidenceRow.id)?.status).toBe('active');
    expect(engineB.getBelief(survivingBeliefRow.id)?.standing).not.toBe('retracted');
    expect(engineB.getEvidence(postForgetEvidence.id)?.status).toBe('active');
    expect(engineB.getBelief(postForgetBelief.id)?.standing).not.toBe('retracted');

    const receiptTransport = new FilesystemSyncTransport({
      dir: syncDir,
      replicaId: REPLICA_A,
      scopeId,
      region: REGION,
      name: 'encrypted-fs-receipt-reader',
      now: () => 2_000,
      encryption: {
        scopeKey: scope.scopeKey,
        keyId: scope.keyId,
        signer: signerA,
        peerPublicKeys: { [REPLICA_B]: signerB.publicKeyPem },
      },
    });
    const receiptPull = await receiptTransport.pull();
    expect(receiptPull.bundles).toEqual([]);
    const receipt = receiptPull.receipts.find((candidate) => candidate.replicaId === REPLICA_B);
    expect(receipt).toBeDefined();
    expect(verifyDeletionReceipt(receipt!, signerB.publicKeyPem)).toBe(true);

    const storedPaths = walk(syncDir);
    expect(storedPaths.some((path) => path.endsWith('.seg'))).toBe(true);
    expect(existsSync(join(syncDir, 'objects'))).toBe(false);
    const storedText = storedPaths.map((path) => readFileSync(path, 'utf8')).join(' ');
    expect(storedText.includes(scopeId)).toBe(false);
    for (const token of [FORGOTTEN_EVIDENCE_TOKEN, FORGOTTEN_BELIEF_TOKEN, SURVIVING_TOKEN, POST_FORGET_TOKEN]) {
      expect(storedText.includes(token)).toBe(false);
    }

    const forbiddenIds = new Set([forgottenEvidence.id, forgottenBelief.id]);
    const forbiddenTokens = [FORGOTTEN_EVIDENCE_TOKEN, FORGOTTEN_BELIEF_TOKEN];
    await assertNoStaleHits(engineA, scopeId, forbiddenIds, forbiddenTokens);
    await assertNoStaleHits(engineB, scopeId, forbiddenIds, forbiddenTokens);
    await expectPositiveRecall(engineA, scopeId, SURVIVING_TOKEN);
    await expectPositiveRecall(engineB, scopeId, SURVIVING_TOKEN);
    expect(survivingEvidence(engineA, scopeId)).toEqual(survivingEvidence(engineB, scopeId));
    expect(survivingBeliefs(engineA, scopeId)).toEqual(survivingBeliefs(engineB, scopeId));
    expect(survivingEvidenceIds(engineA, scopeId)).toEqual([survivingEvidenceRow.id, postForgetEvidence.id].sort());
    expect(survivingBeliefIds(engineA, scopeId)).toEqual([survivingBeliefRow.id, postForgetBelief.id].sort());
    expectValidAuditChain(engineA);
    expectValidAuditChain(engineB);

    closeEngine(engineA);
    closeEngine(engineB);
    engineA = openEngine(dbA);
    engineB = openEngine(dbB);
    registerReplicas(engineA, engineB, signerA, signerB);
    expect(engineA.getScope(scopeId)?.id).toBe(scopeId);
    expect(engineB.getScope(scopeId)?.id).toBe(scopeId);
    stack = buildStack({ engineA, engineB, syncDir, scopeId, scope, signerA, signerB });

    await assertNoStaleHits(engineA, scopeId, forbiddenIds, forbiddenTokens);
    await assertNoStaleHits(engineB, scopeId, forbiddenIds, forbiddenTokens);
    expect(survivingEvidence(engineA, scopeId)).toEqual(survivingEvidence(engineB, scopeId));
    expect(survivingBeliefs(engineA, scopeId)).toEqual(survivingBeliefs(engineB, scopeId));
    expect(engineA.getEvidence(forgottenEvidence.id)?.status).toBe('retracted');
    expect(engineA.getBelief(forgottenBelief.id)?.standing).toBe('retracted');
    expect(engineB.getEvidence(forgottenEvidence.id)?.status).toBe('retracted');
    expect(engineB.getBelief(forgottenBelief.id)?.standing).toBe('retracted');
    expectValidAuditChain(engineA);
    expectValidAuditChain(engineB);

    const resumedPull = await stack.coordB.run('pull');
    expect(resumedPull[0]?.errors).toEqual([]);
    expect(resumedPull[0]?.pulled).toBeGreaterThan(0);
    expect(resumedPull[0]?.tombstonesApplied).toBe(0);
    expect(allEvidenceIds(engineA, scopeId)).toEqual([forgottenEvidence.id, survivingEvidenceRow.id, postForgetEvidence.id].sort());
    expect(allEvidenceIds(engineB, scopeId)).toEqual(allEvidenceIds(engineA, scopeId));
    expect(allBeliefIds(engineA, scopeId)).toEqual([forgottenBelief.id, survivingBeliefRow.id, postForgetBelief.id].sort());
    expect(allBeliefIds(engineB, scopeId)).toEqual(allBeliefIds(engineA, scopeId));
    expect(engineB.getEvidence(forgottenEvidence.id)?.status).toBe('retracted');
    expect(engineB.getBelief(forgottenBelief.id)?.standing).toBe('retracted');
    expect(survivingEvidence(engineA, scopeId)).toEqual(survivingEvidence(engineB, scopeId));
    expect(survivingBeliefs(engineA, scopeId)).toEqual(survivingBeliefs(engineB, scopeId));
    await assertNoStaleHits(engineB, scopeId, forbiddenIds, forbiddenTokens);

    const settledPull = await stack.coordB.run('pull');
    expect(settledPull[0]?.errors).toEqual([]);
    expect(settledPull[0]?.pulled).toBe(0);
    expect(settledPull[0]?.tombstonesApplied).toBe(0);
    expect((await stack.transportB.pull()).bundles).toEqual([]);

    const postReopenEvidence = await engineA.recordEvidence(
      { scopeId, content: `${POST_REOPEN_TOKEN} record written after reopening both replicas.`, sourceClass: 'test' },
      signerA,
    );
    const postReopenBelief = await engineA.assertBelief(
      {
        scopeId,
        kind: 'fact',
        claimKey: 'p11222.aurora.reopen',
        content: `${POST_REOPEN_TOKEN} survives a restart and resumed cursor.`,
        derivedFrom: [postReopenEvidence.id],
      },
      signerA,
    );
    const resumedPush = await stack.coordA.run('push');
    expect(resumedPush[0]?.errors).toEqual([]);
    expect(resumedPush[0]?.pushed).toBeGreaterThan(0);
    const postReopenPull = await stack.coordB.run('pull');
    expect(postReopenPull[0]?.errors).toEqual([]);
    expect(postReopenPull[0]?.pulled).toBeGreaterThan(0);
    expect(engineB.getEvidence(postReopenEvidence.id)?.status).toBe('active');
    expect(engineB.getBelief(postReopenBelief.id)?.standing).not.toBe('retracted');
    const finalSettled = await stack.coordB.run('pull');
    expect(finalSettled[0]?.errors).toEqual([]);
    expect(finalSettled[0]?.pulled).toBe(0);

    const expectedEvidenceIds = [survivingEvidenceRow.id, postForgetEvidence.id, postReopenEvidence.id].sort();
    const expectedBeliefIds = [survivingBeliefRow.id, postForgetBelief.id, postReopenBelief.id].sort();
    expect(survivingEvidenceIds(engineA, scopeId)).toEqual(expectedEvidenceIds);
    expect(survivingEvidenceIds(engineB, scopeId)).toEqual(expectedEvidenceIds);
    expect(survivingBeliefIds(engineA, scopeId)).toEqual(expectedBeliefIds);
    expect(survivingBeliefIds(engineB, scopeId)).toEqual(expectedBeliefIds);
    expect(survivingEvidence(engineA, scopeId)).toEqual(survivingEvidence(engineB, scopeId));
    expect(survivingBeliefs(engineA, scopeId)).toEqual(survivingBeliefs(engineB, scopeId));
    expect(allEvidenceIds(engineA, scopeId)).toEqual([forgottenEvidence.id, ...expectedEvidenceIds].sort());
    expect(allEvidenceIds(engineB, scopeId)).toEqual(allEvidenceIds(engineA, scopeId));
    expect(allBeliefIds(engineA, scopeId)).toEqual([forgottenBelief.id, ...expectedBeliefIds].sort());
    expect(allBeliefIds(engineB, scopeId)).toEqual(allBeliefIds(engineA, scopeId));
    expect(engineA.getEvidence(forgottenEvidence.id)?.status).toBe('retracted');
    expect(engineA.getBelief(forgottenBelief.id)?.standing).toBe('retracted');
    expect(engineB.getEvidence(forgottenEvidence.id)?.status).toBe('retracted');
    expect(engineB.getBelief(forgottenBelief.id)?.standing).toBe('retracted');
    await assertNoStaleHits(engineA, scopeId, forbiddenIds, forbiddenTokens);
    await assertNoStaleHits(engineB, scopeId, forbiddenIds, forbiddenTokens);
    await expectPositiveRecall(engineA, scopeId, SURVIVING_TOKEN);
    await expectPositiveRecall(engineB, scopeId, SURVIVING_TOKEN);
    await expectPositiveRecall(engineB, scopeId, POST_REOPEN_TOKEN);

    const tombstonesA = engineA.exportSyncBundle(scopeId, 0, signerA).tombstones;
    const tombstonesB = engineB.exportSyncBundle(scopeId, 0, signerB).tombstones;
    expect(tombstonesA.length).toBeGreaterThan(0);
    expect(tombstonesB.map((tombstone) => tombstone.id)).toEqual(tombstonesA.map((tombstone) => tombstone.id));
    expect(tombstonesB.some((tombstone) => tombstone.targetId === forgottenEvidence.id)).toBe(true);
    expectValidAuditChain(engineA);
    expectValidAuditChain(engineB);
  });
});

function survivingEvidenceIds(engine: CortexEngine, scopeId: string): string[] {
  return survivingEvidence(engine, scopeId).map((row) => row.id);
}

function survivingBeliefIds(engine: CortexEngine, scopeId: string): string[] {
  return survivingBeliefs(engine, scopeId).map((row) => row.id);
}
