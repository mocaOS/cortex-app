/**
 * Wave 113 p113-18 positive control — internal sync bundle seam.
 *
 * Directly exercises packages/core/src/internal/sync-bundle-seam.ts pure
 * exported helpers and drives two real CortexEngine instances through
 * exportSyncBundle -> importSyncBundle with evidence, beliefs, derivations,
 * signed integrities, signed temporal boundaries and tombstones, then closes
 * and reopens the replica database and verifies its audit chain.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CortexEngine,
  canonicalize,
  generateKeypair,
  signPayload,
  verifySignature,
  type EntityLink,
  type EntityNode,
  type RelationEdge,
  type SyncBundle,
  type TombstoneRecord,
} from '../src/index.ts';
import {
  canonicalBundleSigningBody,
  classifyRejectedLocalOnlyTypes,
  mergeRejectedLocalOnlyTypes,
  planEntityImportOrder,
  planEntityLinkImportOrder,
  planRelationImportOrder,
  planSignedBeliefOverrides,
  planTombstoneWithdrawalOrder,
  validateSyncBundleEnvelope,
} from '../src/internal/sync-bundle-seam.ts';

const NOW = 1_760_000_000_000;
const SCOPE_ID = 'scope:p113-18-sync-bundle';
const TMP_BASE = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();

const engines: CortexEngine[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed after an explicit reopen step
    }
  }
  for (const directory of directories.splice(0)) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(TMP_BASE, prefix));
  directories.push(directory);
  return directory;
}

function openEngine(dbPath: string, now: () => number): CortexEngine {
  const engine = new CortexEngine({ dbPath, now });
  engines.push(engine);
  return engine;
}

function emptyBundle(scopeId: string): SyncBundle {
  return {
    scopeId,
    sinceSeq: 0,
    exportedAt: NOW,
    evidence: [],
    beliefs: [],
    derivations: [],
    entities: [],
    entityLinks: [],
    relations: [],
    tombstones: [],
  };
}

function makeEntity(id: string, humanId: string): EntityNode {
  return {
    id,
    scopeId: SCOPE_ID,
    name: id,
    normalizedName: id,
    kind: 'facility',
    createdAt: NOW,
    createdBy: humanId,
  };
}

function makeEntityLink(id: string, entityId: string): EntityLink {
  return {
    id,
    scopeId: SCOPE_ID,
    subjectType: 'evidence',
    subjectId: 'ev-' + id,
    entityId,
    relation: 'mentions',
    createdAt: NOW,
  };
}

function makeRelation(id: string): RelationEdge {
  return {
    id,
    scopeId: SCOPE_ID,
    fromEntityId: 'ent-1',
    toEntityId: 'ent-3',
    predicate: 'feeds',
    beliefId: 'belief-1',
    weight: 0.7,
    createdAt: NOW,
  };
}

function makeTombstone(id: string, seq: number, humanId: string): TombstoneRecord {
  return {
    id,
    scopeId: SCOPE_ID,
    valueHash: 'value-hash-' + id,
    targetId: 'evicted-' + id,
    reason: 'p113-18 direct seam tombstone',
    signedBy: humanId,
    signature: 'sig-' + id,
    createdAt: NOW + seq,
    seq,
  };
}

describe('sync-bundle-seam direct contract', () => {
  test('envelope validation, signing body and rejected local-only classification stay deterministic', () => {
    const human = generateKeypair('human:p113-18-seam', 'human');
    const base = emptyBundle(SCOPE_ID);
    base.exportedBy = human.principalId;
    const signature = signPayload(canonicalize(base), human.privateKeyPem);
    const signed: SyncBundle = { ...base, signature };
    const snapshot = JSON.stringify(signed);

    expect(validateSyncBundleEnvelope(signed)).toEqual({ ok: true });
    const missingScope = validateSyncBundleEnvelope({ ...base, scopeId: '' });
    expect(missingScope.ok).toBe(false);
    if (!missingScope.ok) {
      expect(missingScope.code).toBe('sync.invalid_bundle');
      expect(typeof missingScope.message).toBe('string');
      expect(missingScope.message.length).toBeGreaterThan(0);
    }
    const nullEnvelope = validateSyncBundleEnvelope(null as unknown as SyncBundle);
    expect(nullEnvelope.ok).toBe(false);
    if (!nullEnvelope.ok) expect(nullEnvelope.code).toBe('sync.invalid_bundle');

    const body = canonicalBundleSigningBody(signed);
    expect('signature' in body).toBe(false);
    expect(body).toEqual(base);
    expect(canonicalize(body)).toBe(canonicalize(base));
    expect(signPayload(canonicalize(body), human.privateKeyPem)).toBe(signature);
    expect(verifySignature(canonicalize(body), signature, human.publicKeyPem)).toBe(true);
    expect(JSON.stringify(signed)).toBe(snapshot);
    expect(signed.signature).toBe(signature);

    expect(classifyRejectedLocalOnlyTypes([
      'work_orders.claimed',
      'session_capture_turns',
      'continuity_grants',
    ])).toEqual(['session_capture_turns', 'continuity_grants', 'work_orders.claimed']);
    expect(classifyRejectedLocalOnlyTypes([
      'work_orders',
      'scope_policy',
      'continuityGrants',
      'session_capture_turns',
      'leases',
      'api_keys',
      'continuity_grants',
    ])).toEqual(['session_capture_turns', 'continuity_grants', 'work_orders.claimed']);
    expect(classifyRejectedLocalOnlyTypes([])).toEqual([]);
    expect(mergeRejectedLocalOnlyTypes(
      ['work_orders.claimed'],
      ['continuity_grants', 'session_capture_turns', 'work_orders.claimed'],
    )).toEqual(['session_capture_turns', 'continuity_grants', 'work_orders.claimed']);
    expect(mergeRejectedLocalOnlyTypes([], [])).toEqual([]);
  });

  test('pure import planners preserve bundle order, maps and canonical counts', () => {
    const human = generateKeypair('human:p113-18-planners', 'human');
    const entities = [
      makeEntity('ent-1', human.principalId),
      makeEntity('ent-2', human.principalId),
      makeEntity('ent-3', human.principalId),
    ];
    const entityPlan = planEntityImportOrder(entities, new Set(['ent-2']));
    expect(entityPlan.insert.map((entry) => entry.id)).toEqual(['ent-1', 'ent-3']);
    expect(entityPlan.importedCount).toBe(2);
    const emptyEntityPlan = planEntityImportOrder([], new Set<string>());
    expect(emptyEntityPlan.insert).toEqual([]);
    expect(emptyEntityPlan.importedCount).toBe(0);

    const links = [
      makeEntityLink('link-1', 'ent-1'),
      makeEntityLink('link-2', 'ent-2'),
      makeEntityLink('link-3', 'ent-3'),
    ];
    expect(planEntityLinkImportOrder(links).map((entry) => entry.id)).toEqual([
      'link-1',
      'link-2',
      'link-3',
    ]);
    expect(planEntityLinkImportOrder([])).toEqual([]);

    const relations = [makeRelation('rel-1'), makeRelation('rel-2'), makeRelation('rel-3')];
    const relationPlan = planRelationImportOrder(relations, new Set(['rel-2']));
    expect(relationPlan.insert.map((entry) => entry.id)).toEqual(['rel-1', 'rel-3']);
    expect(relationPlan.wouldImportCount).toBe(2);
    const emptyRelationPlan = planRelationImportOrder([], new Set<string>());
    expect(emptyRelationPlan.insert).toEqual([]);
    expect(emptyRelationPlan.wouldImportCount).toBe(0);

    const bundleWithOverrides: SyncBundle = {
      ...emptyBundle(SCOPE_ID),
      signedTemporalBoundaries: [
        { beliefId: 'belief-a', invalidAt: NOW + 5_000 },
        { beliefId: 'belief-b', invalidAt: null },
      ],
      signedIntegrities: [
        { beliefId: 'belief-a', integrity: 'trusted_human' },
        { beliefId: 'belief-b', integrity: 'agent_derived' },
      ],
    };
    const overrides = planSignedBeliefOverrides(bundleWithOverrides);
    expect(overrides.byBelief.get('belief-a')).toBe(NOW + 5_000);
    expect(overrides.byBelief.get('belief-b')).toBeNull();
    expect(overrides.byBelief.has('belief-missing')).toBe(false);
    expect(overrides.integrityByBelief.get('belief-a')).toBe('trusted_human');
    expect(overrides.integrityByBelief.get('belief-b')).toBe('agent_derived');
    expect(overrides.integrityByBelief.has('belief-missing')).toBe(false);
    expect(planSignedBeliefOverrides(emptyBundle(SCOPE_ID)).byBelief.size).toBe(0);

    const tombstones = [
      makeTombstone('tomb-2', 2, human.principalId),
      makeTombstone('tomb-5', 5, human.principalId),
      makeTombstone('tomb-9', 9, human.principalId),
    ];
    const tombstonePlan = planTombstoneWithdrawalOrder(tombstones);
    expect(tombstonePlan.ordered.map((entry) => entry.id)).toEqual([
      'tomb-2',
      'tomb-5',
      'tomb-9',
    ]);
    expect(tombstonePlan.maxSeq).toBe(9);
    const emptyTombstonePlan = planTombstoneWithdrawalOrder([]);
    expect(emptyTombstonePlan.ordered).toEqual([]);
    expect(emptyTombstonePlan.maxSeq).toBe(0);
  });
});

describe('sync-bundle-seam engine round trip', () => {
  test('two engine export/import preserves evidence, beliefs, derivations, signed integrities and tombstones across reopen', async () => {
    const directory = tempDir('p113-18-sync-bundle-');
    const sourceDbPath = join(directory, 'source.db');
    const targetDbPath = join(directory, 'target.db');
    const clock = { value: NOW };
    const now = () => clock.value;
    const source = openEngine(sourceDbPath, now);
    const target = openEngine(targetDbPath, now);
    const human = generateKeypair('human:p113-18-sync', 'human');
    source.registerPrincipal(human);
    target.registerPrincipal(human);
    source.createScope({ id: SCOPE_ID, name: 'p113-18 sync source', kind: 'team' }, human);
    target.createScope({ id: SCOPE_ID, name: 'p113-18 sync source', kind: 'team' }, human);

    const eMain = await source.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: 'Foundry handbook: alloy batches quench in tank seven every weekday.',
        sourceUri: 'cortex://p113-18/foundry.md',
        sourceClass: 'handbook',
        cryptoShred: true,
      },
      human,
    );
    clock.value += 1000;
    const eCorr = await source.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: 'Foundry log: tank seven temperature is checked hourly.',
        sourceUri: 'cortex://p113-18/log.md',
        sourceClass: 'log',
        cryptoShred: true,
      },
      human,
    );
    clock.value += 1000;
    const eV1 = await source.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: 'Rollout calendar: launch is Monday 09:00.',
        sourceUri: 'cortex://p113-18/rollout-v1.md',
        sourceClass: 'calendar',
        cryptoShred: true,
      },
      human,
    );
    clock.value += 1000;
    const eV2 = await source.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: 'Rollout calendar: launch moved to Tuesday 09:00.',
        sourceUri: 'cortex://p113-18/rollout-v2.md',
        sourceClass: 'calendar',
        cryptoShred: true,
      },
      human,
    );
    clock.value += 1000;
    const bannedValue = 'Obsolete schedule marker: p11318-lantern.';
    const eBan = await source.recordEvidence(
      {
        scopeId: SCOPE_ID,
        content: bannedValue,
        sourceUri: 'cortex://p113-18/legacy.md',
        sourceClass: 'note',
        cryptoShred: true,
      },
      human,
    );
    clock.value += 1000;

    const bMain = await source.assertBelief(
      {
        scopeId: SCOPE_ID,
        kind: 'fact',
        claimKey: 'p11318.quench',
        content: 'Alloy batches quench in tank seven every weekday.',
        derivedFrom: [eMain.id],
        validAt: NOW,
      },
      human,
    );
    const replay = await source.assertBelief(
      {
        scopeId: SCOPE_ID,
        kind: 'fact',
        claimKey: 'p11318.quench',
        content: 'Alloy batches quench in tank seven every weekday.',
        derivedFrom: [eCorr.id],
        validAt: NOW,
      },
      human,
    );
    expect(replay.id).toBe(bMain.id);
    clock.value += 1000;
    const bV1 = await source.assertBelief(
      {
        scopeId: SCOPE_ID,
        kind: 'fact',
        claimKey: 'p11318.rollout',
        content: 'Launch is Monday 09:00.',
        derivedFrom: [eV1.id],
        validAt: NOW,
      },
      human,
    );
    clock.value += 1000;
    const bV2 = await source.assertBelief(
      {
        scopeId: SCOPE_ID,
        kind: 'fact',
        claimKey: 'p11318.rollout',
        operation: 'supersede',
        content: 'Launch is Tuesday 09:00.',
        derivedFrom: [eV2.id],
        validAt: NOW + 60_000,
      },
      human,
    );
    clock.value += 1000;
    const bBan = await source.assertBelief(
      {
        scopeId: SCOPE_ID,
        kind: 'fact',
        claimKey: 'p11318.legacy',
        content: 'Obsolete marker p11318-lantern is retired.',
        derivedFrom: [eBan.id],
        validAt: NOW,
      },
      human,
    );
    expect(source.verifyAuditChain().ok).toBe(true);

    const preBundle = source.exportSyncBundle(SCOPE_ID, 0, human);
    expect(preBundle.scopeId).toBe(SCOPE_ID);
    expect(preBundle.exportedBy).toBe(human.principalId);
    expect(typeof preBundle.signature).toBe('string');
    expect(validateSyncBundleEnvelope(preBundle)).toEqual({ ok: true });
    const preEvidenceIds = preBundle.evidence.map((row) => row.id);
    for (const id of [eMain.id, eCorr.id, eV1.id, eV2.id, eBan.id]) {
      expect(preEvidenceIds).toContain(id);
    }
    const preBeliefIds = preBundle.beliefs.map((row) => row.id);
    for (const id of [bMain.id, bV1.id, bV2.id, bBan.id]) {
      expect(preBeliefIds).toContain(id);
    }
    expect(preBundle.tombstones).toEqual([]);
    expect(preBundle.signedIntegrities?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(preBundle.signedIntegrities?.some((entry) => entry.beliefId === bMain.id)).toBe(true);
    expect(preBundle.signedTemporalBoundaries?.some((entry) => entry.beliefId === bV1.id)).toBe(true);
    expect(preBundle.derivations.some((edge) => edge.childId === bMain.id && edge.parentId === eMain.id && edge.attachedAfterSign !== true)).toBe(true);
    expect(preBundle.derivations.some((edge) => edge.childId === bMain.id && edge.parentId === eCorr.id && edge.attachedAfterSign === true)).toBe(true);
    expect(preBundle.derivations.some((edge) => edge.childId === bV2.id && edge.parentId === eV2.id)).toBe(true);

    const preBody = canonicalBundleSigningBody(preBundle);
    expect('signature' in preBody).toBe(false);
    expect(verifySignature(canonicalize(preBody), preBundle.signature as string, human.publicKeyPem)).toBe(true);

    const preOverrides = planSignedBeliefOverrides(preBundle);
    const mainIntegrity = preBundle.signedIntegrities?.find((entry) => entry.beliefId === bMain.id)?.integrity;
    expect(mainIntegrity).toBeDefined();
    expect(preOverrides.integrityByBelief.get(bMain.id)).toBe(mainIntegrity);
    const oldBoundary = preBundle.signedTemporalBoundaries?.find((entry) => entry.beliefId === bV1.id);
    expect(oldBoundary).toBeDefined();
    expect(preOverrides.byBelief.get(bV1.id)).toBe(oldBoundary?.invalidAt ?? null);
    const preTombstonePlan = planTombstoneWithdrawalOrder(preBundle.tombstones);
    expect(preTombstonePlan.ordered).toEqual([]);
    expect(preTombstonePlan.maxSeq).toBe(0);

    const preImport = await target.importSyncBundle(preBundle, human);
    expect(preImport.signatureValid).toBe(true);
    expect(preImport.evidenceImported).toBe(preBundle.evidence.length);
    expect(preImport.beliefsImported).toBe(preBundle.beliefs.length);
    expect(preImport.derivationsImported).toBe(preBundle.derivations.length);
    expect(preImport.entitiesImported).toBe(preBundle.entities.length);
    expect(preImport.relationsImported).toBe(preBundle.relations.length);
    expect(preImport.tombstonesImported).toBe(0);
    expect(preImport.tombstoneBlocked).toBe(0);
    expect(preImport.evidenceRetractedByTombstone).toEqual([]);
    expect(preImport.skipped).toBe(0);
    expect(target.getEvidence(eMain.id)?.content).toContain('Foundry handbook');
    expect(target.getBelief(bMain.id)?.content).toBe('Alloy batches quench in tank seven every weekday.');
    expect(target.verifyAuditChain().ok).toBe(true);

    const forgotten = source.forget(
      {
        scopeId: SCOPE_ID,
        evidenceId: eBan.id,
        reason: 'p113-18 positive tombstone',
        cryptoShred: true,
      },
      human,
    );
    expect(forgotten.retractedEvidenceIds).toContain(eBan.id);
    expect(forgotten.retractedBeliefIds).toContain(bBan.id);
    expect(forgotten.tombstoneIds.length).toBeGreaterThan(0);
    expect(source.verifyAuditChain().ok).toBe(true);

    const postBundle = source.exportSyncBundle(SCOPE_ID, 0, human);
    expect(postBundle.tombstones.length).toBeGreaterThan(0);
    expect(postBundle.tombstones.some((entry) => forgotten.tombstoneIds.includes(entry.id))).toBe(true);
    expect(validateSyncBundleEnvelope(postBundle)).toEqual({ ok: true });
    const postBody = canonicalBundleSigningBody(postBundle);
    expect(verifySignature(canonicalize(postBody), postBundle.signature as string, human.publicKeyPem)).toBe(true);
    const postTombstonePlan = planTombstoneWithdrawalOrder(postBundle.tombstones);
    expect(postTombstonePlan.ordered.map((entry) => entry.id)).toEqual(postBundle.tombstones.map((entry) => entry.id));
    expect(postTombstonePlan.maxSeq).toBeGreaterThanOrEqual(Math.max(...postBundle.tombstones.map((entry) => entry.seq)));
    expect(postTombstonePlan.maxSeq).toBe(Math.max(...postBundle.tombstones.map((entry) => entry.seq)));
    expect(postBundle.signedIntegrities?.some((entry) => entry.beliefId === bV2.id)).toBe(true);
    expect(postBundle.signedTemporalBoundaries?.some((entry) => entry.beliefId === bV1.id)).toBe(true);

    const deletionImport = await target.importSyncBundle(postBundle, human);
    expect(deletionImport.signatureValid).toBe(true);
    expect(deletionImport.tombstonesImported).toBe(postBundle.tombstones.length);
    expect(deletionImport.evidenceRetractedByTombstone).toContain(eBan.id);
    expect(deletionImport.evidenceImported).toBe(0);
    expect(deletionImport.beliefsImported).toBe(0);
    expect(deletionImport.skipped).toBeGreaterThan(0);
    expect(target.getEvidence(eBan.id)?.status).toBe('retracted');
    expect(target.getEvidence(eBan.id)?.content).toBeNull();
    expect(target.getBelief(bBan.id)?.standing).toBe('retracted');

    const repeatedImport = await target.importSyncBundle(postBundle, human);
    expect(repeatedImport.signatureValid).toBe(true);
    expect(repeatedImport.tombstonesImported).toBe(0);
    expect(repeatedImport.evidenceImported).toBe(0);
    expect(repeatedImport.beliefsImported).toBe(0);
    expect(repeatedImport.evidenceRetractedByTombstone).toEqual([]);
    expect(target.getEvidence(eBan.id)?.status).toBe('retracted');

    let blockedCode = '';
    try {
      await target.recordEvidence(
        {
          scopeId: SCOPE_ID,
          content: bannedValue,
          sourceUri: 'cortex://p113-18/resurrect.md',
          sourceClass: 'note',
        },
        human,
      );
    } catch (error) {
      blockedCode = (error as { code?: string }).code ?? '';
    }
    expect(blockedCode).toBe('tombstone_blocked');

    target.close();
    const reopened = openEngine(targetDbPath, now);
    const audit = reopened.verifyAuditChain();
    expect(audit.ok).toBe(true);
    expect(audit.failures).toEqual([]);
    expect(audit.auditEntries).toBeGreaterThan(0);
    expect(audit.beliefChecked).toBeGreaterThanOrEqual(4);

    const reopenedEvidence = reopened.getEvidence(eMain.id);
    expect(reopenedEvidence?.status).toBe('active');
    expect(reopenedEvidence?.content).toContain('Foundry handbook');
    expect(reopened.getEvidence(eV2.id)?.content).toContain('Tuesday');
    expect(reopened.getEvidence(eBan.id)?.status).toBe('retracted');
    expect(reopened.getEvidence(eBan.id)?.content).toBeNull();
    expect(reopened.getBelief(bMain.id)?.content).toBe('Alloy batches quench in tank seven every weekday.');
    expect(reopened.getBelief(bV1.id)?.standing).toBe('superseded');
    expect(reopened.getBelief(bV2.id)?.content).toContain('Tuesday');
    expect(reopened.getBelief(bBan.id)?.standing).toBe('retracted');

    const derivationRows = reopened.writeGateway.all<{
      child_id: string;
      parent_type: string;
      parent_id: string;
      edge_strength: string;
      attached_after_sign: number;
    }>(
      'SELECT child_id, parent_type, parent_id, edge_strength, attached_after_sign FROM derivations WHERE scope_id = ? ORDER BY child_id, parent_id',
      [SCOPE_ID],
    );
    const findEdge = (childId: string, parentId: string) =>
      derivationRows.find((row) => row.child_id === childId && row.parent_id === parentId);
    expect(findEdge(bMain.id, eMain.id)?.parent_type).toBe('evidence');
    expect(Number(findEdge(bMain.id, eMain.id)?.attached_after_sign ?? -1)).toBe(0);
    expect(findEdge(bMain.id, eCorr.id)?.parent_type).toBe('evidence');
    expect(Number(findEdge(bMain.id, eCorr.id)?.attached_after_sign ?? -1)).toBe(1);
    expect(findEdge(bV1.id, eV1.id)?.parent_type).toBe('evidence');
    expect(findEdge(bV2.id, eV2.id)?.parent_type).toBe('evidence');

    for (const entry of postBundle.signedIntegrities ?? []) {
      const row = reopened.writeGateway.get<{ signed_integrity: string | null }>(
        'SELECT signed_integrity FROM beliefs WHERE id = ?',
        [entry.beliefId],
      );
      expect(row?.signed_integrity).toBe(entry.integrity);
    }
    for (const entry of postBundle.signedTemporalBoundaries ?? []) {
      const row = reopened.writeGateway.get<{
        signed_invalid_at: number | null;
        signed_invalid_at_set: number;
      }>(
        'SELECT signed_invalid_at, signed_invalid_at_set FROM beliefs WHERE id = ?',
        [entry.beliefId],
      );
      expect(Number(row?.signed_invalid_at_set ?? 0)).toBe(1);
      expect(row?.signed_invalid_at ?? null).toBe(entry.invalidAt ?? null);
    }

    const importAuditEntries = reopened.writeGateway
      .auditEntries()
      .filter((entry) => entry.entryType === 'sync.import');
    expect(importAuditEntries.length).toBeGreaterThanOrEqual(2);
  }, 60_000);
});
