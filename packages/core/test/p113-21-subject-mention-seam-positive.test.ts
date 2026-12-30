/**
 * Wave 113 p113-21 positive control — internal subject-mention seam.
 *
 * Directly exercises packages/core/src/internal/subject-mention-seam.ts and
 * proves the extracted pure helpers keep exact parity with CortexEngine:
 *  - write-path subject mentions use the same acronym-surface classification
 *    and fail-closed unique-owner resolution;
 *  - query-side acronym/demonym canonicalisation delegates to the same index,
 *    anchor-surface and resolution cascade;
 *  - the seam remains strictly internal with zero public re-export.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { normalizeAutoEntityName } from '../src/auto-graph.ts';
import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from '../src/index.ts';
import * as publicSurface from '../src/index.ts';
import * as seamModule from '../src/internal/subject-mention-seam.ts';
import {
  matchesAcronym,
  type KnownEntity,
} from '../src/subject-mentions.ts';

const NOW = 1_700_000_000_000;
const seam = seamModule as unknown as Record<string, unknown>;

type WrappedFn = (...args: unknown[]) => unknown;

function requireFn(primary: string, ...alternates: string[]): WrappedFn {
  for (const name of [primary, ...alternates]) {
    const value = seam[name];
    if (typeof value === 'function') return value as WrappedFn;
  }
  throw new Error(
    `subject-mention-seam missing function export: ${[primary, ...alternates].join(' | ')}`,
  );
}

function requireConst(primary: string, ...alternates: string[]): unknown {
  for (const name of [primary, ...alternates]) {
    if (Object.prototype.hasOwnProperty.call(seam, name)) return seam[name];
  }
  throw new Error(
    `subject-mention-seam missing const export: ${[primary, ...alternates].join(' | ')}`,
  );
}

function entity(id: string, name: string, aliases?: string[]): KnownEntity {
  return {
    id,
    name,
    normalizedName: normalizeAutoEntityName(name),
    ...(aliases !== undefined ? { aliases } : {}),
  };
}

type QueryIndexData = {
  exact: Map<string, string[]>;
  multiWord: KnownEntity[];
  singleWord: KnownEntity[];
  acronyms: KnownEntity[];
  byId: Map<string, KnownEntity>;
};

type QueryResolution = {
  entityId: string | null;
  candidateCount: number;
  spelledOutEntityId?: string;
};

type QueryIndexView = {
  exact: ReadonlyMap<string, readonly string[]>;
  multiWord: readonly KnownEntity[];
  singleWord: readonly KnownEntity[];
  known: { aliases: ReadonlyMap<string, string> };
};

type SeamKnownBundle = {
  entities: readonly KnownEntity[];
  aliases: ReadonlyMap<string, string>;
};

const seamEdgeWeights = requireConst(
  'SUBJECT_MENTION_EDGE_WEIGHTS',
  'MENTION_EDGE_WEIGHTS',
) as Record<string, number>;
const seamActivationWeights = requireConst(
  'SUBJECT_MENTION_ACTIVATION_WEIGHTS',
  'MENTION_ACTIVATION_WEIGHTS',
) as Record<string, number>;
const seamEdgeWeight = requireFn(
  'subjectMentionEdgeWeight',
  'mentionEdgeWeight',
) as unknown as (mentionClass: string) => number;
const seamActivationWeight = requireFn(
  'subjectMentionActivationWeight',
  'mentionActivationWeight',
) as unknown as (mentionClass: string) => number;
const seamIsIncidental = requireFn(
  'isIncidentalMentionClass',
  'isIncidentalMention',
) as unknown as (mentionClass: string) => boolean;
const seamIsNonIncidental = requireFn(
  'isNonIncidentalMentionClass',
  'isNonIncidentalMention',
) as unknown as (mentionClass: string) => boolean;
const seamIsPrimaryOrExplicit = requireFn(
  'isPrimaryOrExplicitMentionClass',
  'isPrimaryOrExplicit',
) as unknown as (mentionClass: string) => boolean;
const seamIsPrimary = requireFn(
  'isPrimaryMentionClass',
  'isPrimaryMention',
) as unknown as (mentionClass: string) => boolean;
const seamIsWriteAcronymSurface = requireFn(
  'isWriteAcronymSurface',
  'looksWriteAcronymSurface',
) as unknown as (displayName: string) => boolean;
const seamIsAcronymNameForm = requireFn(
  'isAcronymNameForm',
  'isAcronymName',
) as unknown as (name: string) => boolean;
const seamIsDemonymSurface = requireFn(
  'isDemonymSurface',
  'isDemonym',
) as unknown as (cleaned: string) => boolean;
const seamResolveUniqueWriteAcronymOwnerId = requireFn(
  'resolveUniqueWriteAcronymOwnerId',
  'findUniqueWriteAcronymOwnerId',
) as unknown as (
  surface: string,
  entities: readonly Pick<KnownEntity, 'id' | 'name'>[],
) => string | undefined;
const seamFindUniqueAcronymOwner = requireFn(
  'findUniqueAcronymOwner',
  'uniqueAcronymOwner',
) as unknown as <T extends { name: string }>(
  surface: string,
  candidates: readonly T[],
) => T | undefined;
const seamFindUniqueAcronymForEntityName = requireFn(
  'findUniqueAcronymForEntityName',
  'findUniqueAcronymForName',
) as unknown as <T extends { name: string }>(
  entityName: string,
  acronymCandidates: readonly T[],
) => T | undefined;
const seamQueryAnchorSurfaces = requireFn(
  'queryAnchorSurfaces',
) as unknown as (query: string) => string[];
const seamBuildQueryEntityIndex = requireFn(
  'buildQueryEntityIndex',
  'buildQueryEntityIndexFromKnown',
  'compileQueryEntityIndex',
) as unknown as (known: SeamKnownBundle) => QueryIndexData;
const seamResolveQuerySurface = requireFn(
  'resolveQuerySurface',
) as unknown as (index: QueryIndexView, surface: string) => QueryResolution;

const MOCA = entity('ent-moca', 'Museum of Crypto Art', ['the Museum', 'MOCA Museum']);
const FED = entity('ent-fed', 'Federal Reserve', ['the Fed']);
const BERLIN = entity('ent-berlin', 'Berlin');
const JAPAN = entity('ent-japan', 'Japan');
const KEYNES_SINGLE = entity('ent-keynes', 'Keynes');
const ALPHA = entity('ent-alpha', 'Alpha Beta Corp');
const ATLANTIC = entity('ent-atlantic', 'Atlantic Bio Center');
const AUTO_MOCA = entity('auto:moca', 'MOCA');
const MIT = entity('ent-mit', 'MIT');

function buildView(
  entities: readonly KnownEntity[],
  aliases: ReadonlyMap<string, string> = new Map(),
): { index: QueryIndexData; view: QueryIndexView } {
  const index = seamBuildQueryEntityIndex({ entities, aliases });
  return {
    index,
    view: {
      exact: index.exact,
      multiWord: index.multiWord,
      singleWord: index.singleWord,
      known: { aliases },
    },
  };
}

function summarizeQueryIndex(index: QueryIndexData): unknown {
  return {
    exact: [...index.exact.entries()].map(([form, ids]) => [form, [...ids]]),
    multiWord: index.multiWord.map((entry) => [entry.id, entry.name]),
    singleWord: index.singleWord.map((entry) => [entry.id, entry.name]),
    acronyms: index.acronyms.map((entry) => [entry.id, entry.name]),
    byIdKeys: [...index.byId.keys()],
    byIdNames: [...index.byId.values()].map((entry) => entry.name),
  };
}

interface EngineQueryIndex extends QueryIndexData {
  known: { entities: KnownEntity[]; aliases: Map<string, string> };
}

interface EngineInternals {
  buildQueryEntityIndex(scopeId: string, fastEvidenceOnly?: boolean): EngineQueryIndex;
  queryAnchorSurfaces(query: string): string[];
  resolveQuerySurface(index: EngineQueryIndex, surface: string): QueryResolution;
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed */
    }
  }
});

