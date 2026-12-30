/**
 * Wave 113 p113-19 positive control - internal alias bridge seam.
 *
 * Directly exercises packages/core/src/internal/alias-bridge-seam.ts and proves
 * CortexEngine.recall keeps exact same-scope alias bridge resolution, temporal
 * filtering and W41 listEvidence/listBeliefs spy counts at zero.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CortexEngine, generateKeypair, type RecallResponse } from '../src/index.ts';
import { normalizeValueText } from '../src/crypto.ts';
import {
  ALIAS_BRIDGE_DIRECT_ITEM_SCORE,
  ALIAS_BRIDGE_EXPANSION_ITEM_SCORE,
  ALIAS_BRIDGE_EXTRA_RECORD_LIMIT,
  ALIAS_BRIDGE_MIN_SURFACE_LENGTH,
  ALIAS_BRIDGE_MIN_TERM_LENGTH,
  aliasBridgeExpansionLikePatterns,
  aliasBridgeExpansionScore,
  buildAliasBridgeClarification,
  buildAliasBridgeResolutionSummaries,
  buildAliasDisplayMap,
  buildScopedAliasBridges,
  collectAliasBridgeExpansionTerms,
  collectAliasOwners,
  escapeAliasBridgeSurface,
  findAmbiguousAliasToken,
  isAliasBridgeRecordWithinAsOfValid,
  matchAliasBridgeSurface,
  matchScopedAliasBridges,
  normalizeBridgeEntityRows,
  noteAliasOwner,
  parseAliasJsonList,
  parseSourceEvidenceIdsJson,
  resolveAliasBridgeClock,
  selectAliasBridgeExpansionRecords,
} from '../src/internal/alias-bridge-seam.ts';
import type { AliasBridge, ScopedAliasResolution } from '../src/p60-alias-resolution.ts';

const BS = String.fromCharCode(92);
const T0 = Date.UTC(2026, 11, 29, 6, 0, 0);
const EARLY = Date.UTC(2026, 11, 29, 6, 30, 0);
const VALID_FROM = Date.UTC(2026, 11, 29, 7, 0, 0);
const NOW = Date.UTC(2026, 11, 29, 9, 0, 0);
const FUTURE = Date.UTC(2026, 11, 29, 12, 0, 0);
const SCOPE_A = 'scope:p113-19-atlas-ops';
const SCOPE_B = 'scope:p113-19-other-ops';
const MODEL = 'test:p113-19-positive';
const ORIGINAL_SPELLING = 'Project Atlas';
const CANONICAL_NAME = 'CHG-412';
const CANONICAL_DEPLOYMENT = 'Atlas-Prod';
const BRIDGE_CONTENT = 'Alias bridge: Project Atlas is tracked as change CHG-412 in deployment Atlas-Prod.';
const SECOND_HOP_CONTENT = 'Change CHG-412 for Atlas-Prod was authorized by Priya Nandakumar, Head of Change Management.';
const OTHER_SCOPE_BRIDGE_CONTENT = 'Alias bridge: Project Atlas is tracked as change CHG-999 in deployment Atlas-Staging.';
const OTHER_SCOPE_SECOND_HOP_CONTENT = 'Change CHG-999 for Atlas-Staging was authorized by Omar Haddad.';
const EXTRA_CONTENT = 'Change record CHG-412 evidence: Priya Nandakumar approved the rollout on schedule.';
const FUTURE_EXTRA_CONTENT = 'Change record CHG-412 future evidence: approval scheduled after the asOfValid clock.';
const QUERY = 'Who signed off on Project Atlas?';

interface AliasBridgeEvidenceRef {
  bridgeId: string;
  bridgeScopeId: string;
  evidenceId: string;
  evidenceScopeId: string;
  evidenceRevision?: string;
}

interface AliasResolutionSummary {
  originalSpelling: string;
  aliasSurface?: string;
  canonicalId: string;
  canonicalName?: string;
  scopeId: string;
  bridgeEvidence: AliasBridgeEvidenceRef[];
}

type AliasAwareRecall = RecallResponse & {
  aliasResolutions?: AliasResolutionSummary[];
};

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // already closed
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function track(engine: CortexEngine): CortexEngine {
  engines.push(engine);
  return engine;
}

describe('alias-bridge-seam direct contract', () => {
  test('constants, clock resolution and asOfValid record predicate are exact', () => {
    expect(ALIAS_BRIDGE_MIN_SURFACE_LENGTH).toBe(2);
    expect(ALIAS_BRIDGE_MIN_TERM_LENGTH).toBe(2);
    expect(ALIAS_BRIDGE_DIRECT_ITEM_SCORE).toBe(0.95);
    expect(ALIAS_BRIDGE_EXPANSION_ITEM_SCORE).toBe(0.9);
    expect(ALIAS_BRIDGE_EXTRA_RECORD_LIMIT).toBe(8);

    expect(resolveAliasBridgeClock({ asOfValid: 100, asOfRecorded: 200, now: 300 })).toBe(100);
    expect(resolveAliasBridgeClock({ asOfValid: Number.NaN, asOfRecorded: 200, now: 300 })).toBe(200);
    expect(resolveAliasBridgeClock({ asOfValid: Number.POSITIVE_INFINITY, asOfRecorded: Number.NaN, now: 300 })).toBe(300);
    expect(resolveAliasBridgeClock({ now: 300 })).toBe(300);

    expect(isAliasBridgeRecordWithinAsOfValid({ validAt: 101 }, 100)).toBe(false);
    expect(isAliasBridgeRecordWithinAsOfValid({ validAt: 100 }, 100)).toBe(true);
    expect(isAliasBridgeRecordWithinAsOfValid({ validAt: 100 }, undefined)).toBe(true);
    expect(isAliasBridgeRecordWithinAsOfValid({ validAt: 100 }, Number.NaN)).toBe(true);
    expect(isAliasBridgeRecordWithinAsOfValid({}, 100)).toBe(true);
  });

  test('JSON parsing and row normalization preserve order, aliases and source evidence warming', () => {
    expect(parseAliasJsonList(null)).toEqual([]);
    expect(parseAliasJsonList('not-json')).toEqual([]);
    expect(parseAliasJsonList('{"a":1}')).toEqual([]);
    expect(parseAliasJsonList('[  ]')).toEqual([]);
    expect(parseAliasJsonList('["  Project Atlas  ", "Atlas-Prod", "Project Atlas", "", 7, null]')).toEqual(['Project Atlas', 'Atlas-Prod']);
    expect(parseSourceEvidenceIdsJson(null)).toEqual([]);
    expect(parseSourceEvidenceIdsJson('not-json')).toEqual([]);
    expect(parseSourceEvidenceIdsJson('"ev-single"')).toEqual([]);
    expect(parseSourceEvidenceIdsJson('["ev-bridge", "", 7, null, "ev-second"]')).toEqual(['ev-bridge', 'ev-second']);

    const displayMap = buildAliasDisplayMap([
      { entity_id: 'ent-a', alias_display: '  Project Atlas  ', normalized_alias: 'project atlas' },
      { entity_id: 'ent-a', alias_display: null, normalized_alias: 'CHG-412' },
      { entity_id: 'ent-a', alias_display: 'Project Atlas', normalized_alias: 'project atlas' },
      { entity_id: 'ent-a', alias_display: '   ', normalized_alias: 'Atlas-Prod' },
      { entity_id: 'ent-b', alias_display: 'Other', normalized_alias: 'other' },
    ]);
    expect(displayMap.get('ent-a')).toEqual(['Project Atlas', 'CHG-412', 'Atlas-Prod']);
    expect(displayMap.get('ent-b')).toEqual(['Other']);

    const warmed: string[] = [];
    const entities = normalizeBridgeEntityRows(
      [
        { id: 'ent-a', name: 'CHG-412', aliases_json: '["Project Atlas", "Atlas-Prod", "Project Atlas", "  "]', source_evidence_ids_json: '["ev-bridge", "ev-second"]' },
        { id: 'ent-b', name: 'Unused', aliases_json: '["Unused Alias"]', source_evidence_ids_json: null },
        { id: 'ent-c', name: 'Fallback Name', aliases_json: 'not-json', source_evidence_ids_json: '["ev-c"]' },
        { id: 'ent-d', name: 'NoAlias', aliases_json: '[]', source_evidence_ids_json: '["ev-d"]' },
      ],
      [
        { entity_id: 'ent-a', alias_display: 'CHG 412', normalized_alias: 'chg 412' },
        { entity_id: 'ent-a', alias_display: 'Project Atlas', normalized_alias: 'project atlas' },
        { entity_id: 'ent-c', alias_display: null, normalized_alias: 'Fallback Alias' },
      ],
      (id) => {
        warmed.push(id);
      },
    );
    expect(entities.map((entity) => entity.id)).toEqual(['ent-a', 'ent-c', 'ent-d']);
    expect(warmed).toEqual(['ev-bridge', 'ev-second', 'ev-c', 'ev-d']);
    const entA = entities[0];
    if (!entA) throw new Error('expected ent-a');
    expect(entA.name).toBe('CHG-412');
    expect(entA.aliases).toEqual(['CHG-412', 'Project Atlas', 'Atlas-Prod', 'CHG 412']);
    expect(entA.sourceEvidenceIds).toEqual(['ev-bridge', 'ev-second']);
    const entC = entities[1];
    if (!entC) throw new Error('expected ent-c');
    expect(entC.aliases).toEqual(['Fallback Name', 'Fallback Alias']);
    const entD = entities[2];
    if (!entD) throw new Error('expected ent-d');
    expect(entD.aliases).toEqual(['NoAlias']);
  });

  test('bridge construction keeps deterministic ids, optional metadata and one lookup per entity', () => {
    const lookups: string[] = [];
    const bridges = buildScopedAliasBridges({
      scopeId: 'scope:a',
      entities: [
        { id: 'ent-a', name: 'CHG-412', aliases: ['CHG-412', 'Project Atlas', 'Atlas-Prod'], sourceEvidenceIds: ['ev-bridge', 'ev-second'] },
        { id: 'ent-c', name: 'Fallback Name', aliases: ['Fallback Name'], sourceEvidenceIds: ['ev-c'] },
      ],
      lookupEvidenceRow: (evidenceId: string) => {
        lookups.push(evidenceId);
        if (evidenceId === 'ev-bridge') return { content_hash: 'hash-bridge', valid_at: 1000 };
        return undefined;
      },
    });
    expect(lookups).toEqual(['ev-bridge', 'ev-c']);
    expect(bridges).toHaveLength(4);
    const first = bridges[0];
    if (!first) throw new Error('expected first bridge');
    // Parent bridge id uses normalizeValueText, which also folds digits
    // (4 -> a, 1 -> l), so "CHG-412" normalizes to "chg al2".
    expect(first.id).toBe('alias:scope:a:chg al2:ent-a:ev-bridge');
    expect(first.id).toBe(
      `alias:scope:a:${normalizeValueText('CHG-412')}:ent-a:ev-bridge`,
    );
    expect(first.scopeId).toBe('scope:a');
    expect(first.canonicalScopeId).toBe('scope:a');
    expect(first.alias).toBe('CHG-412');
    expect(first.canonicalId).toBe('ent-a');
    expect(first.canonicalName).toBe('CHG-412');
    expect(first.evidenceId).toBe('ev-bridge');
    expect(first.evidenceScopeId).toBe('scope:a');
    expect(first.evidenceRevision).toBe('hash-bridge');
    expect(first.validFrom).toBe(1000);
    expect(first.lifecycle).toBe('active');
    expect(bridges.map((bridge) => bridge.alias)).toEqual(['CHG-412', 'Project Atlas', 'Atlas-Prod', 'Fallback Name']);
    expect(bridges[1]?.id).toBe('alias:scope:a:project atlas:ent-a:ev-bridge');
    const last = bridges[3];
    if (!last) throw new Error('expected last bridge');
    expect(last.evidenceRevision).toBeUndefined();
    expect(last.validFrom).toBeUndefined();
    expect(Object.hasOwn(last, 'evidenceRevision')).toBe(false);
    expect(Object.hasOwn(last, 'validFrom')).toBe(false);
  });

  test('bridge ids follow parent normalizeValueText folding, including homoglyphs and control chars', () => {
    const alias = 'Pr\u043eject\u0007\tAtlas';
    const normalized = normalizeValueText(alias);
    expect(normalized).toBe('project atlas');
    const bridges = buildScopedAliasBridges({
      scopeId: 'scope:a',
      entities: [
        { id: 'ent-h', name: 'Project Atlas', aliases: [alias], sourceEvidenceIds: ['ev-h'] },
      ],
      lookupEvidenceRow: () => undefined,
    });
    expect(bridges).toHaveLength(1);
    expect(bridges[0]?.alias).toBe(alias);
    expect(bridges[0]?.id).toBe(`alias:scope:a:${normalized}:ent-h:ev-h`);
  });

  test('same-scope alias bridge matching, dedupe, temporal gating and clarification are exact', () => {
    const bridges: AliasBridge[] = [
      { id: 'bridge-a', scopeId: 'scope:a', canonicalScopeId: 'scope:a', alias: 'Project Atlas', canonicalId: 'ent-a', canonicalName: 'CHG-412', evidenceId: 'ev-bridge', evidenceScopeId: 'scope:a', evidenceRevision: 'hash-bridge', validFrom: 1000, lifecycle: 'active' },
      { id: 'bridge-b', scopeId: 'scope:b', canonicalScopeId: 'scope:b', alias: 'Project Atlas', canonicalId: 'ent-b', canonicalName: 'CHG-999', evidenceId: 'ev-other', evidenceScopeId: 'scope:b', lifecycle: 'active' },
      { id: 'bridge-future', scopeId: 'scope:a', canonicalScopeId: 'scope:a', alias: 'Project Future', canonicalId: 'ent-f', canonicalName: 'CHG-777', evidenceId: 'ev-future', evidenceScopeId: 'scope:a', validFrom: 5000, lifecycle: 'active' },
      { id: 'bridge-shared-x', scopeId: 'scope:a', canonicalScopeId: 'scope:a', alias: 'Shared Name', canonicalId: 'ent-x', canonicalName: 'Shared X', evidenceId: 'ev-x', evidenceScopeId: 'scope:a', lifecycle: 'active' },
      { id: 'bridge-shared-y', scopeId: 'scope:a', canonicalScopeId: 'scope:a', alias: 'Shared Name', canonicalId: 'ent-y', canonicalName: 'Shared Y', evidenceId: 'ev-y', evidenceScopeId: 'scope:a', lifecycle: 'active' },
      { id: 'bridge-short', scopeId: 'scope:a', canonicalScopeId: 'scope:a', alias: 'A', canonicalId: 'ent-short', canonicalName: 'Short', evidenceId: 'ev-short', evidenceScopeId: 'scope:a', lifecycle: 'active' },
    ];

    expect(escapeAliasBridgeSurface('Project Atlas')).toBe('Project' + BS + 's+Atlas');
    expect(escapeAliasBridgeSurface('a.b+c?')).toBe('a' + BS + '.b' + BS + '+c' + BS + '?');
    expect(matchAliasBridgeSurface('Who signed off on Project   Atlas?', 'Project Atlas')).toBe('Project   Atlas');
    expect(matchAliasBridgeSurface('project atlas', 'Project Atlas')).toBe('project atlas');
    expect(matchAliasBridgeSurface('ProjectAtlas', 'Project Atlas')).toBeNull();
    expect(matchAliasBridgeSurface('Projects', 'Project Atlas')).toBeNull();

    const liveA = new Set(['ev-bridge']);
    const matchesA = matchScopedAliasBridges({ query: QUERY, scopeId: 'scope:a', bridges, clock: 2000, liveEvidenceIds: liveA });
    expect(matchesA).toHaveLength(1);
    const matchedA = matchesA[0];
    if (!matchedA) throw new Error('expected scope a match');
    expect(matchedA.surface).toBe('Project Atlas');
    expect(matchedA.surfaceKey).toBe('project atlas');
    expect(matchedA.resolution.outcome).toBe('expanded');
    expect(matchedA.resolution.originalSpelling).toBe('Project Atlas');
    expect(matchedA.resolution.aliasSurface).toBe('Project Atlas');
    expect(matchedA.resolution.canonicalId).toBe('ent-a');
    expect(matchedA.resolution.canonicalName).toBe('CHG-412');
    expect(matchedA.resolution.scopeId).toBe('scope:a');
    expect(matchedA.resolution.failClosed).toBe(false);
    expect(matchedA.resolution.bridgeEvidence).toEqual([
      { bridgeId: 'bridge-a', bridgeScopeId: 'scope:a', evidenceId: 'ev-bridge', evidenceScopeId: 'scope:a', evidenceRevision: 'hash-bridge' },
    ]);

    const matchesB = matchScopedAliasBridges({ query: QUERY, scopeId: 'scope:b', bridges, clock: 2000, liveEvidenceIds: new Set(['ev-other']) });
    expect(matchesB).toHaveLength(1);
    expect(matchesB[0]?.resolution.canonicalId).toBe('ent-b');
    expect(matchesB[0]?.resolution.canonicalName).toBe('CHG-999');
    expect(matchesB[0]?.resolution.scopeId).toBe('scope:b');

    const earlyMatches = matchScopedAliasBridges({ query: 'Who owns Project Future?', scopeId: 'scope:a', bridges, clock: 2000, liveEvidenceIds: new Set(['ev-future']) });
    expect(earlyMatches).toEqual([]);
    const deadLiveMatches = matchScopedAliasBridges({ query: QUERY, scopeId: 'scope:a', bridges, clock: 2000, liveEvidenceIds: new Set() });
    expect(deadLiveMatches).toEqual([]);

    const clarifyCandidates = matchScopedAliasBridges({ query: 'What is Shared Name?', scopeId: 'scope:a', bridges, clock: 2000, liveEvidenceIds: new Set(['ev-x', 'ev-y']) });
    expect(clarifyCandidates).toHaveLength(1);
    const clarifyEntry = clarifyCandidates[0];
    if (!clarifyEntry) throw new Error('expected clarify match');
    expect(clarifyEntry.resolution.outcome).toBe('clarify');
    expect(clarifyEntry.resolution.candidates.map((candidate) => candidate.canonicalId)).toEqual(['ent-x', 'ent-y']);
    const clarification = buildAliasBridgeClarification(clarifyEntry.resolution, 'scope:a');
    expect(clarification.ambiguousTerms).toEqual(['Shared Name']);
    expect(clarification.question).toBe(clarifyEntry.resolution.clarificationQuestion);
    expect(clarification.candidateInterpretations).toEqual([
      { id: 'entity:ent-x', kind: 'attribute', label: 'Shared X', entity: 'Shared X', scopeId: 'scope:a', evidenceIds: ['ev-x'], quote: 'Shared X' },
      { id: 'entity:ent-y', kind: 'attribute', label: 'Shared Y', entity: 'Shared Y', scopeId: 'scope:a', evidenceIds: ['ev-y'], quote: 'Shared Y' },
    ]);

    const baseBridge = bridges[0];
    if (!baseBridge) throw new Error('expected base bridge');
    const duplicateBridges: AliasBridge[] = [
      { ...baseBridge, id: 'dup-1' },
      { ...baseBridge, id: 'dup-2', evidenceId: 'ev-bridge-2', evidenceRevision: 'hash-bridge-2' },
    ];
    const duplicateMatches = matchScopedAliasBridges({ query: 'Project Atlas', scopeId: 'scope:a', bridges: duplicateBridges, clock: 2000, liveEvidenceIds: new Set(['ev-bridge', 'ev-bridge-2']) });
    expect(duplicateMatches).toHaveLength(1);
    expect(duplicateMatches[0]?.resolution.canonicalId).toBe('ent-a');
    expect(duplicateMatches[0]?.resolution.bridgeEvidence.map((ref) => ref.bridgeId)).toEqual(['dup-1', 'dup-2']);
  });

  test('alias owner observation and ambiguity detection require two distinct live names', () => {
    const owners = new Map<string, Map<string, string>>();
    noteAliasOwner(owners, '  X  ', 'ent-short', 'Short Name');
    expect(owners.has('x')).toBe(false);
    noteAliasOwner(owners, 'NOVA', 'ent-1', 'Nova One');
    noteAliasOwner(owners, 'nova', 'ent-2', 'Nova Two');
    noteAliasOwner(owners, 'NOVA', 'ent-1', 'Nova Duplicate');
    expect(owners.get('nova')?.get('ent-1')).toBe('Nova One');
    expect(owners.get('nova')?.get('ent-2')).toBe('Nova Two');
    expect(owners.get('nova')?.size).toBe(2);

    const collected = collectAliasOwners(
      [
        { id: 'ent-1', name: 'NOVA', aliases_json: '["Nova Corp", "NOVA-2"]', source_evidence_ids_json: '["ev-live"]' },
        { id: 'ent-2', name: 'Nova', aliases_json: '["Nova"]', source_evidence_ids_json: null },
        { id: 'ent-3', name: 'Ghost', aliases_json: '["Ghost Alias"]', source_evidence_ids_json: '["ev-dead"]' },
      ],
      [
        { normalized_alias: 'zeta', entity_id: 'ent-2', name: 'Nova' },
        { normalized_alias: 'GHOST', entity_id: 'ent-3', name: 'Ghost' },
      ],
      (id) => id === 'ev-live',
    );
    expect([...collected.get('nova')!.keys()]).toEqual(['ent-1', 'ent-2']);
    expect(collected.get('nova')?.get('ent-1')).toBe('NOVA');
    expect(collected.has('nova corp')).toBe(false);
    expect(collected.has('nova 2')).toBe(false);
    expect(collected.get('zeta')?.get('ent-2')).toBe('Nova');
    expect(collected.get('ghost')?.get('ent-3')).toBe('Ghost');

    // Parent compares lowercased trimmed display names: case-only "NOVA" vs
    // "Nova" is NOT ambiguous and recall continues.
    expect(findAmbiguousAliasToken(['nova'], collected)).toBeUndefined();
    expect(findAmbiguousAliasToken(['x', 'zeta'], collected)).toBeUndefined();
    const distinctOwners = new Map<string, Map<string, string>>([
      ['nova', new Map([['ent-1', 'NOVA One'], ['ent-2', 'Nova Two']])],
    ]);
    const ambiguous = findAmbiguousAliasToken(['nova'], distinctOwners);
    expect(ambiguous?.token).toBe('nova');
    expect(ambiguous?.names).toEqual(['NOVA One', 'Nova Two']);
    const sameNames = new Map<string, Map<string, string>>([
      ['same', new Map([['a', 'Same'], ['b', ' same ']])],
    ]);
    expect(findAmbiguousAliasToken(['same'], sameNames)).toBeUndefined();
    expect(findAmbiguousAliasToken(['zz'], new Map())).toBeUndefined();
  });

  test('expansion helpers preserve order, escaping, temporal filtering and 8-record cap', () => {
    const ref = { bridgeId: 'bridge-a', bridgeScopeId: 'scope:a', evidenceId: 'ev-bridge', evidenceScopeId: 'scope:a' };
    const expandedResolution: ScopedAliasResolution = {
      outcome: 'expanded',
      originalSpelling: 'Project Atlas',
      aliasSurface: 'Project Atlas',
      canonicalId: 'ent-a',
      canonicalName: 'CHG-412',
      scopeId: 'scope:a',
      bridgeEvidence: [ref],
      candidates: [{ canonicalId: 'ent-a', canonicalName: 'CHG-412', bridgeEvidence: [ref] }],
      failClosed: false,
    };
    const noNameResolution: ScopedAliasResolution = {
      outcome: 'expanded',
      originalSpelling: 'fallback',
      aliasSurface: 'fallback',
      canonicalId: 'ent-z',
      scopeId: 'scope:a',
      bridgeEvidence: [],
      candidates: [{ canonicalId: 'ent-z', bridgeEvidence: [] }],
      failClosed: false,
    };
    const entries = [
      { surface: 'Project Atlas', resolution: expandedResolution },
      { surface: 'fallback', resolution: noNameResolution },
    ];
    const entities = [
      { id: 'ent-a', name: 'CHG-412', aliases: ['CHG-412', 'Project Atlas', 'Atlas-Prod', 'X'], sourceEvidenceIds: ['ev-bridge'] },
    ];
    const terms = collectAliasBridgeExpansionTerms(entries, entities);
    expect(terms).toEqual(['chg-412', 'project atlas', 'atlas-prod']);
    expect(aliasBridgeExpansionLikePatterns(['project atlas', '50%', 'a_b', 'c' + BS + 'd'])).toEqual([
      '%project atlas%',
      '%50' + BS + '%%',
      '%a' + BS + '_b%',
      '%c' + BS + BS + 'd%',
    ]);

    const records = [
      { id: 'ev-extra-1', validAt: 200, content: 'Change CHG-412 approved by Priya.' },
      { id: 'ev-already', validAt: 200, content: 'CHG-412 already included' },
      { id: 'ev-future', validAt: 300, content: 'CHG-412 future approval' },
      { id: 'ev-nomatch', validAt: 200, content: 'Unrelated passage' },
      { id: 'ev-extra-2', validAt: 250, content: 'ATLAS-PROD mentioned uppercase' },
      { id: 'ev-extra-3', validAt: undefined, content: 'atlas-prod no valid at' },
    ];
    const selected = selectAliasBridgeExpansionRecords(records, new Set(['ev-already']), ['chg-412', 'atlas-prod'], 250);
    expect(selected.map((record) => record.id)).toEqual(['ev-extra-1', 'ev-extra-2', 'ev-extra-3']);
    const cappedInput = Array.from({ length: 12 }, (_, index) => ({
      id: 'ev-cap-' + index,
      validAt: 200,
      content: 'CHG-412 cap record ' + index,
    }));
    const capped = selectAliasBridgeExpansionRecords(cappedInput, new Set(), ['chg-412'], 250);
    expect(capped.map((record) => record.id)).toEqual([
      'ev-cap-0', 'ev-cap-1', 'ev-cap-2', 'ev-cap-3', 'ev-cap-4', 'ev-cap-5', 'ev-cap-6', 'ev-cap-7',
    ]);
    const limited = selectAliasBridgeExpansionRecords(records, new Set<string>(), ['chg-412'], 250, 1);
    expect(limited.map((record) => record.id)).toEqual(['ev-extra-1']);
    expect(aliasBridgeExpansionScore('bridge-root')).toBe(0.95);
    expect(aliasBridgeExpansionScore('content-expansion')).toBe(0.9);

    const summaries = buildAliasBridgeResolutionSummaries(entries, 'scope:a');
    expect(summaries).toEqual([
      { originalSpelling: 'Project Atlas', aliasSurface: 'Project Atlas', canonicalId: 'ent-a', canonicalName: 'CHG-412', scopeId: 'scope:a', bridgeEvidence: [ref] },
      { originalSpelling: 'fallback', aliasSurface: 'fallback', canonicalId: 'ent-z', scopeId: 'scope:a', bridgeEvidence: [] },
    ]);
    const secondSummary = summaries[1];
    if (!secondSummary) throw new Error('expected second summary');
    expect(Object.hasOwn(secondSummary, 'canonicalName')).toBe(false);
  });

  test('seam stays strictly internal with no index.ts re-export', () => {
    const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(indexSource.includes('alias-bridge-seam')).toBe(false);
  });
});

describe('alias bridge seam through CortexEngine.recall', () => {
  test('CortexEngine.recall keeps same-scope resolution, temporal filtering and zero listEvidence calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cortex-p113-19-'));
    dirs.push(dir);
    const dbPath = join(dir, 'cortex.sqlite');
    const human = generateKeypair('human:p113-19', 'human');
    const engine = track(new CortexEngine({ dbPath, now: () => NOW }));
    engine.registerPrincipal(human);
    engine.createScope({ id: SCOPE_A, name: 'Atlas operations', kind: 'team' }, human);
    engine.createScope({ id: SCOPE_B, name: 'Other atlas operations', kind: 'team' }, human);

    const bridgeEvidence = await engine.recordEvidence({ scopeId: SCOPE_A, evidenceId: 'ev-p113-19-bridge', content: BRIDGE_CONTENT, sourceUri: 'cortex://p113-19/alias-bridge', sourceClass: 'registry-alias', validAt: VALID_FROM, recordedAt: T0, retrievedAt: T0, cryptoShred: false }, human);
    const secondHopEvidence = await engine.recordEvidence({ scopeId: SCOPE_A, evidenceId: 'ev-p113-19-second-hop', content: SECOND_HOP_CONTENT, sourceUri: 'cortex://p113-19/change-approval', sourceClass: 'change-record', validAt: VALID_FROM, recordedAt: T0, retrievedAt: T0, cryptoShred: false }, human);
    const extraEvidence = await engine.recordEvidence({ scopeId: SCOPE_A, evidenceId: 'ev-p113-19-extra', content: EXTRA_CONTENT, sourceUri: 'cortex://p113-19/change-extra', sourceClass: 'change-record', validAt: VALID_FROM, recordedAt: T0, retrievedAt: T0, cryptoShred: false }, human);
    const futureExtraEvidence = await engine.recordEvidence({ scopeId: SCOPE_A, evidenceId: 'ev-p113-19-future-extra', content: FUTURE_EXTRA_CONTENT, sourceUri: 'cortex://p113-19/change-future', sourceClass: 'change-record', validAt: FUTURE, recordedAt: T0, retrievedAt: T0, cryptoShred: false }, human);
    const otherBridgeEvidence = await engine.recordEvidence({ scopeId: SCOPE_B, evidenceId: 'ev-p113-19-other-bridge', content: OTHER_SCOPE_BRIDGE_CONTENT, sourceUri: 'cortex://p113-19/other-alias-bridge', sourceClass: 'registry-alias', validAt: VALID_FROM, recordedAt: T0, retrievedAt: T0, cryptoShred: false }, human);
    const otherSecondHopEvidence = await engine.recordEvidence({ scopeId: SCOPE_B, evidenceId: 'ev-p113-19-other-second-hop', content: OTHER_SCOPE_SECOND_HOP_CONTENT, sourceUri: 'cortex://p113-19/other-change-approval', sourceClass: 'change-record', validAt: VALID_FROM, recordedAt: T0, retrievedAt: T0, cryptoShred: false }, human);

    const bridgedEntity = engine.enrichmentStore.upsertEnrichedEntity({ scopeId: SCOPE_A, name: CANONICAL_NAME, kind: 'change', description: 'Change ' + CANONICAL_NAME + ' for ' + CANONICAL_DEPLOYMENT + '.', aliases: [ORIGINAL_SPELLING, CANONICAL_DEPLOYMENT], evidenceIds: [bridgeEvidence.id], modelId: MODEL, now: T0 });
    engine.enrichmentStore.upsertEnrichedEntity({ scopeId: SCOPE_B, name: 'CHG-999', kind: 'change', description: 'Change CHG-999 for Atlas-Staging.', aliases: [ORIGINAL_SPELLING, 'Atlas-Staging'], evidenceIds: [otherBridgeEvidence.id], modelId: MODEL, now: T0 });

    expect(engine.listEvidence(SCOPE_A).map((record) => record.id).sort()).toEqual([bridgeEvidence.id, secondHopEvidence.id, extraEvidence.id, futureExtraEvidence.id].sort());

    const listEvidenceSpy = spyOn(engine, 'listEvidence');
    const listBeliefsSpy = spyOn(engine, 'listBeliefs');
    try {
      const response = (await engine.recall({ scopeId: SCOPE_A, query: QUERY, k: 10, maxTokens: 4000, minRelevance: 0, asOfValid: NOW, asOfRecorded: NOW })) as AliasAwareRecall;
      expect(listEvidenceSpy).toHaveBeenCalledTimes(0);
      expect(listBeliefsSpy).toHaveBeenCalledTimes(0);
      expect(response.status).toBe('ok');
      expect(response.items.length).toBeGreaterThan(0);
      expect(response.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);
      const resolutions = response.aliasResolutions ?? [];
      expect(resolutions).toHaveLength(1);
      const resolution = resolutions[0];
      if (!resolution) throw new Error('expected one alias resolution');
      expect(resolution.originalSpelling).toBe(ORIGINAL_SPELLING);
      expect(resolution.aliasSurface).toBe(ORIGINAL_SPELLING);
      expect(resolution.canonicalId).toBe(bridgedEntity.id);
      expect(resolution.canonicalName).toBe(CANONICAL_NAME);
      expect(resolution.scopeId).toBe(SCOPE_A);
      expect(resolution.bridgeEvidence.some((ref) => ref.evidenceId === bridgeEvidence.id && ref.bridgeScopeId === SCOPE_A && ref.evidenceScopeId === SCOPE_A && typeof ref.bridgeId === 'string' && ref.bridgeId.length > 0)).toBe(true);

      const byId = new Map(response.items.map((item) => [item.id, item]));
      const secondHopItem = byId.get(secondHopEvidence.id);
      expect(secondHopItem).toBeDefined();
      expect(secondHopItem?.scopeId).toBe(SCOPE_A);
      expect(secondHopItem?.content).toContain(SECOND_HOP_CONTENT);
      expect(byId.has(extraEvidence.id)).toBe(true);
      expect(byId.has(futureExtraEvidence.id)).toBe(false);
      expect(response.fencedContext).not.toContain(FUTURE_EXTRA_CONTENT);
      expect(byId.has(otherBridgeEvidence.id)).toBe(false);
      expect(byId.has(otherSecondHopEvidence.id)).toBe(false);
      expect(response.fencedContext).toContain(ORIGINAL_SPELLING);
      expect(response.fencedContext).toContain(CANONICAL_NAME);

      const responseB = (await engine.recall({ scopeId: SCOPE_B, query: QUERY, k: 10, maxTokens: 4000, minRelevance: 0, asOfValid: NOW, asOfRecorded: NOW })) as AliasAwareRecall;
      expect(listEvidenceSpy).toHaveBeenCalledTimes(0);
      expect(listBeliefsSpy).toHaveBeenCalledTimes(0);
      const resolutionsB = responseB.aliasResolutions ?? [];
      expect(resolutionsB).toHaveLength(1);
      expect(resolutionsB[0]?.canonicalName).toBe('CHG-999');
      expect(resolutionsB[0]?.scopeId).toBe(SCOPE_B);
      const byIdB = new Map(responseB.items.map((item) => [item.id, item]));
      expect(byIdB.has(otherSecondHopEvidence.id)).toBe(true);
      expect(byIdB.has(secondHopEvidence.id)).toBe(false);
      for (const item of responseB.items) {
        expect(item.scopeId).toBe(SCOPE_B);
        expect(item.content).not.toContain(CANONICAL_NAME);
        expect(item.content).not.toContain('Priya Nandakumar');
      }
      expect(responseB.fencedContext).not.toContain(CANONICAL_DEPLOYMENT);

      const earlyResponse = (await engine.recall({ scopeId: SCOPE_A, query: QUERY, k: 10, maxTokens: 4000, minRelevance: 0, asOfValid: EARLY, asOfRecorded: NOW })) as AliasAwareRecall;
      expect(listEvidenceSpy).toHaveBeenCalledTimes(0);
      expect(listBeliefsSpy).toHaveBeenCalledTimes(0);
      expect(earlyResponse.aliasResolutions ?? []).toEqual([]);
      const earlyById = new Map(earlyResponse.items.map((item) => [item.id, item]));
      expect(earlyById.has(bridgeEvidence.id)).toBe(false);
      expect(earlyById.has(secondHopEvidence.id)).toBe(false);
      expect(earlyResponse.fencedContext).not.toContain(SECOND_HOP_CONTENT);

      const boundaryResponse = (await engine.recall({ scopeId: SCOPE_A, query: QUERY, k: 10, maxTokens: 4000, minRelevance: 0, asOfValid: VALID_FROM, asOfRecorded: NOW })) as AliasAwareRecall;
      expect(listEvidenceSpy).toHaveBeenCalledTimes(0);
      expect(listBeliefsSpy).toHaveBeenCalledTimes(0);
      const boundaryResolutions = boundaryResponse.aliasResolutions ?? [];
      expect(boundaryResolutions).toHaveLength(1);
      expect(boundaryResolutions[0]?.canonicalId).toBe(bridgedEntity.id);
      expect(boundaryResponse.items.some((item) => item.id === secondHopEvidence.id)).toBe(true);
    } finally {
      listEvidenceSpy.mockRestore();
      listBeliefsSpy.mockRestore();
    }
  });
});
