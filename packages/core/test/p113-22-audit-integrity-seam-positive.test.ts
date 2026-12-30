/**
 * Wave 113 p113-22 positive control - internal audit integrity seam.
 *
 * Directly exercises packages/core/src/internal/audit-integrity-seam.ts
 * (computeAuditEntryHash, verifyAuditChainEntry,
 * evaluateEqualOrDownIntegrity) and proves CortexEngine.verifyAuditChain()
 * accepts valid chains, propagates equal-or-down belief integrity, and
 * detects tampered integrity, payload hashes and audit chain links.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  computeAuditEntryHash,
  evaluateEqualOrDownIntegrity,
  verifyAuditChainEntry,
} from '../src/internal/audit-integrity-seam.ts';
import {
  CortexEngine,
  canonicalize,
  generateKeypair,
  integrityRank,
  sha256Hex,
  signPayload,
  type EvidenceRecord,
  type IntegrityLevel,
  type PrincipalKeypair,
} from '../src/index.ts';
import * as publicSurface from '../src/index.ts';

const NOW = 1_700_000_000_000;
const ZERO_HASH = '0'.repeat(64);
const SCOPE_ID = 'scope:p113-22-audit-seam';
const HUMAN = generateKeypair('human:p113-22', 'human');

interface AuditEntryLike {
  seq: number;
  scopeId: string;
  entryType: string;
  targetId?: string;
  payloadHash: string;
  prevHash: string;
  entryHash: string;
  signature: string;
  signedBy: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

interface SignedEntryInput {
  seq: number;
  scopeId?: string;
  entryType?: string;
  targetId?: string;
  payloadHash?: string;
  prevHash?: string;
  signedBy?: string;
  createdAt?: number;
  metadata?: Record<string, unknown>;
}

function makeSignedEntry(signer: PrincipalKeypair, input: SignedEntryInput): AuditEntryLike {
  const draft: AuditEntryLike = {
    seq: input.seq,
    scopeId: input.scopeId ?? SCOPE_ID,
    entryType: input.entryType ?? 'evidence.record',
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
    payloadHash: input.payloadHash ?? sha256Hex(`payload:${input.seq}`),
    prevHash: input.prevHash ?? ZERO_HASH,
    entryHash: ZERO_HASH,
    signature: '',
    signedBy: input.signedBy ?? signer.principalId,
    createdAt: input.createdAt ?? NOW + input.seq,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
  const entryHash = computeAuditEntryHash(draft);
  return {
    ...draft,
    entryHash,
    signature: signPayload(entryHash, signer.privateKeyPem),
  };
}

interface VerifyEntryOptions {
  previousHashByScope?: ReadonlyMap<string, string>;
  principal?: { publicKeyPem: string } | null;
  resolveBeliefPayloadHash?: (targetId: string) => string | undefined;
}

function verifyEntry(entry: AuditEntryLike, options: VerifyEntryOptions = {}) {
  const principal =
    options.principal === undefined
      ? { publicKeyPem: HUMAN.publicKeyPem }
      : options.principal === null
        ? undefined
        : options.principal;
  return verifyAuditChainEntry({
    entry,
    previousHashByScope: options.previousHashByScope ?? new Map<string, string>(),
    principal,
    resolveBeliefPayloadHash: options.resolveBeliefPayloadHash ?? (() => undefined),
  });
}

interface DirectEvidenceParent {
  status: string;
  integrity: IntegrityLevel;
}

interface DirectBeliefParent {
  standing: string;
  expired_at: number | null;
  integrity: IntegrityLevel;
}

interface DirectEvaluateOptions {
  belief: { standing: string; expired_at: number | null; integrity: IntegrityLevel };
  edges: readonly { parent_type: string; parent_id: string }[];
  evidence?: Record<string, DirectEvidenceParent>;
  beliefs?: Record<string, DirectBeliefParent>;
}

function evaluateDirect(options: DirectEvaluateOptions) {
  const calls: string[] = [];
  const decision = evaluateEqualOrDownIntegrity({
    beliefId: 'bl_child',
    belief: options.belief,
    edges: options.edges,
    resolveEvidence: (id) => {
      calls.push(`evidence:${id}`);
      return options.evidence?.[id];
    },
    resolveBelief: (id) => {
      calls.push(`belief:${id}`);
      return options.beliefs?.[id];
    },
  });
  return { decision, calls };
}

describe('audit integrity seam direct contract', () => {
  test('computeAuditEntryHash hashes the exact eight-field signing body', () => {
    const entry = makeSignedEntry(HUMAN, {
      seq: 1,
      targetId: 'ev_p113_22',
      payloadHash: 'a'.repeat(64),
    });
    const expected = sha256Hex(
      canonicalize({
        seq: 1,
        scopeId: SCOPE_ID,
        entryType: 'evidence.record',
        targetId: 'ev_p113_22',
        payloadHash: 'a'.repeat(64),
        prevHash: ZERO_HASH,
        signedBy: HUMAN.principalId,
        createdAt: NOW + 1,
      }),
    );
    expect(computeAuditEntryHash(entry)).toBe(expected);
    expect(entry.entryHash).toBe(expected);

    const withoutTarget = makeSignedEntry(HUMAN, { seq: 2, payloadHash: 'b'.repeat(64) });
    const expectedNullTarget = sha256Hex(
      canonicalize({
        seq: 2,
        scopeId: SCOPE_ID,
        entryType: 'evidence.record',
        targetId: null,
        payloadHash: 'b'.repeat(64),
        prevHash: ZERO_HASH,
        signedBy: HUMAN.principalId,
        createdAt: NOW + 2,
      }),
    );
    expect(computeAuditEntryHash(withoutTarget)).toBe(expectedNullTarget);

    const metadataOnlyChange = { ...entry, metadata: { note: 'not signed' } };
    expect(computeAuditEntryHash(metadataOnlyChange)).toBe(expected);
    const signatureOnlyChange = { ...entry, signature: 'f'.repeat(128) };
    expect(computeAuditEntryHash(signatureOnlyChange)).toBe(expected);
    const entryHashOnlyChange = { ...entry, entryHash: 'c'.repeat(64) };
    expect(computeAuditEntryHash(entryHashOnlyChange)).toBe(expected);
    const payloadChange = { ...entry, payloadHash: 'd'.repeat(64) };
    expect(computeAuditEntryHash(payloadChange)).not.toBe(expected);
  });

  test('verifyAuditChainEntry accepts valid per-scope chains without mutating the cursor', () => {
    const first = makeSignedEntry(HUMAN, { seq: 1, payloadHash: sha256Hex('first payload') });
    const cursor = new Map<string, string>();
    const firstResult = verifyEntry(first, { previousHashByScope: cursor });
    expect(firstResult.failures).toEqual([]);
    expect(firstResult.expectedPrevHash).toBe(ZERO_HASH);
    expect(firstResult.expectedEntryHash).toBe(first.entryHash);
    expect(firstResult.nextScopeHash).toBe(first.entryHash);
    expect(cursor.size).toBe(0);

    const second = makeSignedEntry(HUMAN, {
      seq: 2,
      payloadHash: sha256Hex('second payload'),
      prevHash: first.entryHash,
    });
    const chain = new Map<string, string>([[SCOPE_ID, first.entryHash]]);
    const secondResult = verifyEntry(second, { previousHashByScope: chain });
    expect(secondResult.failures).toEqual([]);
    expect(secondResult.expectedPrevHash).toBe(first.entryHash);
    expect(secondResult.expectedEntryHash).toBe(second.entryHash);
    expect(secondResult.nextScopeHash).toBe(second.entryHash);
    expect(chain.size).toBe(1);
    expect(chain.get(SCOPE_ID)).toBe(first.entryHash);

    const otherScope = makeSignedEntry(HUMAN, {
      seq: 1,
      scopeId: 'scope:p113-22-other',
      payloadHash: sha256Hex('other scope payload'),
      prevHash: ZERO_HASH,
    });
    expect(verifyEntry(otherScope, { previousHashByScope: chain }).failures).toEqual([]);
  });

  test('verifyAuditChainEntry reports prev_hash, entry_hash, signature and missing signer in order', () => {
    const valid = makeSignedEntry(HUMAN, { seq: 3, payloadHash: sha256Hex('valid payload') });

    const prevMismatch = verifyEntry(valid, {
      previousHashByScope: new Map([[SCOPE_ID, '1'.repeat(64)]]),
    });
    expect(prevMismatch.failures).toEqual([
      'audit 3: prev_hash mismatch (audit_prev_hash_mismatch)',
    ]);
    expect(prevMismatch.expectedPrevHash).toBe('1'.repeat(64));

    const tamperedEntryHash = { ...valid, entryHash: 'f'.repeat(64) };
    expect(verifyEntry(tamperedEntryHash).failures).toEqual([
      'audit 3: entry_hash mismatch (audit_entry_hash_mismatch)',
      'audit 3: signature invalid (audit_signature_invalid)',
    ]);

    const tamperedSignature = { ...valid, signature: '00'.repeat(64) };
    expect(verifyEntry(tamperedSignature).failures).toEqual([
      'audit 3: signature invalid (audit_signature_invalid)',
    ]);

    const missingSigner = verifyEntry(valid, { principal: null });
    expect(missingSigner.failures).toEqual([
      `audit 3: signer ${HUMAN.principalId} missing`,
    ]);

    const multiBreak = verifyEntry(
      { ...valid, entryHash: 'f'.repeat(64) },
      { previousHashByScope: new Map([[SCOPE_ID, '2'.repeat(64)]]), principal: null },
    );
    expect(multiBreak.failures).toEqual([
      'audit 3: prev_hash mismatch (audit_prev_hash_mismatch)',
      'audit 3: entry_hash mismatch (audit_entry_hash_mismatch)',
      `audit 3: signer ${HUMAN.principalId} missing`,
    ]);
  });

  test('verifyAuditChainEntry enforces sync.import and idempotent replay payload bindings', () => {
    const metadata = {
      evidence: ['ev-bound'],
      beliefs: ['bl-bound'],
      tombstones: [],
      skipped: 2,
      importedBeliefIds: ['bl-bound'],
      attachedDerivations: [{ childId: 'bl-bound', parentId: 'ev-bound' }],
    };
    const expectedPayload = sha256Hex(
      canonicalize({
        evidence: metadata.evidence ?? null,
        beliefs: metadata.beliefs ?? null,
        tombstones: metadata.tombstones ?? null,
        skipped: metadata.skipped ?? null,
        importedBeliefIds: metadata.importedBeliefIds ?? [],
        attachedDerivations: metadata.attachedDerivations ?? [],
      }),
    );
    const syncEntry = makeSignedEntry(HUMAN, {
      seq: 5,
      entryType: 'sync.import',
      payloadHash: expectedPayload,
      metadata,
    });
    expect(verifyEntry(syncEntry).failures).toEqual([]);

    const tamperedSync = makeSignedEntry(HUMAN, {
      seq: 5,
      entryType: 'sync.import',
      payloadHash: expectedPayload,
      metadata: { ...metadata, importedBeliefIds: ['bl-bound', 'bl-injected'] },
    });
    expect(verifyEntry(tamperedSync).failures).toEqual(['audit 5: payload_hash mismatch']);

    const unboundSync = makeSignedEntry(HUMAN, {
      seq: 6,
      entryType: 'sync.import',
      payloadHash: sha256Hex('unbound sync payload'),
      prevHash: syncEntry.entryHash,
      metadata: { note: 'no binding arrays' },
    });
    expect(
      verifyEntry(unboundSync, {
        previousHashByScope: new Map([[SCOPE_ID, syncEntry.entryHash]]),
      }).failures,
    ).toEqual([]);

    const beliefPayloadHash = 'd'.repeat(64);
    const expectedReplayPayload = sha256Hex(
      canonicalize({
        idempotent: true,
        beliefPayloadHash,
        attachedParentIds: ['ev-a', 'ev-b'],
      }),
    );
    const replayCalls: string[] = [];
    const replayEntry = makeSignedEntry(HUMAN, {
      seq: 9,
      entryType: 'belief.assert',
      targetId: 'bl-replay',
      payloadHash: expectedReplayPayload,
      metadata: { idempotent: true, attachedParentIds: ['ev-b', 42, 'ev-a', 'ev-b'] },
    });
    const replayResult = verifyEntry(replayEntry, {
      resolveBeliefPayloadHash: (targetId) => {
        replayCalls.push(targetId);
        return beliefPayloadHash;
      },
    });
    expect(replayResult.failures).toEqual([]);
    expect(replayCalls).toEqual(['bl-replay']);

    const missingRow = verifyEntry(replayEntry, {
      resolveBeliefPayloadHash: () => undefined,
    });
    expect(missingRow.failures).toEqual([]);

    const plainCalls: string[] = [];
    const plainBelief = makeSignedEntry(HUMAN, {
      seq: 10,
      entryType: 'belief.assert',
      targetId: 'bl-plain',
      payloadHash: sha256Hex('plain belief payload'),
      prevHash: replayEntry.entryHash,
      metadata: { idempotent: false },
    });
    const plainResult = verifyEntry(plainBelief, {
      previousHashByScope: new Map([[SCOPE_ID, replayEntry.entryHash]]),
      resolveBeliefPayloadHash: (targetId) => {
        plainCalls.push(targetId);
        return beliefPayloadHash;
      },
    });
    expect(plainResult.failures).toEqual([]);
    expect(plainCalls).toEqual([]);
  });

  test('evaluateEqualOrDownIntegrity accepts equal and weaker children, rejects stronger children', () => {
    const equal = evaluateDirect({
      belief: { standing: 'proposed', expired_at: null, integrity: 'untrusted_external' },
      edges: [
        { parent_type: 'evidence', parent_id: 'ev-verified' },
        { parent_type: 'evidence', parent_id: 'ev-archived' },
        { parent_type: 'belief', parent_id: 'bl-live' },
      ],
      evidence: {
        'ev-verified': { status: 'active', integrity: 'verified_internal' },
        'ev-archived': { status: 'archived', integrity: 'agent_derived' },
      },
      beliefs: {
        'bl-live': { standing: 'corroborated', expired_at: null, integrity: 'untrusted_external' },
      },
    });
    expect(equal.decision.childLive).toBe(true);
    expect(equal.decision.parentRanks).toEqual([1, 2, 3]);
    expect(equal.decision.weakestParentRank).toBe(3);
    expect(equal.decision.childRank).toBe(3);
    expect(equal.decision.exceedsParents).toBe(false);
    expect(equal.decision.failure).toBeNull();
    expect(equal.calls).toEqual([
      'evidence:ev-verified',
      'evidence:ev-archived',
      'belief:bl-live',
    ]);

    const down = evaluateDirect({
      belief: { standing: 'accepted', expired_at: null, integrity: 'untrusted_external' },
      edges: [
        { parent_type: 'evidence', parent_id: 'ev-verified' },
        { parent_type: 'belief', parent_id: 'bl-agent' },
      ],
      evidence: { 'ev-verified': { status: 'active', integrity: 'verified_internal' } },
      beliefs: { 'bl-agent': { standing: 'proposed', expired_at: null, integrity: 'agent_derived' } },
    });
    expect(down.decision.parentRanks).toEqual([1, 2]);
    expect(down.decision.weakestParentRank).toBe(2);
    expect(down.decision.childRank).toBe(3);
    expect(down.decision.exceedsParents).toBe(false);
    expect(down.decision.failure).toBeNull();

    const exceeds = evaluateDirect({
      belief: { standing: 'proposed', expired_at: null, integrity: 'verified_internal' },
      edges: [
        { parent_type: 'evidence', parent_id: 'ev-agent' },
        { parent_type: 'belief', parent_id: 'bl-untrusted' },
      ],
      evidence: { 'ev-agent': { status: 'archived', integrity: 'agent_derived' } },
      beliefs: {
        'bl-untrusted': { standing: 'contested', expired_at: null, integrity: 'untrusted_external' },
      },
    });
    expect(exceeds.decision.parentRanks).toEqual([2, 3]);
    expect(exceeds.decision.weakestParentRank).toBe(3);
    expect(exceeds.decision.childRank).toBe(1);
    expect(exceeds.decision.exceedsParents).toBe(true);
    expect(exceeds.decision.failure).toBe(
      'belief bl_child: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)',
    );
  });

  test('evaluateEqualOrDownIntegrity filters non-live parents, non-live children and unknown integrity levels', () => {
    const gating = evaluateDirect({
      belief: { standing: 'accepted', expired_at: null, integrity: 'trusted_human' },
      edges: [
        { parent_type: 'evidence', parent_id: 'ev-active' },
        { parent_type: 'evidence', parent_id: 'ev-archived' },
        { parent_type: 'evidence', parent_id: 'ev-retracted' },
        { parent_type: 'evidence', parent_id: 'ev-missing' },
        { parent_type: 'belief', parent_id: 'bl-live' },
        { parent_type: 'belief', parent_id: 'bl-retracted' },
        { parent_type: 'belief', parent_id: 'bl-superseded' },
        { parent_type: 'belief', parent_id: 'bl-expired' },
        { parent_type: 'other', parent_id: 'bl-fallback' },
        { parent_type: 'belief', parent_id: 'bl-missing' },
        { parent_type: 'evidence', parent_id: 'ev-active' },
      ],
      evidence: {
        'ev-active': { status: 'active', integrity: 'verified_internal' },
        'ev-archived': { status: 'archived', integrity: 'agent_derived' },
        'ev-retracted': { status: 'retracted', integrity: 'trusted_human' },
      },
      beliefs: {
        'bl-live': { standing: 'contested', expired_at: null, integrity: 'agent_derived' },
        'bl-retracted': { standing: 'retracted', expired_at: null, integrity: 'trusted_human' },
        'bl-superseded': { standing: 'superseded', expired_at: null, integrity: 'trusted_human' },
        'bl-expired': { standing: 'proposed', expired_at: NOW + 1, integrity: 'trusted_human' },
        'bl-fallback': { standing: 'proposed', expired_at: null, integrity: 'verified_internal' },
      },
    });
    expect(gating.decision.childLive).toBe(true);
    expect(gating.decision.parentRanks).toEqual([1, 2, 2, 1, 1]);
    expect(gating.decision.weakestParentRank).toBe(2);
    expect(gating.decision.childRank).toBe(0);
    expect(gating.decision.exceedsParents).toBe(true);
    expect(gating.decision.failure).toBe(
      'belief bl_child: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)',
    );
    expect(gating.calls).toEqual([
      'evidence:ev-active',
      'evidence:ev-archived',
      'evidence:ev-retracted',
      'evidence:ev-missing',
      'belief:bl-live',
      'belief:bl-retracted',
      'belief:bl-superseded',
      'belief:bl-expired',
      'belief:bl-fallback',
      'belief:bl-missing',
      'evidence:ev-active',
    ]);

    const nonLiveChild = evaluateDirect({
      belief: { standing: 'retracted', expired_at: null, integrity: 'trusted_human' },
      edges: [{ parent_type: 'evidence', parent_id: 'ev-active' }],
      evidence: { 'ev-active': { status: 'active', integrity: 'untrusted_external' } },
    });
    expect(nonLiveChild.decision.childLive).toBe(false);
    expect(nonLiveChild.decision.parentRanks).toEqual([]);
    expect(nonLiveChild.decision.weakestParentRank).toBeNull();
    expect(nonLiveChild.decision.childRank).toBeNull();
    expect(nonLiveChild.decision.exceedsParents).toBe(false);
    expect(nonLiveChild.decision.failure).toBeNull();
    expect(nonLiveChild.calls).toEqual([]);

    const expiredChild = evaluateDirect({
      belief: { standing: 'proposed', expired_at: NOW + 5, integrity: 'trusted_human' },
      edges: [{ parent_type: 'evidence', parent_id: 'ev-active' }],
      evidence: { 'ev-active': { status: 'active', integrity: 'untrusted_external' } },
    });
    expect(expiredChild.decision.childLive).toBe(false);
    expect(expiredChild.decision.failure).toBeNull();
    expect(expiredChild.calls).toEqual([]);

    const noLiveParents = evaluateDirect({
      belief: { standing: 'proposed', expired_at: null, integrity: 'trusted_human' },
      edges: [{ parent_type: 'evidence', parent_id: 'ev-retracted' }],
      evidence: { 'ev-retracted': { status: 'retracted', integrity: 'untrusted_external' } },
    });
    expect(noLiveParents.decision.childLive).toBe(true);
    expect(noLiveParents.decision.parentRanks).toEqual([]);
    expect(noLiveParents.decision.weakestParentRank).toBeNull();
    expect(noLiveParents.decision.childRank).toBe(0);
    expect(noLiveParents.decision.exceedsParents).toBe(false);
    expect(noLiveParents.decision.failure).toBeNull();

    const unknownIntegrity = evaluateDirect({
      belief: { standing: 'proposed', expired_at: null, integrity: 'trusted_human' },
      edges: [{ parent_type: 'evidence', parent_id: 'ev-unknown' }],
      evidence: {
        'ev-unknown': {
          status: 'active',
          integrity: 'mystery_level' as IntegrityLevel,
        },
      },
    });
    expect(unknownIntegrity.decision.parentRanks).toEqual([
      integrityRank('mystery_level' as IntegrityLevel),
    ]);
    expect(unknownIntegrity.decision.parentRanks).toEqual([4]);
    expect(unknownIntegrity.decision.exceedsParents).toBe(true);
    expect(unknownIntegrity.decision.failure).toBe(
      'belief bl_child: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)',
    );
  });
});

interface EngineFixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  setClock: (value: number) => void;
}

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed
    }
  }
});

function setup(scopeId: string): EngineFixture {
  let clock = NOW;
  const engine = new CortexEngine({ now: () => clock });
  engines.push(engine);
  const human = generateKeypair(`human:${scopeId}`, 'human');
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: 'p113-22 audit integrity', kind: 'team' }, human);
  return { engine, human, scopeId: scope.id, setClock: (value: number) => (clock = value) };
}

async function recordEvidence(
  fixture: EngineFixture,
  content: string,
  options: Partial<Parameters<CortexEngine['recordEvidence']>[0]> = {},
): Promise<EvidenceRecord> {
  return fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      content,
      cryptoShred: false,
      ...options,
    },
    fixture.human,
  );
}

async function assertBelief(
  fixture: EngineFixture,
  evidenceId: string,
  claimKey = 'p113.claim',
  content = 'p113 belief content',
) {
  return fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      kind: 'fact',
      claimKey,
      content,
      derivedFrom: [evidenceId],
    },
    fixture.human,
  );
}

function rawRow<T>(engine: CortexEngine, sql: string, params: unknown[] = []): T {
  const row = engine.db.prepare(sql).get<T>(...(params as never[]));
  if (!row) throw new Error(`expected row from ${sql}`);
  return row;
}

describe('audit integrity seam through CortexEngine.verifyAuditChain', () => {
  test('valid chain verifies and beliefs propagate equal-or-down weakest parent integrity', async () => {
    const f = setup('scope:p113-22-valid-propagation');
    const trusted = await recordEvidence(f, 'trusted human source', { integrity: 'trusted_human' });
    const verified = await recordEvidence(f, 'verified internal source', {
      integrity: 'verified_internal',
    });
    const weak = await recordEvidence(f, 'untrusted external source', {
      integrity: 'untrusted_external',
    });

    const equalTrusted = await assertBelief(
      f,
      trusted.id,
      'p113.equal.trusted',
      'derived from trusted human source',
    );
    expect(equalTrusted.integrity).toBe('trusted_human');
    const equalVerified = await assertBelief(
      f,
      verified.id,
      'p113.equal.verified',
      'derived from verified internal source',
    );
    expect(equalVerified.integrity).toBe('verified_internal');
    const equalWeak = await assertBelief(
      f,
      weak.id,
      'p113.equal.weak',
      'derived from untrusted external source',
    );
    expect(equalWeak.integrity).toBe('untrusted_external');

    const weakest = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: 'fact',
        claimKey: 'p113.down.weakest',
        content: 'derived from mixed parent integrity',
        derivedFrom: [trusted.id, weak.id],
      },
      f.human,
    );
    expect(weakest.integrity).toBe('untrusted_external');
    expect(integrityRank(weakest.integrity)).toBeGreaterThanOrEqual(
      Math.max(integrityRank(trusted.integrity), integrityRank(weak.integrity)),
    );

    const fromBelief = await f.engine.assertBelief(
      {
        scopeId: f.scopeId,
        kind: 'fact',
        claimKey: 'p113.down.from.belief',
        content: 'derived from weakest parent belief and verified evidence',
        derivedFrom: [weakest.id, verified.id],
      },
      f.human,
    );
    expect(fromBelief.integrity).toBe('untrusted_external');
    expect(integrityRank(fromBelief.integrity)).toBeGreaterThanOrEqual(
      Math.max(integrityRank(weakest.integrity), integrityRank(verified.integrity)),
    );

    const full = f.engine.verifyAuditChain();
    expect(full.ok).toBe(true);
    expect(full.failures).toEqual([]);
    expect(full.mode).toBe('full');
    expect(full.auditEntries).toBeGreaterThan(0);
    expect(full.coverage.auditRowsChecked).toBe(full.auditEntries);
    expect(full.coverage.evidenceChecked).toBe(full.evidenceChecked);
    expect(full.coverage.beliefsChecked).toBe(full.beliefChecked);
    expect(full.beliefChecked).toBeGreaterThanOrEqual(5);

    const incremental = f.engine.verifyAuditChain({ mode: 'incremental' });
    expect(incremental.ok).toBe(true);
    expect(incremental.failures).toEqual([]);
    expect(incremental.mode).toBe('incremental');
    expect(incremental.coverage.fullVerificationRequiredForHistoricalTamper).toBe(true);
  });

  test('detects signed belief integrity tamper, signed_integrity rewrite and payload_hash tamper', async () => {
    const f = setup('scope:p113-22-signed-integrity');
    const evidence = await recordEvidence(f, 'untrusted parent for signed integrity', {
      integrity: 'untrusted_external',
    });
    const belief = await assertBelief(
      f,
      evidence.id,
      'p113.signed.integrity',
      'signed belief with inherited integrity',
    );
    expect(belief.integrity).toBe('untrusted_external');
    expect(f.engine.verifyAuditChain().ok).toBe(true);

    f.engine.db
      .prepare('UPDATE beliefs SET integrity = ? WHERE id = ?')
      .run('trusted_human', belief.id);
    const promoted = f.engine.verifyAuditChain();
    expect(promoted.ok).toBe(false);
    expect(promoted.failures).toContain(
      `belief ${belief.id}: integrity tampered (belief_integrity_tampered): signed untrusted_external, found trusted_human`,
    );
    expect(promoted.failures).toContain(
      `belief ${belief.id}: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)`,
    );

    f.engine.db
      .prepare('UPDATE beliefs SET signed_integrity = ? WHERE id = ?')
      .run('trusted_human', belief.id);
    const rewritten = f.engine.verifyAuditChain();
    expect(rewritten.ok).toBe(false);
    expect(rewritten.failures).toContain(
      `belief ${belief.id}: payload_hash mismatch (belief_payload_hash_mismatch)`,
    );
    expect(rewritten.failures.some((failure) => failure.includes('belief_integrity_tampered'))).toBe(
      false,
    );

    f.engine.db
      .prepare('UPDATE beliefs SET payload_hash = ? WHERE id = ?')
      .run('f'.repeat(64), belief.id);
    const hashTamper = f.engine.verifyAuditChain();
    expect(hashTamper.ok).toBe(false);
    expect(hashTamper.failures).toContain(
      `belief ${belief.id}: payload_hash mismatch (belief_payload_hash_mismatch)`,
    );
    expect(hashTamper.failures).toContain(
      `belief ${belief.id}: signature invalid (belief_signature_invalid)`,
    );
  });

  test('detects legacy integrity promotion through equal-or-down parent evidence', async () => {
    const f = setup('scope:p113-22-legacy-integrity');
    const evidence = await recordEvidence(f, 'legacy untrusted parent', {
      integrity: 'untrusted_external',
    });
    const belief = await assertBelief(
      f,
      evidence.id,
      'p113.legacy.integrity',
      'legacy belief with inherited integrity',
    );
    const row = rawRow<{
      scope_id: string;
      kind: 'fact';
      claim_key: string;
      content: string;
      valid_at: number | null;
      invalid_at: number | null;
      builder_model: string | null;
      builder_endpoint: string | null;
    }>(f.engine, 'SELECT * FROM beliefs WHERE id = ?', [belief.id]);
    const legacyPayloadHash = sha256Hex(
      canonicalize({
        scopeId: row.scope_id,
        kind: row.kind,
        claimKey: row.claim_key,
        content: row.content,
        derivedFrom: [evidence.id],
        validAt: row.valid_at ?? null,
        invalidAt: row.invalid_at ?? null,
        builderModel: row.builder_model ?? null,
        builderEndpoint: row.builder_endpoint ?? null,
      }),
    );
    const legacySignature = signPayload(legacyPayloadHash, f.human.privateKeyPem);
    f.engine.db
      .prepare(
        'UPDATE beliefs SET payload_hash = ?, signature = ?, signed_integrity = NULL WHERE id = ?',
      )
      .run(legacyPayloadHash, legacySignature, belief.id);
    const cleanLegacy = f.engine.verifyAuditChain();
    expect(cleanLegacy.ok).toBe(true);
    expect(cleanLegacy.failures).toEqual([]);

    f.engine.db
      .prepare('UPDATE beliefs SET integrity = ? WHERE id = ?')
      .run('trusted_human', belief.id);
    const tampered = f.engine.verifyAuditChain();
    expect(tampered.ok).toBe(false);
    expect(tampered.failures).toContain(
      `belief ${belief.id}: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)`,
    );
    expect(tampered.failures.some((failure) => failure.includes('belief_integrity_tampered'))).toBe(
      false,
    );
  });

  test('detects audit_log prev_hash and entry_hash chain breaks', async () => {
    const f = setup('scope:p113-22-audit-chain-prev');
    await recordEvidence(f, 'audit chain first evidence');
    await recordEvidence(f, 'audit chain second evidence');
    expect(f.engine.verifyAuditChain().ok).toBe(true);
    const rows = f.engine.db
      .prepare('SELECT seq FROM audit_log ORDER BY seq ASC')
      .all() as Array<{ seq: number }>;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const secondSeq = rows[1]!.seq;

    f.engine.db
      .prepare('UPDATE audit_log SET prev_hash = ? WHERE seq = ?')
      .run('a'.repeat(64), secondSeq);
    const prevBreak = f.engine.verifyAuditChain();
    expect(prevBreak.ok).toBe(false);
    expect(prevBreak.failures).toContain(
      `audit ${secondSeq}: prev_hash mismatch (audit_prev_hash_mismatch)`,
    );

    const f2 = setup('scope:p113-22-audit-chain-entry');
    await recordEvidence(f2, 'audit entry hash evidence');
    const f2Rows = f2.engine.db
      .prepare('SELECT seq FROM audit_log ORDER BY seq ASC')
      .all() as Array<{ seq: number }>;
    expect(f2Rows.length).toBeGreaterThanOrEqual(1);
    const firstSeq = f2Rows[0]!.seq;
    f2.engine.db
      .prepare('UPDATE audit_log SET entry_hash = ? WHERE seq = ?')
      .run('b'.repeat(64), firstSeq);
    const entryBreak = f2.engine.verifyAuditChain();
    expect(entryBreak.ok).toBe(false);
    expect(entryBreak.failures).toContain(
      `audit ${firstSeq}: entry_hash mismatch (audit_entry_hash_mismatch)`,
    );
    expect(entryBreak.failures).toContain(
      `audit ${firstSeq}: signature invalid (audit_signature_invalid)`,
    );
  });
});

describe('audit integrity seam visibility', () => {
  test('seam has zero public re-export from packages/core/src/index.ts', () => {
    const seamRuntimeExports = [
      'computeAuditEntryHash',
      'evaluateEqualOrDownIntegrity',
      'verifyAuditChainEntry',
    ];
    const publicKeys = new Set(Object.keys(publicSurface));
    for (const name of seamRuntimeExports) {
      expect(publicKeys.has(name)).toBe(false);
    }
    const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(indexSource.includes('audit-integrity-seam')).toBe(false);
    expect(indexSource.includes('./internal/')).toBe(false);
  });
});