function setupEngine(scopeId: string): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const human = generateKeypair(`human:${scopeId}`, 'human');
  engine.registerPrincipal(human);
  engine.createScope({ id: scopeId, name: scopeId, kind: 'team' }, human);
  return { engine, human, scopeId };
}

async function recordEvidence(
  fixture: Fixture,
  evidenceId: string,
  content: string,
): Promise<string> {
  const record = await fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://${evidenceId}`,
      cryptoShred: false,
      recordedAt: NOW,
      retrievedAt: NOW,
    },
    fixture.human,
  );
  return record.id;
}

async function curateEntity(fixture: Fixture, name: string): Promise<void> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, '-');
  const key = name.toLowerCase().replace(/[^a-z0-9]+/gu, '_');
  const bootstrap = await recordEvidence(
    fixture,
    `ev-boot-${slug}`,
    'Ontology bootstrap note recording the scope ontology.',
  );
  await fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      kind: 'entity',
      claimKey: `entity#${key}`,
      content: `${name} is a known entity in this scope.`,
      derivedFrom: [bootstrap],
      entities: [{ name }],
    },
    fixture.human,
  );
}

describe('subject-mention-seam direct contract', () => {
  test('weights, mention-class predicates and acronym/demonym surface classification', () => {
    expect(seamEdgeWeights).toEqual({ primary: 2.2, explicit: 1.6, incidental: 0.6 });
    expect(seamActivationWeights).toEqual({ primary: 1, explicit: 0.8, incidental: 0.4 });

    expect(seamEdgeWeight('primary')).toBe(2.2);
    expect(seamEdgeWeight('explicit')).toBe(1.6);
    expect(seamEdgeWeight('incidental')).toBe(0.6);
    expect(seamEdgeWeight('legacy-unknown')).toBe(0.6);
    expect(seamEdgeWeight('')).toBe(0.6);

    expect(seamActivationWeight('primary')).toBe(1);
    expect(seamActivationWeight('explicit')).toBe(0.8);
    expect(seamActivationWeight('incidental')).toBe(0.4);
    expect(seamActivationWeight('legacy-unknown')).toBe(0.4);
    expect(seamActivationWeight('')).toBe(0.4);

    expect(seamIsIncidental('incidental')).toBe(true);
    expect(seamIsIncidental('primary')).toBe(false);
    expect(seamIsIncidental('explicit')).toBe(false);
    expect(seamIsIncidental('legacy-unknown')).toBe(false);

    expect(seamIsNonIncidental('incidental')).toBe(false);
    expect(seamIsNonIncidental('primary')).toBe(true);
    expect(seamIsNonIncidental('explicit')).toBe(true);
    expect(seamIsNonIncidental('legacy-unknown')).toBe(true);

    expect(seamIsPrimaryOrExplicit('primary')).toBe(true);
    expect(seamIsPrimaryOrExplicit('explicit')).toBe(true);
    expect(seamIsPrimaryOrExplicit('incidental')).toBe(false);
    expect(seamIsPrimaryOrExplicit('legacy-unknown')).toBe(false);

    expect(seamIsPrimary('primary')).toBe(true);
    expect(seamIsPrimary('explicit')).toBe(false);
    expect(seamIsPrimary('incidental')).toBe(false);
    expect(seamIsPrimary('legacy-unknown')).toBe(false);

    for (const surface of ['MOCA', 'MCA', 'A1', 'AB', 'ABCDEFGH', 'A&B']) {
      expect({ surface, writeAcronym: seamIsWriteAcronymSurface(surface) }).toEqual({
        surface,
        writeAcronym: true,
      });
    }
    for (const surface of ['Moca', 'the Fed', 'A', 'ABCDEFGHI', '123', '']) {
      expect({ surface, writeAcronym: seamIsWriteAcronymSurface(surface) }).toEqual({
        surface,
        writeAcronym: false,
      });
    }

    for (const name of ['MOCA', 'M.I.T.', 'A1', 'ABC123', 'A&B']) {
      expect({ name, acronymNameForm: seamIsAcronymNameForm(name) }).toEqual({
        name,
        acronymNameForm: true,
      });
    }
    for (const name of ['Moca', 'the Fed', 'A', 'ABCDEFGHI', '123', '']) {
      expect({ name, acronymNameForm: seamIsAcronymNameForm(name) }).toEqual({
        name,
        acronymNameForm: false,
      });
    }

    for (const cleaned of [
      'Berliner',
      'Japanese',
      'Keynesian',
      'Viennese',
      'Thatcherite',
      'New Yorker',
      'American',
      'German',
    ]) {
      expect({ cleaned, demonym: seamIsDemonymSurface(cleaned) }).toEqual({
        cleaned,
        demonym: true,
      });
    }
    for (const cleaned of ['berliner', 'Zzyzx', '2er', "New Yorker's", '']) {
      expect({ cleaned, demonym: seamIsDemonymSurface(cleaned) }).toEqual({
        cleaned,
        demonym: false,
      });
    }
  });

  test('unique acronym owner matching fails closed and respects write-path multi-word rule', () => {
    const entities = [MOCA, FED, BERLIN, ALPHA, ATLANTIC];
    const snapshot = JSON.stringify(entities);

    expect(seamResolveUniqueWriteAcronymOwnerId('MOCA', entities)).toBe('ent-moca');
    expect(seamResolveUniqueWriteAcronymOwnerId('MCA', entities)).toBe('ent-moca');
    expect(seamResolveUniqueWriteAcronymOwnerId('Fed', [FED])).toBe('ent-fed');
    expect(seamResolveUniqueWriteAcronymOwnerId('ABC', [ALPHA, ATLANTIC])).toBeUndefined();
    expect(seamResolveUniqueWriteAcronymOwnerId('XYZ', entities)).toBeUndefined();

    // The generic matcher accepts a punctuation-separated multi-token name,
    // while the write path requires a literal space in entity.name.
    const dotted = { id: 'ent-dotted', name: 'Museum.of.Crypto.Art' };
    expect(matchesAcronym('MOCA', dotted.name)).toBe(true);
    expect(seamResolveUniqueWriteAcronymOwnerId('MOCA', [dotted])).toBeUndefined();
    expect(seamFindUniqueAcronymOwner('MOCA', [dotted])?.id).toBe('ent-dotted');

    const owner = seamFindUniqueAcronymOwner('MOCA', [FED, MOCA]);
    expect(owner?.id).toBe('ent-moca');
    expect(seamFindUniqueAcronymOwner('ABC', [ALPHA, ATLANTIC])).toBeUndefined();
    expect(seamFindUniqueAcronymOwner('XYZ', [MOCA, FED])).toBeUndefined();

    const acronyms = [
      { id: 'auto:moca', name: 'MOCA' },
      { id: 'auto:mca', name: 'MCA' },
      { id: 'auto:xyz', name: 'XYZ' },
    ];
    const reverse = seamFindUniqueAcronymForEntityName('Museum of Crypto Art', [
      { id: 'auto:xyz', name: 'XYZ' },
      { id: 'auto:moca', name: 'MOCA' },
    ]);
    expect(reverse?.id).toBe('auto:moca');
    expect(seamFindUniqueAcronymForEntityName('Museum of Crypto Art', acronyms)).toBeUndefined();
    expect(
      seamFindUniqueAcronymForEntityName('Museum of Crypto Art', [
        { id: 'auto:xyz', name: 'XYZ' },
      ]),
    ).toBeUndefined();

    expect(JSON.stringify(entities)).toBe(snapshot);
  });

  test('queryAnchorSurfaces keeps exact ordering, connectors, possessives, dedupe and cap', () => {
    const expected = [
      'Museum',
      'Crypto',
      'Art',
      'Berlin',
      'The Museum',
      'The Museum of Crypto',
      'The Museum of Crypto Art',
      'Museum of Crypto',
      'Museum of Crypto Art',
      'Crypto Art',
    ];
    expect(seamQueryAnchorSurfaces('The Museum of Crypto Art in Berlin')).toEqual(expected);
    expect(seamQueryAnchorSurfaces('The Museum of Crypto Art in Berlin')).toEqual(expected);

    expect(seamQueryAnchorSurfaces("Museum's report")).toEqual(['Museum', 'report']);
    expect(seamQueryAnchorSurfaces('Museum museum MUSEUM')).toEqual(['Museum']);
    expect(seamQueryAnchorSurfaces('Bank of America')).toEqual([
      'Bank',
      'America',
      'Bank of America',
    ]);

    const cappedQuery = Array.from(
      { length: 40 },
      (_, index) => `Word${String(index).padStart(2, '0')}`,
    ).join(' ');
    const capped = seamQueryAnchorSurfaces(cappedQuery);
    expect(capped.length).toBe(32);
    expect(capped[0]).toBe('Word00');
    expect(capped[31]).toBe('Word31');
  });

  test('buildQueryEntityIndex partitions forms, aliases, multi/single words and acronyms', () => {
    const aliases = new Map([
      ['big tent', 'ent-moca'],
      ['the museum', 'ent-moca'],
      ['nyc', 'ent-nyc'],
    ]);
    const bundle = [MOCA, FED, BERLIN, JAPAN, KEYNES_SINGLE, ALPHA, ATLANTIC, AUTO_MOCA, MIT];
    const index = seamBuildQueryEntityIndex({ entities: bundle, aliases });

    expect(index.exact.get('museum of crypto art')).toEqual(['ent-moca']);
    expect(index.exact.get('the museum')).toEqual(['ent-moca']);
    expect(index.exact.get('moca museum')).toEqual(['ent-moca']);
    expect(index.exact.get('big tent')).toEqual(['ent-moca']);
    expect(index.exact.get('federal reserve')).toEqual(['ent-fed']);
    expect(index.exact.get('the fed')).toEqual(['ent-fed']);
    expect(index.exact.get('nyc')).toEqual(['ent-nyc']);
    expect(index.exact.get('moca')).toEqual(['auto:moca']);
    expect(index.exact.get('mit')).toEqual(['ent-mit']);

    expect(index.multiWord.map((entry) => entry.id)).toEqual([
      'ent-moca',
      'ent-fed',
      'ent-alpha',
      'ent-atlantic',
    ]);
    expect(index.singleWord.map((entry) => entry.id)).toEqual([
      'ent-berlin',
      'ent-japan',
      'ent-keynes',
      'auto:moca',
      'ent-mit',
    ]);
    expect(index.acronyms.map((entry) => entry.id)).toEqual(['auto:moca', 'ent-mit']);
    expect([...index.byId.keys()]).toEqual(bundle.map((entry) => entry.id));
  });

  test('resolveQuerySurface matches exact, alias-target, automatic spelled-out, acronym, demonym and fail-closed branches', () => {
    const aliases = new Map([['big tent', 'ent-moca']]);
    const { view } = buildView(
      [MOCA, FED, BERLIN, JAPAN, KEYNES_SINGLE, ALPHA, ATLANTIC],
      aliases,
    );

    expect(seamResolveQuerySurface(view, 'Museum of Crypto Art')).toEqual({
      entityId: 'ent-moca',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, "Museum of Crypto Art's")).toEqual({
      entityId: 'ent-moca',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'the Museum')).toEqual({
      entityId: 'ent-moca',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'Big Tent')).toEqual({
      entityId: 'ent-moca',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'MOCA')).toEqual({
      entityId: 'ent-moca',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'MCA')).toEqual({
      entityId: 'ent-moca',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'FED')).toEqual({
      entityId: 'ent-fed',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'moca')).toEqual({
      entityId: null,
      candidateCount: 0,
    });

    expect(seamResolveQuerySurface(view, 'Berliner')).toEqual({
      entityId: 'ent-berlin',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'berliner')).toEqual({
      entityId: null,
      candidateCount: 0,
    });
    expect(seamResolveQuerySurface(view, 'Japanese')).toEqual({
      entityId: 'ent-japan',
      candidateCount: 1,
    });
    expect(seamResolveQuerySurface(view, 'Keynesian')).toEqual({
      entityId: 'ent-keynes',
      candidateCount: 1,
    });

    expect(seamResolveQuerySurface(view, 'ABC')).toEqual({
      entityId: null,
      candidateCount: 2,
    });
    expect(seamResolveQuerySurface(view, 'Zzyzx Holdings')).toEqual({
      entityId: null,
      candidateCount: 0,
    });

    const autoBundle = buildView([MOCA, AUTO_MOCA]);
    expect(seamResolveQuerySurface(autoBundle.view, 'MOCA')).toEqual({
      entityId: 'auto:moca',
      candidateCount: 1,
      spelledOutEntityId: 'ent-moca',
    });

    const twinA = entity('ent-t1', 'Twin Entity');
    const twinB = entity('ent-t2', 'Twin Entity');
    const withTarget = new Map([['twin entity', 'ent-t2']]);
    expect(seamResolveQuerySurface(buildView([twinA, twinB], withTarget).view, 'Twin Entity')).toEqual({
      entityId: 'ent-t2',
      candidateCount: 1,
    });
    const withoutTarget = new Map([['other', 'ent-t2']]);
    expect(
      seamResolveQuerySurface(buildView([twinA, twinB], withoutTarget).view, 'Twin Entity'),
    ).toEqual({
      entityId: null,
      candidateCount: 2,
    });

    const ambiguousDemonym = buildView([
      entity('ent-japan', 'Japan'),
      entity('ent-japana', 'Japana'),
    ]);
    expect(seamResolveQuerySurface(ambiguousDemonym.view, 'Japanese')).toEqual({
      entityId: null,
      candidateCount: 2,
    });
  });

  test('query index and candidate slices keep the 600/400 bounds without leaking later candidates', () => {
    const manyMulti = Array.from({ length: 405 }, (_, index) =>
      entity(`ent-item-${index}`, `Item ${String(index).padStart(3, '0')} Name`),
    );
    const unique = entity('ent-zz', 'Zeta Zulu');
    const resolveAt = (position: number): QueryResolution => {
      const entities = [
        ...manyMulti.slice(0, position),
        unique,
        ...manyMulti.slice(position),
      ];
      const { view } = buildView(entities);
      return seamResolveQuerySurface(view, 'ZZ');
    };
    expect(resolveAt(399)).toEqual({ entityId: 'ent-zz', candidateCount: 1 });
    expect(resolveAt(400)).toEqual({ entityId: null, candidateCount: 0 });

    const multiCap = Array.from({ length: 605 }, (_, index) =>
      entity(`ent-multi-${index}`, `Multi ${String(index).padStart(3, '0')} Name`),
    );
    const singleCap = Array.from({ length: 605 }, (_, index) =>
      entity(`ent-single-${index}`, `CODE${String(index).padStart(3, '0')}`),
    );
    const capped = seamBuildQueryEntityIndex({
      entities: [...multiCap, ...singleCap],
      aliases: new Map(),
    });
    expect(capped.multiWord.length).toBe(600);
    expect(capped.multiWord[0]?.id).toBe('ent-multi-0');
    expect(capped.multiWord[599]?.id).toBe('ent-multi-599');
    expect(capped.multiWord.some((entry) => entry.id === 'ent-multi-600')).toBe(false);
    expect(capped.singleWord.length).toBe(600);
    expect(capped.singleWord[0]?.id).toBe('ent-single-0');
    expect(capped.singleWord[599]?.id).toBe('ent-single-599');
    expect(capped.acronyms.length).toBe(600);
    expect(capped.acronyms[0]?.id).toBe('ent-single-0');
    expect(capped.acronyms[599]?.id).toBe('ent-single-599');
  });
});

