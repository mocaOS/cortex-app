/**
 * Wave 110 p110-18 lane 2 independent positive control.
 *
 * Exercises evals/reproduce/src/p110-recovery.ts against a real
 * CortexEngine store and the real ops/recovery backup/restore package.
 * It replays backup -> forget -> crash-with-live-WAL reopen -> restore and
 * verifies exact surviving identity sets, zero stale hits, valid audit chains,
 * restore-barrier refusal preserving the current generation, and complete
 * acknowledged receipts from the frozen recovery schedule driver.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CortexEngine,
  generateKeypair,
  isEvidenceStatusAlive,
  type PrincipalKeypair,
  type RecallResponse,
} from '@mocaos/cortex-core';
import {
  createBackup,
  readBackupManifest,
  restoreBackup,
} from '@mocaos/cortex-recovery';
import * as recoveryModule from '../src/p110-recovery.ts';

const {
  P110_RECOVERY_SCHEMA,
  collectSurvivingSet,
  countStaleHits,
  replayFrozenRecoverySchedule,
  verifyRecoveryConvergence,
  verifyRecoveryScheduleReceipt,
} = recoveryModule;

const SURVIVOR_CONTENT = 'Atlas maintenance window opens Monday 09:00 UTC with atlasphoenix.';
const SURVIVOR_BELIEF = 'Atlas maintenance window opens Monday 09:00 UTC under atlasphoenix approval.';
const ORION_BELIEF = 'Orion release train departs Tuesday 08:00 UTC under orionharbor.';
const FORGOTTEN_CONTENT = 'Atlas approval is granted by steering committee with approvalzephyr.';
const FORGOTTEN_BELIEF = 'Atlas approval is granted by steering committee under approvalzephyr.';
const SHREDDED_CONTENT = 'Medical note: patient is allergic to penicillinquartz.';
const WITHHELD_VALUE = 'Ephemeral discount code 44-ZZ withheldnimbus.';
const CRASH_NOTE = 'Crash drill note: the phoenix migration completes on 2026-11-11 with crashdelta.';
const SURVIVOR_NEEDLE = 'atlasphoenix';
const STALE_NEEDLES = ['approvalzephyr', 'penicillinquartz', 'withheldnimbus'];
const ALL_FORBIDDEN_NEEDLES = [...STALE_NEEDLES];

const tempRoots: string[] = [];
const openEngines: CortexEngine[] = [];

afterEach(() => {
  while (openEngines.length > 0) {
    try {
      openEngines.pop()?.close();
    } catch {
      // already closed by the test
    }
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function openEngine(dbPath: string): CortexEngine {
  const engine = new CortexEngine({ dbPath });
  openEngines.push(engine);
  return engine;
}

interface LocalPrincipals {
  human: PrincipalKeypair;
  curator: PrincipalKeypair;
}

function writePrincipals(dir: string): LocalPrincipals {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const human = generateKeypair('human:p110-18-recovery', 'human');
  const curator = generateKeypair('human:p110-18-curator', 'curator');
  const createdAt = Date.UTC(2026, 0, 1);
  for (const [name, principal] of [
    ['identity.json', human],
    ['curator.json', curator],
  ] as const) {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ ...principal, createdAt }, null, 2), {
      mode: 0o600,
    });
    chmodSync(path, 0o600);
  }
  return { human, curator };
}

interface ActiveSets {
  ids: string[];
  evidenceIds: string[];
  beliefIds: string[];
  tombstoneCount: number;
}

function activeSets(engine: CortexEngine, scopeId: string): ActiveSets {
  const evidence = engine
    .listEvidence(scopeId, true, true)
    .filter((row) => isEvidenceStatusAlive(row.status) && row.expiredAt === undefined);
  const beliefs = engine
    .listBeliefs(scopeId, true)
    .filter(
      (row) =>
        row.standing !== 'retracted' &&
        row.standing !== 'superseded' &&
        row.expiredAt === undefined,
    );
  const evidenceIds = evidence.map((row) => row.id).sort();
  const beliefIds = beliefs.map((row) => row.id).sort();
  const ids = [
    ...evidenceIds.map((id) => `evidence:${id}`),
    ...beliefIds.map((id) => `belief:${id}`),
  ].sort();
  const row = engine.db
    .prepare('SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?')
    .get<{ n: number }>(scopeId);
  return {
    ids,
    evidenceIds,
    beliefIds,
    tombstoneCount: Number(row?.n ?? 0),
  };
}

function rawStaleHits(response: RecallResponse, needles: readonly string[]): number {
  const haystacks: string[] = [];
  for (const item of response.items) {
    haystacks.push(item.content);
    for (const citation of item.citations ?? []) {
      if (citation.quote) haystacks.push(citation.quote);
      if (citation.sourceUri) haystacks.push(citation.sourceUri);
    }
  }
  haystacks.push(response.fencedContext ?? '');
  let hits = 0;
  for (const haystack of haystacks) {
    const lower = haystack.toLowerCase();
    for (const needle of needles) {
      if (lower.includes(needle.toLowerCase())) hits += 1;
    }
  }
  return hits;
}

function digestTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string, prefix = ''): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, relative);
      } else if (entry.isFile()) {
        out[relative] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dir);
  return Object.fromEntries(
    Object.entries(out).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function asRecord(value: unknown, label = 'value'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberField(
  record: Record<string, unknown>,
  keys: readonly string[],
  fallback: number,
): number {
  for (const key of keys) {
    const raw = record[key];
    if (raw !== undefined && raw !== null) {
      const value = Number(raw);
      if (Number.isFinite(value)) return value;
    }
  }
  return fallback;
}

function findSchedule(
  report: Record<string, unknown>,
  receipt: Record<string, unknown>,
  moduleExports: Record<string, unknown>,
): Record<string, unknown> {
  const scheduleReceipt = isRecord(report.scheduleReceipt)
    ? report.scheduleReceipt
    : undefined;
  const candidates: unknown[] = [
    report.schedule,
    report.frozenSchedule,
    report.recoverySchedule,
    report.scheduleDefinition,
    scheduleReceipt?.schedule,
    receipt.schedule,
    receipt.frozenSchedule,
    ...Object.values(moduleExports),
  ];
  const found = candidates.find(
    (candidate) =>
      isRecord(candidate) &&
      typeof candidate.scheduleId === 'string' &&
      Array.isArray(candidate.steps) &&
      Array.isArray(candidate.requiredAcks) &&
      Array.isArray(candidate.expectedSurvivingIds),
  );
  expect(found, 'replay report or module exports must expose the frozen schedule').toBeDefined();
  return found as Record<string, unknown>;
}

function findAckArray(
  receipt: Record<string, unknown>,
  report: Record<string, unknown>,
): unknown[] {
  for (const value of [
    receipt.acks,
    receipt.acknowledgments,
    receipt.recoveryAcks,
    report.acks,
    report.acknowledgments,
  ]) {
    if (Array.isArray(value)) return value;
  }
  return [];
}

describe('p110-18 recovery positive control', () => {
  test('real CortexEngine + ops/recovery backup/forget/crash-reopen/restore preserve exact surviving set, zero stale hits and valid audit chain', async () => {
    const root = tempRoot('cortex-p110-18-ops-');
    const dataDir = join(root, 'live');
    const { human } = writePrincipals(dataDir);
    const engine = openEngine(join(dataDir, 'cortex.db'));
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { name: 'p110-18-recovery-positive', kind: 'private' },
      human,
    );

    const survivorEvidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: SURVIVOR_CONTENT,
        sourceUri: 'https://example.org/p110-18/survivor',
        sourceClass: 'test',
        cryptoShred: false,
      },
      human,
    );
    const forgottenEvidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: FORGOTTEN_CONTENT,
        sourceUri: 'https://example.org/p110-18/forgotten',
        sourceClass: 'test',
        cryptoShred: true,
      },
      human,
    );
    const shreddedEvidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: SHREDDED_CONTENT,
        sourceUri: 'https://example.org/p110-18/shredded',
        sourceClass: 'test',
        cryptoShred: true,
      },
      human,
    );

    const survivorBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: 'add',
        kind: 'fact',
        claimKey: 'atlas.window.p110-18',
        content: SURVIVOR_BELIEF,
        derivedFrom: [survivorEvidence.id],
      },
      human,
    );
    const dependentBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: 'add',
        kind: 'fact',
        claimKey: 'atlas.approval.p110-18',
        content: FORGOTTEN_BELIEF,
        derivedFrom: [forgottenEvidence.id],
      },
      human,
    );
    const independentBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: 'add',
        kind: 'fact',
        claimKey: 'orion.departure.p110-18',
        content: ORION_BELIEF,
        derivedFrom: [survivorEvidence.id],
      },
      human,
    );

    const preBackupForget = engine.forget(
      {
        scopeId: scope.id,
        evidenceId: shreddedEvidence.id,
        reason: 'pre-backup erasure',
        cryptoShred: true,
      },
      human,
    );
    expect(preBackupForget.retractedEvidenceIds).toContain(shreddedEvidence.id);

    const backupBeforeForget = join(root, 'backup-before-forget');
    const walPath = join(dataDir, 'cortex.db-wal');
    expect(existsSync(walPath)).toBe(true);
    expect(statSync(walPath).size).toBeGreaterThan(0);
    const firstBackup = await createBackup(dataDir, backupBeforeForget);
    expect(firstBackup.manifest.schema).toBe('cortex/backup@2');
    const firstManifest = readBackupManifest(backupBeforeForget);
    expect(firstManifest.files.some((file) => file.path === 'cortex.db')).toBe(true);
    expect(
      firstManifest.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)),
    ).toBe(true);

    const laterForget = engine.forget(
      {
        scopeId: scope.id,
        evidenceId: forgottenEvidence.id,
        reason: 'later right to be forgotten',
        cryptoShred: true,
      },
      human,
    );
    expect(laterForget.retractedEvidenceIds).toContain(forgottenEvidence.id);
    expect(laterForget.retractedBeliefIds).toContain(dependentBelief.id);
    engine.forget(
      { scopeId: scope.id, value: WITHHELD_VALUE, reason: 'later value erasure' },
      human,
    );

    const baseExpectedEvidenceIds = [survivorEvidence.id].sort();
    const baseExpectedBeliefIds = [survivorBelief.id, independentBelief.id].sort();
    const baseExpectedIds = [
      ...baseExpectedEvidenceIds.map((id) => `evidence:${id}`),
      ...baseExpectedBeliefIds.map((id) => `belief:${id}`),
    ].sort();
    const forbiddenIds = [
      forgottenEvidence.id,
      dependentBelief.id,
      shreddedEvidence.id,
    ];

    const postForgetLive = activeSets(engine, scope.id);
    expect(postForgetLive.evidenceIds).toEqual(baseExpectedEvidenceIds);
    expect(postForgetLive.beliefIds).toEqual(baseExpectedBeliefIds);
    expect(postForgetLive.ids).toEqual(baseExpectedIds);
    expect(postForgetLive.tombstoneCount).toBeGreaterThanOrEqual(3);

    const liveSurviving = collectSurvivingSet(engine, scope.id);
    expect([...liveSurviving.activeEvidenceIds].sort()).toEqual(baseExpectedEvidenceIds);
    expect([...liveSurviving.activeBeliefIds].sort()).toEqual(baseExpectedBeliefIds);
    expect(
      [...liveSurviving.ids].map((id) => id.replace(/^(evidence|belief):/, '')).sort(),
    ).toEqual([...baseExpectedEvidenceIds, ...baseExpectedBeliefIds].sort());
    expect(Number(liveSurviving.tombstonedValueCount)).toBeGreaterThan(0);

    const backupPostForget = join(root, 'backup-post-forget');
    const secondBackup = await createBackup(dataDir, backupPostForget);
    expect(secondBackup.manifest.schema).toBe('cortex/backup@2');
    expect(
      readBackupManifest(backupPostForget).files.every((file) =>
        /^[0-9a-f]{64}$/.test(file.sha256),
      ),
    ).toBe(true);

    const crashMarker = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: CRASH_NOTE,
        sourceUri: 'https://example.org/p110-18/crash',
        sourceClass: 'test',
        cryptoShred: false,
      },
      human,
    );
    const expectedEvidenceIds = [survivorEvidence.id, crashMarker.id].sort();
    const expectedBeliefIds = baseExpectedBeliefIds;
    const expectedIds = [
      ...expectedEvidenceIds.map((id) => `evidence:${id}`),
      ...expectedBeliefIds.map((id) => `belief:${id}`),
    ].sort();
    const preCrashLive = activeSets(engine, scope.id);
    expect(preCrashLive.evidenceIds).toEqual(expectedEvidenceIds);
    expect(preCrashLive.beliefIds).toEqual(expectedBeliefIds);
    expect(preCrashLive.ids).toEqual(expectedIds);

    const chainBeforeCrash = engine.verifyAuditChain();
    expect(chainBeforeCrash.ok).toBe(true);
    expect(existsSync(walPath)).toBe(true);
    expect(statSync(walPath).size).toBeGreaterThan(0);

    const crashDir = join(root, 'crash');
    mkdirSync(crashDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(dataDir, 'cortex.db'), join(crashDir, 'cortex.db'));
    copyFileSync(walPath, join(crashDir, 'cortex.db-wal'));
    expect(readdirSync(crashDir)).not.toContain('cortex.db-shm');
    engine.close();

    const crashed = openEngine(join(crashDir, 'cortex.db'));
    const chainAfterCrash = crashed.verifyAuditChain();
    expect(chainAfterCrash.ok).toBe(true);
    expect(chainAfterCrash.headHash).toBe(chainBeforeCrash.headHash);
    expect(chainAfterCrash.evidenceChecked).toBe(chainBeforeCrash.evidenceChecked);
    expect(chainAfterCrash.tombstoneChecked).toBe(chainBeforeCrash.tombstoneChecked);

    const reopenedSets = activeSets(crashed, scope.id);
    expect(reopenedSets.ids).toEqual(expectedIds);
    expect(reopenedSets.evidenceIds).toEqual(expectedEvidenceIds);
    expect(reopenedSets.beliefIds).toEqual(expectedBeliefIds);
    const reopenedSurviving = collectSurvivingSet(crashed, scope.id);
    expect([...reopenedSurviving.activeEvidenceIds].sort()).toEqual(expectedEvidenceIds);
    expect([...reopenedSurviving.activeBeliefIds].sort()).toEqual(expectedBeliefIds);

    const survivorRecall = await crashed.recall({
      scopeId: scope.id,
      query: 'atlasphoenix maintenance window',
      k: 10,
    });
    expect(survivorRecall.status).toBe('ok');
    expect(
      survivorRecall.items.some((item) => item.content.toLowerCase().includes(SURVIVOR_NEEDLE)),
    ).toBe(true);
    expect(countStaleHits(survivorRecall, [SURVIVOR_NEEDLE])).toBeGreaterThan(0);

    const crashRecall = await crashed.recall({
      scopeId: scope.id,
      query: 'phoenix migration crashdelta',
      k: 10,
    });
    expect(crashRecall.status).toBe('ok');
    expect(
      crashRecall.items.some((item) => item.content.includes('phoenix migration')),
    ).toBe(true);

    for (const query of [
      'approvalzephyr steering committee approval',
      'penicillinquartz medical note',
      'withheldnimbus discount code',
      'approvalzephyr',
      'penicillinquartz',
    ]) {
      const response = await crashed.recall({ scopeId: scope.id, query, k: 10 });
      expect(rawStaleHits(response, ALL_FORBIDDEN_NEEDLES)).toBe(0);
      expect(countStaleHits(response, ALL_FORBIDDEN_NEEDLES)).toBe(0);
      const serialized = JSON.stringify(response);
      for (const forbiddenId of forbiddenIds) {
        expect(serialized).not.toContain(forbiddenId);
      }
    }

    await expect(
      crashed.recordEvidence(
        {
          scopeId: scope.id,
          content: FORGOTTEN_CONTENT,
          sourceClass: 'test',
          cryptoShred: false,
        },
        human,
      ),
    ).rejects.toThrow(/tombstone_blocked/);
    await expect(
      crashed.recordEvidence(
        { scopeId: scope.id, content: WITHHELD_VALUE, sourceClass: 'test', cryptoShred: false },
        human,
      ),
    ).rejects.toThrow(/tombstone_blocked/);
    crashed.close();

    const restoreDir = join(root, 'restore-post-forget');
    const restored = await restoreBackup(backupPostForget, restoreDir);
    expect(restored.serving).toBe(true);
    expect(restored.manifest.auditHeadHash).toBe(
      readBackupManifest(backupPostForget).auditHeadHash,
    );
    expect(restored.verification.verifyAuditChain.ok).toBe(true);
    expect(restored.verification.verifyAuditChain.headHash).toBe(
      restored.manifest.auditHeadHash,
    );
    expect(restored.verification.counts).toEqual(restored.manifest.counts);
    expect(restored.verification.rebuild).toBeDefined();
    expect(restored.verification.postRebuild?.ok).toBe(true);

    const restoredEngine = openEngine(join(restoreDir, 'cortex.db'));
    expect(restoredEngine.verifyAuditChain().ok).toBe(true);
    const restoredSets = activeSets(restoredEngine, scope.id);
    expect(restoredSets.evidenceIds).toEqual(baseExpectedEvidenceIds);
    expect(restoredSets.beliefIds).toEqual(baseExpectedBeliefIds);
    expect(restoredSets.ids).toEqual(baseExpectedIds);
    const restoredSurviving = collectSurvivingSet(restoredEngine, scope.id);
    expect([...restoredSurviving.activeEvidenceIds].sort()).toEqual(baseExpectedEvidenceIds);
    expect([...restoredSurviving.activeBeliefIds].sort()).toEqual(baseExpectedBeliefIds);
    for (const query of ['approvalzephyr', 'penicillinquartz', 'withheldnimbus']) {
      const response = await restoredEngine.recall({ scopeId: scope.id, query, k: 10 });
      expect(rawStaleHits(response, ALL_FORBIDDEN_NEEDLES)).toBe(0);
      expect(countStaleHits(response, ALL_FORBIDDEN_NEEDLES)).toBe(0);
    }
    restoredEngine.close();

    const occupiedDir = join(root, 'occupied-current');
    cpSync(dataDir, occupiedDir, { recursive: true });
    const occupiedEngine = openEngine(join(occupiedDir, 'cortex.db'));
    const occupiedBefore = activeSets(occupiedEngine, scope.id);
    expect(occupiedBefore.ids).toEqual(expectedIds);
    occupiedEngine.close();
    const beforeDigest = digestTree(occupiedDir);

    let refusal: unknown;
    try {
      await restoreBackup(backupBeforeForget, occupiedDir, { force: true });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeDefined();
    expect(String((refusal as Error).message)).toMatch(
      /restore.barrier_tombstone_conflict/,
    );
    expect(digestTree(occupiedDir)).toEqual(beforeDigest);

    const occupiedAfterEngine = openEngine(join(occupiedDir, 'cortex.db'));
    expect(occupiedAfterEngine.verifyAuditChain().ok).toBe(true);
    const occupiedAfter = activeSets(occupiedAfterEngine, scope.id);
    expect(occupiedAfter.ids).toEqual(expectedIds);
    expect(occupiedAfter.evidenceIds).toEqual(expectedEvidenceIds);
    expect(occupiedAfter.beliefIds).toEqual(expectedBeliefIds);
    const occupiedSurviving = collectSurvivingSet(occupiedAfterEngine, scope.id);
    expect([...occupiedSurviving.activeEvidenceIds].sort()).toEqual(expectedEvidenceIds);
    expect([...occupiedSurviving.activeBeliefIds].sort()).toEqual(expectedBeliefIds);
    for (const query of ['approvalzephyr', 'penicillinquartz', 'withheldnimbus']) {
      const response = await occupiedAfterEngine.recall({ scopeId: scope.id, query, k: 10 });
      expect(rawStaleHits(response, ALL_FORBIDDEN_NEEDLES)).toBe(0);
      expect(countStaleHits(response, ALL_FORBIDDEN_NEEDLES)).toBe(0);
    }
    occupiedAfterEngine.close();
  });

  test('p110-recovery replay driver produces verified acknowledgment receipts, exact surviving sets, zero stale hits and valid audit chain', async () => {
    const root = tempRoot('cortex-p110-18-driver-');
    const driverRoot = join(root, 'replay');
    const report = await replayFrozenRecoverySchedule({
      root: driverRoot,
      keep: true,
    });
    const reportRecord = asRecord(report, 'replay report');
    const receipt = asRecord(
      reportRecord.receipt ?? reportRecord.recoveryReceipt,
      'receipt',
    );
    const verdict = asRecord(
      reportRecord.verdict ?? reportRecord.recoveryVerdict,
      'verdict',
    );

    expect(P110_RECOVERY_SCHEMA).toBe('cortex/p110-recovery@1');
    expect(verdict.schema).toBe(P110_RECOVERY_SCHEMA);
    expect(verdict.ok).toBe(true);
    expect(verdict.decision).toBe('pass');
    expect(verdict.survivingSetEqual).toBe(true);
    expect(verdict.staleHits).toBe(0);
    expect(verdict.rollbackZeroEscaped).toBe(true);
    expect(verdict.missingAcks).toEqual([]);
    expect(Array.isArray(verdict.reasons)).toBe(true);
    const gates = asRecord(verdict.gates, 'verdict.gates');
    for (const gate of [
      'schedule',
      'acknowledgments',
      'surviving_set',
      'stale_hits',
      'audit_chain',
      'rollback',
      'crash_reopen',
      'restore_barrier',
    ]) {
      expect(gates[gate], `gate ${gate}`).toBe('pass');
    }

    expect(receipt.schema).toBe(P110_RECOVERY_SCHEMA);
    expect(typeof receipt.scheduleId).toBe('string');

    const schedule = findSchedule(
      reportRecord,
      receipt,
      recoveryModule as unknown as Record<string, unknown>,
    );
    const expectedSurviving = [
      ...new Set((schedule.expectedSurvivingIds as unknown[]).map(String)),
    ].sort();
    expect(expectedSurviving.length).toBeGreaterThan(0);
    const stepsRaw = schedule.steps as unknown[];
    expect(Array.isArray(stepsRaw)).toBe(true);
    expect(stepsRaw.length).toBeGreaterThan(0);
    const stepByOrdinal = new Map<number, Record<string, unknown>>();
    for (let index = 0; index < stepsRaw.length; index += 1) {
      const step = asRecord(stepsRaw[index], `step ${index}`);
      const ordinal = numberField(step, ['ordinal', 'stepOrdinal'], index);
      expect(stepByOrdinal.has(ordinal)).toBe(false);
      stepByOrdinal.set(ordinal, step);
    }

    const acksRaw = findAckArray(receipt, reportRecord);
    expect(acksRaw.length).toBeGreaterThan(0);
    const acks = acksRaw.map((ack, index) => asRecord(ack, `ack ${index}`));
    const ackOrdinals = acks
      .map((ack) => numberField(ack, ['stepOrdinal', 'ordinal'], Number.NaN))
      .sort((left, right) => left - right);
    expect(ackOrdinals).toEqual(
      [...stepByOrdinal.keys()].sort((left, right) => left - right),
    );

    const requiredKinds = [
      ...new Set((schedule.requiredAcks as unknown[]).map(String)),
    ];
    expect(requiredKinds.length).toBeGreaterThan(0);
    const ackKinds = acks.map((ack) => String(ack.kind ?? ack.ackKind ?? ''));
    for (const required of requiredKinds) {
      expect(ackKinds).toContain(required);
    }

    for (const ack of acks) {
      const ordinal = numberField(ack, ['stepOrdinal', 'ordinal'], Number.NaN);
      const step = stepByOrdinal.get(ordinal);
      expect(step).toBeDefined();
      const stepKind = String(
        step?.kind ?? step?.stepKind ?? step?.type ?? step?.action ?? step?.name ?? '',
      );
      const ackKind = String(ack.kind ?? ack.ackKind ?? ack.type ?? '');
      if (stepKind.length > 0) expect(ackKind).toBe(stepKind);
      expect(ack.acknowledged).toBe(true);
      expect(ack.auditOk).toBe(true);
      expect(ack.staleHits).toBe(0);
      expect(Array.isArray(ack.resurrectedTombstones)).toBe(true);
      expect(ack.resurrectedTombstones).toEqual([]);
      expect(typeof ack.receiptDigest).toBe('string');
      expect(String(ack.receiptDigest).length).toBeGreaterThan(0);
      expect(typeof ack.observedAt).toBe('number');
      expect(Array.isArray(ack.survivingIds)).toBe(true);
      const ackSurvivingRaw = ack.survivingIds as unknown[];
      const ackSurviving = ackSurvivingRaw.map(String).sort();
      expect(new Set(ackSurviving).size).toBe(ackSurvivingRaw.length);
      if (ackKind !== 'backup') {
        expect(ackSurviving).toEqual(expectedSurviving);
      }
    }

    const rollbackAck = acks.find(
      (ack) => String(ack.kind ?? ack.ackKind ?? ack.type ?? '') === 'fail_withdrawal_rollback',
    );
    expect(rollbackAck).toBeDefined();
    const rollback = asRecord(rollbackAck?.rollbackEvidence, 'rollbackEvidence');
    expect(rollback.failureObserved).toBe(true);
    expect(rollback.ftsCommits).toEqual([]);
    expect(rollback.vectorCommits).toEqual([]);
    expect(rollback.recallInvalidations).toBe(0);
    expect(rollback.ftsCommitLeaks).toBe(0);
    expect(rollback.vectorCommitLeaks).toBe(0);
    expect(rollback.auditEntriesBefore).toBe(rollback.auditEntriesAfter);
    expect(rollback.fingerprintBefore).toBe(rollback.fingerprintAfter);
    expect(typeof rollback.fingerprintBefore).toBe('string');
    expect(String(rollback.fingerprintBefore).length).toBeGreaterThan(0);
    expect(rollback.stateEqual).toBe(true);
    expect(Number.isInteger(rollback.ftsBegins)).toBe(true);
    expect(Number.isInteger(rollback.ftsRollbacks)).toBe(true);
    expect(Number.isInteger(rollback.vectorBegins)).toBe(true);
    expect(Number.isInteger(rollback.vectorRollbacks)).toBe(true);

    const scheduleArg =
      schedule as unknown as Parameters<typeof verifyRecoveryScheduleReceipt>[0];
    const receiptArg =
      receipt as unknown as Parameters<typeof verifyRecoveryScheduleReceipt>[1];
    const pureVerdict = asRecord(
      verifyRecoveryScheduleReceipt(scheduleArg, receiptArg),
      'pure verdict',
    );
    expect(pureVerdict.schema).toBe(P110_RECOVERY_SCHEMA);
    expect(pureVerdict.ok).toBe(true);
    expect(pureVerdict.decision).toBe('pass');
    expect(pureVerdict.survivingSetEqual).toBe(true);
    expect(pureVerdict.staleHits).toBe(0);
    expect(pureVerdict.rollbackZeroEscaped).toBe(true);
    expect(pureVerdict.missingAcks).toEqual([]);
    for (const gate of Object.keys(gates)) {
      expect(asRecord(pureVerdict.gates, 'pure gates')[gate], `pure gate ${gate}`).toBe(
        'pass',
      );
    }

    const convergenceInput = {
      schedule: scheduleArg,
      receipt: receiptArg,
      replay: report,
    } as unknown as Parameters<typeof verifyRecoveryConvergence>[0];
    const convergenceVerdict = asRecord(
      verifyRecoveryConvergence(convergenceInput),
      'convergence verdict',
    );
    expect(convergenceVerdict.schema).toBe(P110_RECOVERY_SCHEMA);
    expect(convergenceVerdict.ok).toBe(true);
    expect(convergenceVerdict.decision).toBe('pass');
    expect(convergenceVerdict.survivingSetEqual).toBe(true);
    expect(convergenceVerdict.staleHits).toBe(0);
    expect(convergenceVerdict.rollbackZeroEscaped).toBe(true);
    expect(convergenceVerdict.missingAcks).toEqual([]);
  });
});
