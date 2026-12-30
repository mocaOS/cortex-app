/**
 * Wave 110 p110-24 lane 8 independent positive control.
 *
 * Compiles a complete release-free local handoff ledger for a frozen 64-hex
 * tree digest where every required local track is backed by a passed
 * local_product_observation linked to an on-disk digest-bound evidence file.
 * The fixed unmeasured tracks (Rust native uncompiled, Docker unclaimed,
 * external dataset LongMemEval, pinned reader/human judge calibration,
 * third-party host utility and full 30-minute/60k/352k stress) stay explicit
 * and unmeasured, so localHandoffQualified is true while
 * generalPromotionQualified is false.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import * as handoffModule from '../src/p110-handoff.ts';

type AnyRecord = Record<string, any>;
const mod = handoffModule as AnyRecord;

const SCHEMA =
  typeof mod.P110_HANDOFF_SCHEMA === 'string'
    ? mod.P110_HANDOFF_SCHEMA
    : 'cortex/p110-handoff@1';
const FROZEN_TREE_DIGEST = createHash('sha256')
  .update('cortex-w110-p110-24-release-free-frozen-tree', 'utf8')
  .digest('hex');

const REQUIRED_TRACKS: string[] =
  Array.isArray(mod.P110_HANDOFF_TRACK_IDS) && mod.P110_HANDOFF_TRACK_IDS.length > 0
    ? mod.P110_HANDOFF_TRACK_IDS.map((value: unknown) => String(value))
    : [
        'p98_qualification',
        'custody',
        'recovery',
        'language',
        'decisions',
        'capacity',
        'public_claims',
        'distribution',
      ];

const FALLBACK_UNMEASURED = [
  {
    trackId: 'rust_native_uncompiled',
    reason: 'Native Rust binary is not compiled or exercised; source-only inspection is not a measured runtime.',
    affectsGeneralPromotion: true,
  },
  {
    trackId: 'docker_unclaimed',
    reason: 'No Docker runtime measurement is claimed; Docker remains explicitly unmeasured.',
    affectsGeneralPromotion: true,
  },
  {
    trackId: 'external_dataset_longmemeval',
    reason: 'External LongMemEval dataset and licensed inputs are not present locally.',
    affectsGeneralPromotion: true,
  },
  {
    trackId: 'pinned_reader_and_human_judge_calibration',
    reason: 'Pinned reader and independent human judge calibration are not measured locally.',
    affectsGeneralPromotion: true,
  },
  {
    trackId: 'third_party_host_utility',
    reason: 'Real installed third-party host subprocess utility is not measured; mocks and version-only probes do not count.',
    affectsGeneralPromotion: true,
  },
  {
    trackId: 'full_30min_60k_352k_stress',
    reason: 'Full 30-minute 1 event/s soak, 60k churn and 352,342 x 2,048 / 6 GiB dedicated stress hardware are not measured.',
    affectsGeneralPromotion: true,
  },
];

const FALLBACK_REJECTED = [
  { trackId: 'fixture_only_performance', reason: 'Fixture-only performance is rejected as general evidence.' },
  { trackId: 'mock_or_version_only_host', reason: 'Mock or version-only host probes are rejected as utility evidence.' },
  { trackId: 'source_only_native_parity', reason: 'Source-only Rust parity is rejected without a compiled native binary.' },
  { trackId: 'prior_seal_receipts', reason: 'Prior-seal receipts do not bind to the frozen tree digest.' },
  { trackId: 'docker_claim', reason: 'Docker runtime claim is rejected while Docker is unmeasured.' },
];

const tempRoot = mkdtempSync(join(tmpdir(), 'cortex-p110-24-handoff-'));
afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

type EvidenceFixture = {
  trackId: string;
  path: string;
  absPath: string;
  content: string;
  sha256: string;
  baseRef: AnyRecord;
};

const evidenceFixtures: EvidenceFixture[] = REQUIRED_TRACKS.map((trackId) => {
  const relPath = `evals/reproduce/evidence/w110/p110-24/${trackId}.json`;
  const absPath = join(tempRoot, relPath);
  mkdirSync(join(absPath, '..'), { recursive: true });
  const content =
    JSON.stringify(
      {
        schema: 'cortex/p110-local-observation-evidence@1',
        trackId,
        treeDigest: FROZEN_TREE_DIGEST,
        kind: 'local_product_observation',
        passed: true,
        statement: `Local product observation for ${trackId} on the frozen release-free tree`,
      },
      null,
      2,
    ) + '\n';
  writeFileSync(absPath, content, 'utf8');
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
  const baseRef = {
    path: relPath,
    sha256,
    treeDigest: FROZEN_TREE_DIGEST,
    kind: 'artifact',
  };
  return { trackId, path: relPath, absPath, content, sha256, baseRef };
});

const evidenceByTrack = new Map(evidenceFixtures.map((fixture) => [fixture.trackId, fixture]));
const evidenceByPath = new Map(evidenceFixtures.map((fixture) => [fixture.path, fixture]));

function readEvidence(ref: AnyRecord): Uint8Array | undefined {
  const path = ref && typeof ref.path === 'string' ? ref.path : undefined;
  if (path === undefined) return undefined;
  const absPath = join(tempRoot, path);
  if (!existsSync(absPath)) return undefined;
  return readFileSync(absPath);
}

function defaultUnmeasuredTracks(): AnyRecord[] {
  if (typeof mod.buildDefaultP110UnmeasuredTracks === 'function') {
    const built = mod.buildDefaultP110UnmeasuredTracks();
    if (Array.isArray(built) && built.length > 0) return built as AnyRecord[];
  }
  if (Array.isArray(mod.P110_UNMEASURED_TRACK_SPECS) && mod.P110_UNMEASURED_TRACK_SPECS.length > 0) {
    return mod.P110_UNMEASURED_TRACK_SPECS.map((entry: AnyRecord) => ({
      ...entry,
      trackId: entry.trackId ?? entry.track_id ?? entry.id,
      affectsGeneralPromotion:
        entry.affectsGeneralPromotion ?? entry.affects_general_promotion ?? true,
    }));
  }
  return FALLBACK_UNMEASURED.map((entry) => ({ ...entry }));
}

function defaultRejectedTracks(): AnyRecord[] {
  if (typeof mod.buildDefaultP110RejectedTracks === 'function') {
    const built = mod.buildDefaultP110RejectedTracks();
    if (Array.isArray(built) && built.length > 0) return built as AnyRecord[];
  }
  if (Array.isArray(mod.P110_REJECTED_TRACK_IDS) && mod.P110_REJECTED_TRACK_IDS.length > 0) {
    return mod.P110_REJECTED_TRACK_IDS.map((id: unknown) => ({
      trackId: String(id),
      reason: `Explicitly rejected non-evidence claim: ${String(id)}`,
    }));
  }
  return FALLBACK_REJECTED.map((entry) => ({ ...entry }));
}

function makeInput(options: {
  inlineBytes: boolean;
  evidenceMap: boolean;
  resolver: boolean;
  aliases: boolean;
}): AnyRecord {
  const unmeasuredTracks = defaultUnmeasuredTracks();
  const rejectedTracks = defaultRejectedTracks();

  const trackDeclarations: AnyRecord[] = REQUIRED_TRACKS.map((trackId) => ({
    trackId,
    requiredForLocalHandoff: true,
    requiredForGeneralPromotion: true,
  }));
  const seenTracks = new Set<string>(REQUIRED_TRACKS);
  for (const collection of [unmeasuredTracks, rejectedTracks]) {
    for (const entry of collection) {
      const id = entry.trackId ?? entry.track_id ?? entry.id;
      if (typeof id === 'string' && id.length > 0 && !seenTracks.has(id)) {
        seenTracks.add(id);
        trackDeclarations.push({
          trackId: id,
          requiredForLocalHandoff: false,
          requiredForGeneralPromotion: true,
        });
      }
    }
  }

  const observations = REQUIRED_TRACKS.map((trackId) => {
    const fixture = evidenceByTrack.get(trackId);
    if (!fixture) throw new Error(`missing fixture for ${trackId}`);
    const ref: AnyRecord = { ...fixture.baseRef };
    if (options.inlineBytes) ref.bytes = fixture.content;
    return {
      observationId: `obs-w110-p110-24-${trackId}`,
      trackId,
      kind: 'local_product_observation',
      statement: `Independent local product observation for ${trackId} on the frozen tree`,
      treeDigest: FROZEN_TREE_DIGEST,
      passed: true,
      scope: 'local_handoff',
      claimsGeneralPromotion: false,
      evidence: [ref],
    };
  });

  const input: AnyRecord = {
    schema: SCHEMA,
    frozenTreeDigest: FROZEN_TREE_DIGEST,
    observations,
    tracks: trackDeclarations,
    unmeasuredTracks,
    rejectedTracks,
    requiredGeneralInputs: {
      host: 'unmeasured',
      reader: 'unmeasured',
      stress: 'unmeasured',
    },
    promotionClaim: {
      claimedScope: 'local_handoff',
      statement: 'Release-free local engineering handoff only; no general promotion is claimed.',
    },
  };
  if (options.resolver) input.readEvidence = readEvidence;
  if (options.evidenceMap) {
    const evidenceBytes: Record<string, string> = {};
    for (const fixture of evidenceFixtures) evidenceBytes[fixture.path] = fixture.content;
    input.evidenceBytes = evidenceBytes;
  }
  if (options.aliases) {
    input.frozenDigest = FROZEN_TREE_DIGEST;
    input.treeDigest = FROZEN_TREE_DIGEST;
    input.requiredLocalTracks = REQUIRED_TRACKS;
    input.evidenceRoot = tempRoot;
  }
  return input;
}

const BUILDERS: Array<{ name: string; build: () => AnyRecord }> = [
  {
    name: 'proposal-readEvidence-files',
    build: () => makeInput({ inlineBytes: false, evidenceMap: false, resolver: true, aliases: false }),
  },
  {
    name: 'proposal-readEvidence-evidenceBytes-inlineBytes',
    build: () => makeInput({ inlineBytes: true, evidenceMap: true, resolver: true, aliases: false }),
  },
  {
    name: 'proposal-inlineBytes-only',
    build: () => makeInput({ inlineBytes: true, evidenceMap: false, resolver: false, aliases: false }),
  },
  {
    name: 'aliases-readEvidence-evidenceBytes',
    build: () => makeInput({ inlineBytes: true, evidenceMap: true, resolver: true, aliases: true }),
  },
  {
    name: 'proposal-required-tracks-only',
    build: () => {
      const input = makeInput({ inlineBytes: false, evidenceMap: false, resolver: true, aliases: false });
      input.tracks = (input.tracks as AnyRecord[]).filter((entry: AnyRecord) =>
        REQUIRED_TRACKS.includes(String(entry.trackId)),
      );
      return input;
    },
  },
  {
    name: 'proposal-no-tracks-field',
    build: () => {
      const input = makeInput({ inlineBytes: false, evidenceMap: false, resolver: true, aliases: false });
      delete input.tracks;
      return input;
    },
  },
];

const COMPILE_EXPORT_NAMES = [
  'compileHandoffLedger',
  'compileP110HandoffLedger',
  'compileP110Handoff',
  'buildHandoffLedger',
  'buildP110HandoffLedger',
  'evaluateHandoffLedger',
  'evaluateP110Handoff',
];

function tryCompile(input: AnyRecord): AnyRecord {
  const attempts: string[] = [];
  const candidates: Array<[string, (...args: any[]) => any]> = [];
  for (const name of COMPILE_EXPORT_NAMES) {
    const fn = mod[name];
    if (typeof fn === 'function') candidates.push([name, fn]);
  }
  for (const [name, value] of Object.entries(mod)) {
    if (typeof value !== 'function') continue;
    if (COMPILE_EXPORT_NAMES.includes(name)) continue;
    if (!/handoff|ledger/i.test(name)) continue;
    if (!/compile|build|evaluate/i.test(name)) continue;
    if (value.length > 1) continue;
    candidates.push([name, value]);
  }
  if (candidates.length === 0) {
    throw new Error(
      `p110-handoff.ts does not export a ledger compiler; exports: ${Object.keys(mod).join(', ')}`,
    );
  }
  for (const [name, fn] of candidates) {
    try {
      const result = fn(input);
      if (result !== null && typeof result === 'object') return result as AnyRecord;
      attempts.push(`${name}: returned ${typeof result}`);
    } catch (error) {
      attempts.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`no compiler export accepted input: ${attempts.join(' | ')}`);
}

function readLocalQualified(ledger: AnyRecord): boolean | undefined {
  const values = [
    ledger.localHandoffQualified,
    ledger.localHandoff && ledger.localHandoff.ready,
    ledger.localHandoff && ledger.localHandoff.qualified,
    ledger.local_handoff && ledger.local_handoff.ready,
    ledger.local_handoff_qualified,
    ledger.releaseFreeLocalHandoff,
    ledger.release_free_local_handoff,
  ];
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function readGeneralQualified(ledger: AnyRecord): boolean | undefined {
  const values = [
    ledger.generalPromotionQualified,
    ledger.generalPromotion && ledger.generalPromotion.eligible,
    ledger.generalPromotion && ledger.generalPromotion.qualified,
    ledger.general_promotion && ledger.general_promotion.eligible,
    ledger.general_promotion_qualified,
    ledger.generalPromotionEligible,
    ledger.canonicalPromotionEligible,
  ];
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

let selectedBuilder: { name: string; build: () => AnyRecord } | undefined;

function compileCleanLedger(): AnyRecord {
  const failures: string[] = [];
  if (selectedBuilder === undefined) {
    for (const builder of BUILDERS) {
      try {
        const ledger = tryCompile(builder.build());
        if (
          ledger.ok === true &&
          readLocalQualified(ledger) === true &&
          readGeneralQualified(ledger) === false
        ) {
          selectedBuilder = builder;
          return ledger;
        }
        failures.push(
          `${builder.name}: ok=${String(ledger.ok)} local=${String(
            readLocalQualified(ledger),
          )} general=${String(readGeneralQualified(ledger))} errors=${JSON.stringify(
            ledger.errors ?? (ledger.localHandoff && ledger.localHandoff.errors) ?? [],
          )}`,
        );
      } catch (error) {
        failures.push(
          `${builder.name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    throw new Error(
      `No clean local handoff input shape qualified: ${failures.join(' | ')}`,
    );
  }
  return tryCompile(selectedBuilder.build());
}

function entryTrackId(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (entry === null || typeof entry !== 'object') return '';
  const record = entry as AnyRecord;
  const id = record.trackId ?? record.track_id ?? record.id ?? record.track ?? record.name;
  return typeof id === 'string' ? id : '';
}

function entryEvidence(entry: unknown): AnyRecord[] {
  if (entry === null || typeof entry !== 'object') return [];
  const record = entry as AnyRecord;
  for (const key of ['evidence', 'evidenceRefs', 'evidence_refs']) {
    if (Array.isArray(record[key])) return record[key] as AnyRecord[];
  }
  return [];
}

describe('p110-24 Wave 110 release-free local handoff positive control', () => {
  test('compiles a complete release-free local handoff ledger with digest-bound evidence and explicit unmeasured tracks', () => {
    const ledger = compileCleanLedger();

    expect(ledger.ok).toBe(true);
    expect(readLocalQualified(ledger)).toBe(true);
    expect(readGeneralQualified(ledger)).toBe(false);
    if ('localHandoffQualified' in ledger) expect(ledger.localHandoffQualified).toBe(true);
    if ('generalPromotionQualified' in ledger) expect(ledger.generalPromotionQualified).toBe(false);
    if (ledger.localHandoff && typeof ledger.localHandoff === 'object') {
      expect(ledger.localHandoff.ready).toBe(true);
      if (Array.isArray(ledger.localHandoff.errors)) expect(ledger.localHandoff.errors).toEqual([]);
    }
    if (ledger.generalPromotion && typeof ledger.generalPromotion === 'object') {
      expect(ledger.generalPromotion.eligible).toBe(false);
    }
    if (typeof ledger.frozenTreeDigest === 'string') {
      expect(ledger.frozenTreeDigest).toBe(FROZEN_TREE_DIGEST);
    }

    const accepted: unknown[] = Array.isArray(ledger.acceptedTracks) ? ledger.acceptedTracks : [];
    const acceptedIds = accepted.map(entryTrackId).filter((id) => id.length > 0);
    expect(acceptedIds.length).toBeGreaterThanOrEqual(REQUIRED_TRACKS.length);
    for (const trackId of REQUIRED_TRACKS) {
      expect(acceptedIds).toContain(trackId);
    }

    const bindings: unknown[] = Array.isArray(ledger.evidenceBindings) ? ledger.evidenceBindings : [];
    for (const trackId of REQUIRED_TRACKS) {
      const fixture = evidenceByTrack.get(trackId);
      expect(fixture).toBeDefined();
      const acceptedEntry = accepted.find((entry) => entryTrackId(entry) === trackId);
      expect(acceptedEntry).toBeDefined();
      const refs: AnyRecord[] = [...entryEvidence(acceptedEntry)];
      if (Array.isArray(ledger.observations)) {
        for (const observation of ledger.observations as AnyRecord[]) {
          if ((observation.trackId ?? observation.track_id) === trackId && Array.isArray(observation.evidence)) {
            refs.push(...(observation.evidence as AnyRecord[]));
          }
        }
      }
      for (const binding of bindings as AnyRecord[]) {
        if (binding && typeof binding === 'object') {
          if (binding.ref && typeof binding.ref === 'object') refs.push(binding.ref as AnyRecord);
          if (typeof binding.path === 'string') refs.push(binding);
        }
      }
      expect(fixture).toBeDefined();
      const matched = refs.some((ref) => {
        if (!ref || typeof ref !== 'object') return false;
        if (ref.path !== fixture?.path) return false;
        return ref.sha256 === fixture?.sha256 || ref.recomputedSha256 === fixture?.sha256;
      });
      expect(matched).toBe(true);
    }

    if (Array.isArray(ledger.observations)) {
      for (const trackId of REQUIRED_TRACKS) {
        const linked = ledger.observations.filter(
          (observation: AnyRecord) =>
            (observation.trackId ?? observation.track_id) === trackId,
        );
        expect(linked.length).toBeGreaterThan(0);
        const observation = linked[0];
        expect(observation.kind).toBe('local_product_observation');
        expect(observation.passed).toBe(true);
        if (typeof observation.acceptedAsLocalEvidence === 'boolean') {
          expect(observation.acceptedAsLocalEvidence).toBe(true);
        }
        if (typeof observation.accepted === 'boolean') expect(observation.accepted).toBe(true);
        const evidence = Array.isArray(observation.evidence) ? observation.evidence : [];
        expect(evidence.length).toBeGreaterThan(0);
        const fixture = evidenceByTrack.get(trackId);
        expect(
          evidence.some(
            (ref: AnyRecord) => ref.path === fixture?.path && ref.sha256 === fixture?.sha256,
          ),
        ).toBe(true);
      }
    }

    const unmeasured = Array.isArray(ledger.unmeasuredTracks)
      ? (ledger.unmeasuredTracks as unknown[])
      : Array.isArray(ledger.unmeasured)
        ? (ledger.unmeasured as unknown[])
        : [];
    expect(unmeasured.length).toBeGreaterThanOrEqual(5);
    const labels = unmeasured.map(entryTrackId).join(' ');
    expect(labels).toMatch(/rust/i);
    expect(labels).toMatch(/docker/i);
    expect(labels).toMatch(/external.*(dataset|longmemeval)|longmemeval/i);
    expect(labels).toMatch(/third.?party.*host|host.?utility/i);
    expect(labels).toMatch(/30.?min|60k|352|stress/i);
    for (const entry of unmeasured) {
      if (entry !== null && typeof entry === 'object') {
        const record = entry as AnyRecord;
        if (record.status !== undefined) expect(String(record.status)).toMatch(/unmeasured/i);
        if (record.disposition !== undefined) {
          expect(String(record.disposition)).toMatch(/unmeasured/i);
        }
        if (typeof record.reason === 'string') expect(record.reason.length).toBeGreaterThan(0);
        if (record.affectsGeneralPromotion !== undefined) {
          expect(record.affectsGeneralPromotion).toBe(true);
        }
        if (record.affects_general_promotion !== undefined) {
          expect(record.affects_general_promotion).toBe(true);
        }
        if (record.blocks_general_promotion !== undefined) {
          expect(record.blocks_general_promotion).toBe(true);
        }
      }
    }
    const unmeasuredIds = unmeasured.map(entryTrackId).filter((id) => id.length > 0);
    for (const id of unmeasuredIds) expect(acceptedIds).not.toContain(id);
    expect(new Set(acceptedIds).size).toBe(acceptedIds.length);

    const rejected = Array.isArray(ledger.rejectedTracks) ? (ledger.rejectedTracks as unknown[]) : [];
    const rejectedIds = rejected.map(entryTrackId).filter((id) => id.length > 0);
    for (const id of rejectedIds) {
      expect(acceptedIds).not.toContain(id);
      expect(unmeasuredIds).not.toContain(id);
    }

    for (const fixture of evidenceFixtures) {
      const onDisk = readFileSync(fixture.absPath);
      const digest = createHash('sha256').update(onDisk).digest('hex');
      expect(digest).toBe(fixture.sha256);
      expect(fixture.content.length).toBeGreaterThan(0);
      expect(evidenceByPath.get(fixture.path)?.sha256).toBe(fixture.sha256);
    }
  });

  test('keeps local handoff qualified while host, reader and stress inputs remain unmeasured and general promotion stays false', () => {
    const ledger = compileCleanLedger();
    expect(readLocalQualified(ledger)).toBe(true);
    expect(readGeneralQualified(ledger)).toBe(false);

    const general = ledger.generalPromotion;
    if (general !== null && typeof general === 'object') {
      expect(general.eligible).toBe(false);
      if (Array.isArray(general.missingInputs) && general.missingInputs.length > 0) {
        const joined = general.missingInputs.map(String).join(' ');
        expect(joined).toMatch(/host|reader|stress/i);
      }
      if (Array.isArray(general.blockers)) {
        expect(general.blockers.length).toBeGreaterThan(0);
      }
    }
    if (typeof mod.isGeneralPromotionBlocked === 'function') {
      const blocked = mod.isGeneralPromotionBlocked(ledger, {
        host: 'unmeasured',
        reader: 'unmeasured',
        stress: 'unmeasured',
      });
      expect(blocked && blocked.blocked).toBe(true);
    }
    if (typeof mod.sha256Hex === 'function') {
      for (const fixture of evidenceFixtures) {
        expect(mod.sha256Hex(fixture.content)).toBe(fixture.sha256);
      }
    }
    if (typeof mod.verifyEvidenceRef === 'function') {
      for (const fixture of evidenceFixtures) {
        const result = mod.verifyEvidenceRef(fixture.baseRef, FROZEN_TREE_DIGEST, readEvidence);
        expect(result.ok).toBe(true);
        expect(result.recomputedSha256).toBe(fixture.sha256);
      }
    }
  });

  test('compilation is deterministic and acceptance survives explicit unmeasured and rejected catalogues', () => {
    const first = compileCleanLedger();
    const second = compileCleanLedger();
    expect(readLocalQualified(first)).toBe(true);
    expect(readLocalQualified(second)).toBe(true);
    expect(readGeneralQualified(first)).toBe(false);
    expect(readGeneralQualified(second)).toBe(false);
    if (typeof mod.canonicalJson === 'function') {
      expect(mod.canonicalJson(first)).toBe(mod.canonicalJson(second));
    }
    const unmeasuredFirst = Array.isArray(first.unmeasuredTracks)
      ? first.unmeasuredTracks.map(entryTrackId).sort()
      : [];
    const unmeasuredSecond = Array.isArray(second.unmeasuredTracks)
      ? second.unmeasuredTracks.map(entryTrackId).sort()
      : [];
    expect(unmeasuredSecond).toEqual(unmeasuredFirst);
    expect(unmeasuredFirst.length).toBeGreaterThanOrEqual(5);
  });
});