describe('subject-mention seam through CortexEngine', () => {
  test('write-path subject mentions agree with seam acronym classification and unique-owner resolution', async () => {
    const fixture = setupEngine('scope:p113-21-write');
    await recordEvidence(fixture, 'ev-write-parity', 'Bootstrap passage for write mention parity.');

    const known: KnownEntity[] = [
      {
        id: 'ent_moca',
        name: 'Museum of Crypto Art',
        normalizedName: normalizeAutoEntityName('Museum of Crypto Art'),
        aliases: ['the Museum'],
      },
      { id: 'ent_berlin', name: 'Berlin', normalizedName: 'berlin' },
    ];
    const content =
      'MOCA was founded by Alice Weber in 2020. The Museum of Crypto Art opened a Berlin gallery with Berliner curators.';
    const written = fixture.engine.compileAndStoreSubjectMentions(
      fixture.scopeId,
      'ev-write-parity',
      content,
      known,
      new Map<string, string>(),
      NOW,
      new Set(['museum of crypto art', 'berlin']),
    );
    expect(written).toBeGreaterThan(0);
    const rows = fixture.engine.enrichmentStore.listSubjectMentionsByEvidence(
      fixture.scopeId,
      ['ev-write-parity'],
    );
    const mocaRow = rows.find((row) => row.surface === 'MOCA');
    expect(mocaRow).toBeDefined();
    expect(seamIsWriteAcronymSurface('MOCA')).toBe(true);
    expect(seamResolveUniqueWriteAcronymOwnerId('MOCA', known)).toBe('ent_moca');
    expect(mocaRow?.entityId).toBe('ent_moca');
    expect(mocaRow?.mentionClass).toBe('primary');
    expect(seamIsPrimary(mocaRow?.mentionClass ?? '')).toBe(true);

    const ambiguousKnown: KnownEntity[] = [
      { id: 'ent_alpha', name: 'Alpha Beta Corp', normalizedName: 'alpha beta corp' },
      { id: 'ent_atlantic', name: 'Atlantic Bio Center', normalizedName: 'atlantic bio center' },
    ];
    await recordEvidence(
      fixture,
      'ev-write-ambiguous',
      'Bootstrap passage for ambiguous acronym parity.',
    );
    fixture.engine.compileAndStoreSubjectMentions(
      fixture.scopeId,
      'ev-write-ambiguous',
      'ABC reported record growth. Alpha Beta Corp and Atlantic Bio Center responded.',
      ambiguousKnown,
      new Map<string, string>(),
      NOW,
      new Set(['alpha beta corp', 'atlantic bio center']),
    );
    const ambiguousRows = fixture.engine.enrichmentStore.listSubjectMentionsByEvidence(
      fixture.scopeId,
      ['ev-write-ambiguous'],
    );
    const abcRow = ambiguousRows.find((row) => row.surface === 'ABC');
    expect(seamIsWriteAcronymSurface('ABC')).toBe(true);
    expect(seamResolveUniqueWriteAcronymOwnerId('ABC', ambiguousKnown)).toBeUndefined();
    expect(abcRow?.entityId).toBe('auto:abc');
  }, 30_000);

  test('query-side acronym and demonym canonicalisation matches the seam with exact parity', async () => {
    const fixture = setupEngine('scope:p113-21-query');
    await curateEntity(fixture, 'Museum of Crypto Art');
    await curateEntity(fixture, 'Berlin');
    await curateEntity(fixture, 'Japan');

    const hiddenMoca = await recordEvidence(
      fixture,
      'ev-moca-hidden',
      'The Museum of Crypto Art opened a gallery in Berlin with Berliner curators.',
    );
    const hiddenBerlin = await recordEvidence(
      fixture,
      'ev-berlin-hidden',
      'Berlin hosts an annual archive fair for Japanese collectors.',
    );
    for (let index = 0; index < 7; index += 1) {
      await recordEvidence(
        fixture,
        `ev-filler-${index}`,
        `Routine facilities notice ${index} about the cafeteria menu and parking permits.`,
      );
    }

    const entityRows = fixture.engine.db
      .prepare('SELECT id, name FROM entities WHERE scope_id = ?')
      .all<{ id: string; name: string }>(fixture.scopeId);
    const idByName = new Map(
      entityRows.map((row) => [normalizeAutoEntityName(row.name), row.id] as const),
    );
    const mocaId = idByName.get('museum of crypto art');
    const berlinId = idByName.get('berlin');
    const japanId = idByName.get('japan');
    expect(mocaId).toBeDefined();
    expect(berlinId).toBeDefined();
    expect(japanId).toBeDefined();
    if (mocaId === undefined || berlinId === undefined || japanId === undefined) {
      throw new Error('expected curated entity ids');
    }

    const internals = fixture.engine as unknown as EngineInternals;
    const engineIndex = internals.buildQueryEntityIndex(fixture.scopeId, false);
    const seamIndex = seamBuildQueryEntityIndex({
      entities: engineIndex.known.entities,
      aliases: engineIndex.known.aliases,
    });
    expect(summarizeQueryIndex(seamIndex)).toEqual(summarizeQueryIndex(engineIndex));
    const seamView: QueryIndexView = {
      exact: seamIndex.exact,
      multiWord: seamIndex.multiWord,
      singleWord: seamIndex.singleWord,
      known: { aliases: engineIndex.known.aliases },
    };

    const expectedAnchors = [
      'Museum',
      'Crypto',
      'Art',
      'Berlin',
      'The Museum',
      'The Museum of Crypto',
      'The Museum of Crypto Art',
      'Museum of Crypto',
      'Museum of Crypto Art',
      'Crypto Art',
    ];
    const anchorQuery = 'The Museum of Crypto Art in Berlin';
    expect(seamQueryAnchorSurfaces(anchorQuery)).toEqual(expectedAnchors);
    expect(internals.queryAnchorSurfaces(anchorQuery)).toEqual(expectedAnchors);
    for (const query of [
      'MOCA and the Berliner archive',
      'Who founded the Museum of Crypto Art?',
      'Japanese collectors in Berlin',
    ]) {
      expect({ query, anchors: seamQueryAnchorSurfaces(query) }).toEqual({
        query,
        anchors: internals.queryAnchorSurfaces(query),
      });
    }

    const surfaces = [
      'Museum of Crypto Art',
      "Museum of Crypto Art's",
      'Berlin',
      'Berliner',
      'berliner',
      'Japanese',
      'japanese',
      'MOCA',
      'moca',
      'the Museum',
      'Zzyzx',
      '',
    ];
    for (const surface of surfaces) {
      const engineResolution = internals.resolveQuerySurface(engineIndex, surface);
      const seamResolution = seamResolveQuerySurface(seamView, surface);
      expect({ surface, resolution: seamResolution }).toEqual({
        surface,
        resolution: engineResolution,
      });
      expect(seamResolveQuerySurface(engineIndex, surface)).toEqual(engineResolution);
    }

    expect(internals.resolveQuerySurface(engineIndex, 'MOCA')).toEqual({
      entityId: mocaId,
      candidateCount: 1,
    });
    expect(internals.resolveQuerySurface(engineIndex, 'Berliner')).toEqual({
      entityId: berlinId,
      candidateCount: 1,
    });
    expect(internals.resolveQuerySurface(engineIndex, 'Japanese')).toEqual({
      entityId: japanId,
      candidateCount: 1,
    });
    expect(internals.resolveQuerySurface(engineIndex, "Museum of Crypto Art's")).toEqual({
      entityId: mocaId,
      candidateCount: 1,
    });
    expect(internals.resolveQuerySurface(engineIndex, 'moca')).toEqual({
      entityId: null,
      candidateCount: 0,
    });
    expect(internals.resolveQuerySurface(engineIndex, 'berliner')).toEqual({
      entityId: null,
      candidateCount: 0,
    });

    const recallMoca = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: 'MOCA',
      k: 5,
    });
    expect(recallMoca.status).toBe('ok');
    expect(recallMoca.items.some((item) => item.id === hiddenMoca)).toBe(true);
    expect(recallMoca.stats.traversal?.subjectMentionsUsed ?? 0).toBeGreaterThan(0);

    const recallBerliner = await fixture.engine.recall({
      scopeId: fixture.scopeId,
      query: 'Berliner',
      k: 5,
    });
    expect(recallBerliner.status).toBe('ok');
    expect(recallBerliner.items.some((item) => item.id === hiddenBerlin)).toBe(true);
    expect(recallBerliner.stats.traversal?.subjectMentionsUsed ?? 0).toBeGreaterThan(0);
  }, 30_000);
});

describe('subject-mention seam internal visibility', () => {
  test('seam stays unexported from packages/core/src/index.ts', () => {
    const seamRuntimeExports = [
      'subjectMentionEdgeWeight',
      'subjectMentionActivationWeight',
      'isIncidentalMentionClass',
      'isNonIncidentalMentionClass',
      'isPrimaryOrExplicitMentionClass',
      'isPrimaryMentionClass',
      'isWriteAcronymSurface',
      'isAcronymNameForm',
      'isDemonymSurface',
      'resolveUniqueWriteAcronymOwnerId',
      'findUniqueAcronymOwner',
      'findUniqueAcronymForEntityName',
      'queryAnchorSurfaces',
      'buildQueryEntityIndex',
      'resolveQuerySurface',
    ];
    const publicKeys = new Set(Object.keys(publicSurface));
    for (const name of seamRuntimeExports) {
      expect(publicKeys.has(name)).toBe(false);
    }
    const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(indexSource.includes('subject-mention-seam')).toBe(false);
    expect(indexSource.includes('./internal/')).toBe(false);
  });
});
