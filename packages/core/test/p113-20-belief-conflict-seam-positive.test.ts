/**
 * Wave 113 p113-20 positive control — internal belief conflict seam.
 *
 * Directly exercises packages/core/src/internal/belief-conflict-seam.ts and
 * proves CortexEngine.assertBelief() preserves the same policy: same-author
 * idempotent adds collapse onto one memory unit, overlapping `add` assertions
 * contest each other, adjacent half-open windows `[T1,T2)` / `[T2,+Inf)` do
 * not contest an `add`, and `supersede` still targets an active belief whose
 * `invalidAt` equals the replacement's `validAt`.
 */
import { afterEach, describe, expect, test } from 'bun:test';

import { isNearDuplicateParaphrase } from '../src/conflict-paraphrase.ts';
import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from '../src/index.ts';
import * as seamModule from '../src/internal/belief-conflict-seam.ts';

const DAY = 86_400_000;
const T1 = Date.UTC(2026, 0, 5, 9, 0, 0);
const T2 = Date.UTC(2026, 1, 2, 9, 0, 0);
const T3 = T2 + DAY;
const T4 = T3 + DAY;

const CREGO_FULL =
  'A.L. Crego has been using loops to represent mental images in GIF format since 2014.';
const CREGO_PARAPHRASE =
  'A.L. Crego has been using loops in GIF format since 2014.';

interface SeamCandidate {
  id: string;
  authorPrincipalId: string;
  content: string;
  normalizedContent: string;
}

interface SeamBelief {
  id: string;
  authorPrincipalId: string;
  content: string;
  normalizedContent: string;
  validAt?: number | null;
  invalidAt?: number | null;
  recordedAt: number;
  seq: number;
}

interface ContractSeamApi {
  isBeliefIdempotencyLookupEligible?: (
    operation: string,
    pinnedBeliefId: string | undefined,
  ) => boolean;
  selectIdempotentBeliefTarget?: <T extends SeamCandidate>(
    candidates: readonly T[],
    principalId: string,
    content: string,
    normalizedContent: string,
  ) => T | undefined;
  appendIdempotentTargetToGroup?: <T extends SeamCandidate>(
    claimGroup: readonly T[],
    idempotentTarget: T | undefined,
  ) => T[];
  partitionBeliefConflicts?: <T extends SeamBelief>(input: {
    existingGroup: readonly T[];
    operation: string;
    normalizedContent: string;
    idempotentTarget?: T;
    validAt?: number;
    invalidAt?: number;
  }) => { sameContent: T[]; conflicts: T[] };
  resolveBeliefConflictAction?: <T extends SeamBelief>(input: {
    operation: string;
    conflicts: readonly T[];
    newValidAt: number;
  }) => {
    kind: string;
    supersedeTarget?: T;
    contested: boolean;
    error: null | { code: string; message: string };
  };
  validateSupersedeNotLater?: (
    target: SeamBelief,
    newValidAt: number,
  ) => { code: string; message: string } | null;
  selectSupersedeTarget?: <T extends SeamBelief>(
    conflicts: readonly T[],
  ) => T | undefined;
}

interface ProposalSeamApi {
  findIdempotentBeliefTarget?: <T extends SeamCandidate>(
    candidates: readonly T[],
    input: {
      principalId: string;
      normalizedContent: string;
      content: string;
      isParaphrase?: (left: string, right: string) => boolean;
    },
  ) => T | undefined;
  filterConflictingBeliefs?: <T extends SeamBelief>(
    beliefs: readonly T[],
    input: {
      operation: string;
      normalizedContent: string;
      idempotentTargetId?: string;
      assertionStart: number;
      assertionEnd: number;
    },
  ) => T[];
  validateSupersedeTarget?: <T extends SeamBelief>(input: {
    conflicts: readonly T[];
    newValidAt: number;
  }) =>
    | { ok: true; target: T }
    | { ok: false; code: 'supersede.no_target' }
    | { ok: false; code: 'supersede.not_later'; target: T };
}

type SeamApi = ContractSeamApi & ProposalSeamApi;

const api = seamModule as unknown as SeamApi;

const hasContractApi =
  typeof api.isBeliefIdempotencyLookupEligible === 'function' &&
  typeof api.selectIdempotentBeliefTarget === 'function' &&
  typeof api.appendIdempotentTargetToGroup === 'function' &&
  typeof api.partitionBeliefConflicts === 'function' &&
  typeof api.resolveBeliefConflictAction === 'function' &&
  typeof api.validateSupersedeNotLater === 'function' &&
  typeof api.selectSupersedeTarget === 'function';

const hasProposalApi =
  typeof api.findIdempotentBeliefTarget === 'function' &&
  typeof api.filterConflictingBeliefs === 'function' &&
  typeof api.validateSupersedeTarget === 'function' &&
  typeof api.selectSupersedeTarget === 'function';

function selectIdempotentTarget<T extends SeamCandidate>(
  candidates: readonly T[],
  principalId: string,
  content: string,
  normalizedContent: string,
): T | undefined {
  if (hasContractApi && api.selectIdempotentBeliefTarget !== undefined) {
    return api.selectIdempotentBeliefTarget(
      candidates,
      principalId,
      content,
      normalizedContent,
    );
  }
  if (hasProposalApi && api.findIdempotentBeliefTarget !== undefined) {
    return api.findIdempotentBeliefTarget(candidates, {
      principalId,
      normalizedContent,
      content,
      isParaphrase: isNearDuplicateParaphrase,
    });
  }
  throw new Error('belief-conflict-seam exposes neither idempotency lookup API');
}

function appendTarget<T extends SeamCandidate>(
  claimGroup: readonly T[],
  idempotentTarget: T | undefined,
): T[] {
  if (hasContractApi && api.appendIdempotentTargetToGroup !== undefined) {
    return api.appendIdempotentTargetToGroup(claimGroup, idempotentTarget);
  }
  if (idempotentTarget === undefined) return [...claimGroup];
  if (claimGroup.some((belief) => belief.id === idempotentTarget.id)) {
    return [...claimGroup];
  }
  return [...claimGroup, idempotentTarget];
}

function partitionConflicts<T extends SeamBelief>(input: {
  existingGroup: readonly T[];
  operation: string;
  normalizedContent: string;
  idempotentTarget?: T;
  validAt?: number;
  invalidAt?: number;
}): { sameContent: T[]; conflicts: T[] } {
  if (hasContractApi && api.partitionBeliefConflicts !== undefined) {
    return api.partitionBeliefConflicts(input);
  }
  if (hasProposalApi && api.filterConflictingBeliefs !== undefined) {
    const conflicts = api.filterConflictingBeliefs(input.existingGroup, {
      operation: input.operation,
      normalizedContent: input.normalizedContent,
      ...(input.idempotentTarget !== undefined
        ? { idempotentTargetId: input.idempotentTarget.id }
        : {}),
      assertionStart: input.validAt ?? Number.NEGATIVE_INFINITY,
      assertionEnd: input.invalidAt ?? Number.POSITIVE_INFINITY,
    });
    const sameContent = input.existingGroup.filter(
      (belief) =>
        belief.normalizedContent === input.normalizedContent ||
        (input.idempotentTarget !== undefined &&
          belief.id === input.idempotentTarget.id),
    );
    return { sameContent, conflicts };
  }
  throw new Error('belief-conflict-seam exposes neither conflict partitioning API');
}

interface NormalizedAction<T> {
  kind: string;
  target?: T;
  contested: boolean;
  errorCode?: string;
  errorMessage?: string;
}

function resolveAction<T extends SeamBelief>(
  operation: string,
  conflicts: readonly T[],
  newValidAt: number,
): NormalizedAction<T> {
  if (hasContractApi && api.resolveBeliefConflictAction !== undefined) {
    const action = api.resolveBeliefConflictAction({
      operation,
      conflicts,
      newValidAt,
    });
    return {
      kind: action.kind,
      ...(action.supersedeTarget !== undefined
        ? { target: action.supersedeTarget }
        : {}),
      contested: action.contested,
      ...(action.error !== null
        ? {
            errorCode: action.error.code,
            errorMessage: action.error.message,
          }
        : {}),
    };
  }
  if (operation === 'supersede') {
    if (hasProposalApi && api.validateSupersedeTarget !== undefined) {
      const decision = api.validateSupersedeTarget({ conflicts, newValidAt });
      if (decision.ok) {
        return { kind: 'supersede', target: decision.target, contested: false };
      }
      if (decision.code === 'supersede.no_target') {
        return {
          kind: 'error',
          contested: false,
          errorCode: 'supersede.no_target',
          errorMessage: 'no conflicting active belief to supersede',
        };
      }
      return {
        kind: 'error',
        target: decision.target,
        contested: false,
        errorCode: 'supersede.not_later',
        errorMessage: 'supersede validAt must be later than target',
      };
    }
  }
  if (operation === 'contest') {
    return { kind: 'contest', contested: true };
  }
  return conflicts.length > 0
    ? { kind: 'contest', contested: true }
    : { kind: 'none', contested: false };
}

function validateNotLater<T extends SeamBelief>(
  target: T,
  newValidAt: number,
): { code: string; message: string } | null {
  if (hasContractApi && api.validateSupersedeNotLater !== undefined) {
    return api.validateSupersedeNotLater(target, newValidAt);
  }
  if (hasProposalApi && api.validateSupersedeTarget !== undefined) {
    const decision = api.validateSupersedeTarget({
      conflicts: [target],
      newValidAt,
    });
    if (decision.ok) return null;
    if (decision.code === 'supersede.no_target') {
      throw new Error('single-target validation returned supersede.no_target');
    }
    return {
      code: decision.code,
      message: 'supersede validAt must be later than target',
    };
  }
  throw new Error('belief-conflict-seam exposes neither supersede validation API');
}

function selectSupersedeCandidate<T extends SeamBelief>(
  conflicts: readonly T[],
): T | undefined {
  if (api.selectSupersedeTarget === undefined) {
    throw new Error('belief-conflict-seam does not export selectSupersedeTarget');
  }
  return api.selectSupersedeTarget(conflicts);
}

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      // already closed
    }
  }
});

interface EngineFixture {
  engine: CortexEngine;
  alice: PrincipalKeypair;
  bob: PrincipalKeypair;
  scopeId: string;
  clock: { value: number };
}

function setup(scopeName: string): EngineFixture {
  const clock = { value: T1 };
  const engine = new CortexEngine({ now: () => clock.value });
  engines.push(engine);
  const alice = generateKeypair('human:p113-20-alice', 'human');
  const bob = generateKeypair('human:p113-20-bob', 'human');
  engine.registerPrincipal(alice);
  engine.registerPrincipal(bob);
  const scope = engine.createScope({ name: scopeName, kind: 'private' }, alice);
  return { engine, alice, bob, scopeId: scope.id, clock };
}

describe('belief-conflict-seam direct contract', () => {
  test('exposes the seam API and gates idempotent lookup eligibility', () => {
    expect(hasContractApi || hasProposalApi).toBe(true);
    if (hasContractApi && api.isBeliefIdempotencyLookupEligible !== undefined) {
      expect(api.isBeliefIdempotencyLookupEligible('add', undefined)).toBe(true);
      expect(api.isBeliefIdempotencyLookupEligible('add', 'bl_pinned')).toBe(false);
      expect(api.isBeliefIdempotencyLookupEligible('contest', undefined)).toBe(false);
      expect(api.isBeliefIdempotencyLookupEligible('supersede', undefined)).toBe(false);
      expect(api.isBeliefIdempotencyLookupEligible('corroborate', undefined)).toBe(false);
    }
  });

  test('selectIdempotentBeliefTarget picks same-author exact match before paraphrase and ignores other authors', () => {
    const candidates: SeamCandidate[] = [
      {
        id: 'other-author-exact',
        authorPrincipalId: 'agent:other',
        content: CREGO_FULL,
        normalizedContent: 'shared normal form',
      },
      {
        id: 'same-author-paraphrase',
        authorPrincipalId: 'agent:alice',
        content: CREGO_FULL,
        normalizedContent: 'paraphrase normal form',
      },
      {
        id: 'same-author-exact',
        authorPrincipalId: 'agent:alice',
        content: 'A different exact row for the same normal form.',
        normalizedContent: 'shared normal form',
      },
    ];
    const snapshot = candidates.map((candidate) => ({ ...candidate }));

    const exact = selectIdempotentTarget(
      candidates,
      'agent:alice',
      CREGO_PARAPHRASE,
      'shared normal form',
    );
    expect(exact).toBe(candidates[2]);
    expect(exact?.id).toBe('same-author-exact');

    const paraphrase = selectIdempotentTarget(
      candidates,
      'agent:alice',
      CREGO_PARAPHRASE,
      'fresh normal form',
    );
    expect(paraphrase).toBe(candidates[1]);
    expect(paraphrase?.id).toBe('same-author-paraphrase');

    const otherAuthor = selectIdempotentTarget(
      candidates,
      'agent:bob',
      CREGO_PARAPHRASE,
      'shared normal form',
    );
    expect(otherAuthor).toBeUndefined();

    expect(
      selectIdempotentTarget(
        candidates,
        'agent:alice',
        'An unrelated sentence about quarterly revenue.',
        'fresh normal form',
      ),
    ).toBeUndefined();
    expect(candidates).toEqual(snapshot);
  });

  test('appendIdempotentTargetToGroup appends once by id without mutating the claim group', () => {
    const rows: SeamBelief[] = [
      {
        id: 'claim-a',
        authorPrincipalId: 'agent:alice',
        content: 'Claim A',
        normalizedContent: 'claim a',
        recordedAt: T1,
        seq: 1,
      },
      {
        id: 'claim-b',
        authorPrincipalId: 'agent:alice',
        content: 'Claim B',
        normalizedContent: 'claim b',
        recordedAt: T1,
        seq: 2,
      },
    ];
    const target: SeamBelief = {
      id: 'target-c',
      authorPrincipalId: 'agent:alice',
      content: 'Claim C',
      normalizedContent: 'claim c',
      recordedAt: T1,
      seq: 3,
    };
    const snapshot = rows.map((row) => ({ ...row }));

    const appended = appendTarget(rows, target);
    expect(appended.map((row) => row.id)).toEqual(['claim-a', 'claim-b', 'target-c']);
    expect(appended[0]).toBe(rows[0]);
    expect(appended[2]).toBe(target);

    const alreadyPresent = appendTarget(rows, rows[1]);
    expect(alreadyPresent.map((row) => row.id)).toEqual(['claim-a', 'claim-b']);
    expect(alreadyPresent[1]).toBe(rows[1]);

    const noTarget = appendTarget(rows, undefined);
    expect(noTarget.map((row) => row.id)).toEqual(['claim-a', 'claim-b']);
    expect(rows).toEqual(snapshot);
  });

  test('partitionBeliefConflicts separates same-content/idempotent rows and applies half-open overlap only outside supersede', () => {
    const idempotentTarget: SeamBelief = {
      id: 'idempotent-target',
      authorPrincipalId: 'agent:alice',
      content: 'New value paraphrased',
      normalizedContent: 'different value',
      validAt: T2,
      invalidAt: T4,
      recordedAt: T1,
      seq: 3,
    };
    const rows: SeamBelief[] = [
      {
        id: 'same-value-alice',
        authorPrincipalId: 'agent:alice',
        content: 'New value',
        normalizedContent: 'new value',
        validAt: T2,
        invalidAt: T4,
        recordedAt: T1,
        seq: 1,
      },
      {
        id: 'same-value-bob',
        authorPrincipalId: 'agent:bob',
        content: 'New value',
        normalizedContent: 'new value',
        validAt: T2,
        invalidAt: T4,
        recordedAt: T1,
        seq: 2,
      },
      idempotentTarget,
      {
        id: 'overlap',
        authorPrincipalId: 'agent:bob',
        content: 'Other value one',
        normalizedContent: 'other value one',
        validAt: T2,
        invalidAt: T3,
        recordedAt: T1,
        seq: 4,
      },
      {
        id: 'adjacent-before',
        authorPrincipalId: 'agent:bob',
        content: 'Other value two',
        normalizedContent: 'other value two',
        validAt: T1,
        invalidAt: T2,
        recordedAt: T1,
        seq: 5,
      },
      {
        id: 'adjacent-after',
        authorPrincipalId: 'agent:bob',
        content: 'Other value three',
        normalizedContent: 'other value three',
        validAt: T4,
        recordedAt: T1,
        seq: 6,
      },
      {
        id: 'recorded-fallback',
        authorPrincipalId: 'agent:bob',
        content: 'Other value four',
        normalizedContent: 'other value four',
        recordedAt: T3,
        seq: 7,
      },
      {
        id: 'nullable-recorded-fallback',
        authorPrincipalId: 'agent:bob',
        content: 'Other value five',
        normalizedContent: 'other value five',
        validAt: null,
        invalidAt: null,
        recordedAt: T3,
        seq: 8,
      },
    ];
    const snapshot = rows.map((row) => ({ ...row }));
    const base = {
      existingGroup: rows,
      normalizedContent: 'new value',
      idempotentTarget,
      validAt: T2,
      invalidAt: T4,
    };

    const add = partitionConflicts({ ...base, operation: 'add' });
    expect(add.sameContent.map((row) => row.id)).toEqual([
      'same-value-alice',
      'same-value-bob',
      'idempotent-target',
    ]);
    expect(add.sameContent[0]).toBe(rows[0]);
    expect(add.sameContent[2]).toBe(idempotentTarget);
    expect(add.conflicts.map((row) => row.id)).toEqual([
      'overlap',
      'recorded-fallback',
      'nullable-recorded-fallback',
    ]);
    expect(add.conflicts[0]).toBe(rows[3]);
    expect(add.conflicts[1]).toBe(rows[6]);

    const contest = partitionConflicts({ ...base, operation: 'contest' });
    expect(contest.conflicts.map((row) => row.id)).toEqual([
      'overlap',
      'recorded-fallback',
      'nullable-recorded-fallback',
    ]);

    // [T1,T2) existing vs [T2,+Inf) assertion: touching half-open windows do
    // not conflict for add.
    const adjacentAdd = partitionConflicts({
      existingGroup: rows,
      operation: 'add',
      normalizedContent: 'new value',
      idempotentTarget,
      validAt: T2,
    });
    expect(adjacentAdd.conflicts.map((row) => row.id)).toEqual([
      'overlap',
      'adjacent-after',
      'recorded-fallback',
      'nullable-recorded-fallback',
    ]);
    expect(adjacentAdd.conflicts.some((row) => row.id === 'adjacent-before')).toBe(false);

    // Unbounded assertion windows conflict with every different-content row.
    const unbounded = partitionConflicts({
      existingGroup: rows,
      operation: 'add',
      normalizedContent: 'new value',
      idempotentTarget,
    });
    expect(unbounded.conflicts.map((row) => row.id)).toEqual([
      'overlap',
      'adjacent-before',
      'adjacent-after',
      'recorded-fallback',
      'nullable-recorded-fallback',
    ]);

    // supersede bypasses temporal filtering, so adjacent/non-overlapping rows
    // remain eligible targets while same-content/idempotent rows stay out.
    const supersede = partitionConflicts({ ...base, operation: 'supersede' });
    expect(supersede.conflicts.map((row) => row.id)).toEqual([
      'overlap',
      'adjacent-before',
      'adjacent-after',
      'recorded-fallback',
      'nullable-recorded-fallback',
    ]);
    expect(rows).toEqual(snapshot);
  });

  test('selectSupersedeTarget picks newest validAt/recordedAt then highest seq without mutating input', () => {
    const conflicts: SeamBelief[] = [
      {
        id: 'zero-valid-higher-recorded',
        authorPrincipalId: 'agent:alice',
        content: 'Zero',
        normalizedContent: 'zero',
        validAt: 0,
        recordedAt: T4,
        seq: 200,
      },
      {
        id: 'older-valid-higher-recorded',
        authorPrincipalId: 'agent:alice',
        content: 'Older',
        normalizedContent: 'older',
        validAt: T1,
        recordedAt: T4,
        seq: 99,
      },
      {
        id: 'tie-recorded-lower-seq',
        authorPrincipalId: 'agent:alice',
        content: 'Tie lower',
        normalizedContent: 'tie lower',
        recordedAt: T3,
        seq: 2,
      },
      {
        id: 'tie-valid-higher-seq',
        authorPrincipalId: 'agent:alice',
        content: 'Tie higher',
        normalizedContent: 'tie higher',
        validAt: T3,
        recordedAt: T1,
        seq: 10,
      },
      {
        id: 'newer-recorded',
        authorPrincipalId: 'agent:alice',
        content: 'Newer',
        normalizedContent: 'newer',
        validAt: T2,
        recordedAt: T4,
        seq: 50,
      },
    ];
    const snapshot = conflicts.map((conflict) => ({ ...conflict }));

    const selected = selectSupersedeCandidate(conflicts);
    expect(selected).toBe(conflicts[3]);
    expect(selected?.id).toBe('tie-valid-higher-seq');
    expect(conflicts).toEqual(snapshot);
    expect(selectSupersedeCandidate([])).toBeUndefined();
  });

  test('validateSupersedeNotLater rejects equality and uses validAt=0 authoritatively', () => {
    const ranked = {
      id: 'ranked',
      authorPrincipalId: 'agent:alice',
      content: 'Ranked',
      normalizedContent: 'ranked',
      validAt: T2,
      recordedAt: T1,
      seq: 1,
    };
    expect(validateNotLater(ranked, T2)).toEqual({
      code: 'supersede.not_later',
      message: 'supersede validAt must be later than target',
    });
    expect(validateNotLater(ranked, T1)).toEqual({
      code: 'supersede.not_later',
      message: 'supersede validAt must be later than target',
    });
    expect(validateNotLater(ranked, T3)).toBeNull();

    const zeroValid = {
      id: 'zero-valid',
      authorPrincipalId: 'agent:alice',
      content: 'Zero valid',
      normalizedContent: 'zero valid',
      validAt: 0,
      recordedAt: T1,
      seq: 2,
    };
    expect(validateNotLater(zeroValid, 0)).toEqual({
      code: 'supersede.not_later',
      message: 'supersede validAt must be later than target',
    });
    expect(validateNotLater(zeroValid, 1)).toBeNull();

    const recordedOnly = {
      id: 'recorded-only',
      authorPrincipalId: 'agent:alice',
      content: 'Recorded only',
      normalizedContent: 'recorded only',
      recordedAt: T2,
      seq: 3,
    };
    expect(validateNotLater(recordedOnly, T2)).toEqual({
      code: 'supersede.not_later',
      message: 'supersede validAt must be later than target',
    });
    expect(validateNotLater(recordedOnly, T2 + 1)).toBeNull();
  });

  test('resolveBeliefConflictAction preserves supersede/contest/none decisions and exact error strings', () => {
    const adjacentOld: SeamBelief = {
      id: 'adjacent-old',
      authorPrincipalId: 'agent:alice',
      content: 'Old value',
      normalizedContent: 'old value',
      validAt: T1,
      invalidAt: T2,
      recordedAt: T1,
      seq: 1,
    };
    const newContent = 'New value';

    const adjacentPartition = partitionConflicts({
      existingGroup: [adjacentOld],
      operation: 'add',
      normalizedContent: newContent,
      validAt: T2,
    });
    expect(adjacentPartition.conflicts).toEqual([]);
    const adjacentAdd = resolveAction('add', adjacentPartition.conflicts, T2);
    expect(adjacentAdd.kind).toBe('none');
    expect(adjacentAdd.contested).toBe(false);
    expect(adjacentAdd.target).toBeUndefined();

    const overlapRow: SeamBelief = {
      id: 'overlap-row',
      authorPrincipalId: 'agent:bob',
      content: 'Other value',
      normalizedContent: 'other value',
      validAt: T1,
      invalidAt: T3,
      recordedAt: T1,
      seq: 2,
    };
    const overlappingPartition = partitionConflicts({
      existingGroup: [overlapRow],
      operation: 'add',
      normalizedContent: newContent,
      validAt: T2,
    });
    expect(overlappingPartition.conflicts.map((row) => row.id)).toEqual(['overlap-row']);
    const overlappingAdd = resolveAction(
      'add',
      overlappingPartition.conflicts,
      T2,
    );
    expect(overlappingAdd.kind).toBe('contest');
    expect(overlappingAdd.contested).toBe(true);
    expect(overlappingAdd.target).toBeUndefined();

    const explicitContest = resolveAction('contest', [], T2);
    expect(explicitContest.kind).toBe('contest');
    expect(explicitContest.contested).toBe(true);

    const supersedePartition = partitionConflicts({
      existingGroup: [adjacentOld],
      operation: 'supersede',
      normalizedContent: newContent,
      validAt: T2,
    });
    expect(supersedePartition.conflicts.map((row) => row.id)).toEqual([
      'adjacent-old',
    ]);
    const adjacentSupersede = resolveAction(
      'supersede',
      supersedePartition.conflicts,
      T2,
    );
    expect(adjacentSupersede.kind).toBe('supersede');
    expect(adjacentSupersede.contested).toBe(false);
    expect(adjacentSupersede.target).toBe(adjacentOld);

    const noTarget = resolveAction('supersede', [], T2);
    expect(noTarget.kind).toBe('error');
    expect(noTarget.contested).toBe(false);
    expect(noTarget.errorCode).toBe('supersede.no_target');
    expect(noTarget.errorMessage).toBe('no conflicting active belief to supersede');

    const notLater = resolveAction('supersede', [adjacentOld], T1);
    expect(notLater.kind).toBe('error');
    expect(notLater.contested).toBe(false);
    expect(notLater.errorCode).toBe('supersede.not_later');
    expect(notLater.errorMessage).toBe('supersede validAt must be later than target');
  });
});

describe('belief conflict seam through CortexEngine.assertBelief', () => {
  test('same-author idempotent add collapses onto one active belief while another author mints a row', async () => {
    const { engine, alice, bob, scopeId, clock } = setup('p113-20 same-author');
    const evidenceA = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme's headcount changed from 42 to 57 employees.",
        sourceUri: 'https://hr.example.com/p113-20/headcount-a',
        sourceClass: 'doc',
      },
      alice,
    );
    clock.value = T1 + 1_000;
    const evidenceB = await engine.recordEvidence(
      {
        scopeId,
        content: 'Acme payroll ledger confirms 42 employees.',
        sourceUri: 'https://hr.example.com/p113-20/headcount-b',
        sourceClass: 'doc',
      },
      alice,
    );

    const first = await engine.assertBelief(
      {
        scopeId,
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 42 employees.',
        derivedFrom: [evidenceA.id],
      },
      alice,
    );
    clock.value = T1 + 2_000;
    const replay = await engine.assertBelief(
      {
        scopeId,
        operation: 'add',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 42 employees.',
        derivedFrom: [evidenceB.id],
      },
      alice,
    );

    expect(replay.id).toBe(first.id);
    expect(replay.content).toBe(first.content);
    expect(replay.payloadHash).toBe(first.payloadHash);
    expect(replay.standing).not.toBe('contested');
    expect(
      engine
        .listBeliefs(scopeId)
        .filter((belief) => belief.claimKey === 'acme#headcount'),
    ).toHaveLength(1);

    clock.value = T1 + 3_000;
    const otherAuthor = await engine.assertBelief(
      {
        scopeId,
        operation: 'add',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 42 employees.',
        derivedFrom: [evidenceB.id],
      },
      bob,
    );
    expect(otherAuthor.id).not.toBe(first.id);
    expect(otherAuthor.authorPrincipalId).toBe(bob.principalId);
    expect(
      engine
        .listBeliefs(scopeId)
        .filter((belief) => belief.claimKey === 'acme#headcount'),
    ).toHaveLength(2);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test('overlapping add assertions contest the new row and the existing row', async () => {
    const { engine, alice, scopeId, clock } = setup('p113-20 overlap');
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme's headcount changed from 42 to 57 employees.",
        sourceUri: 'https://hr.example.com/p113-20/overlap',
        sourceClass: 'doc',
      },
      alice,
    );

    const first = await engine.assertBelief(
      {
        scopeId,
        operation: 'add',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 42 employees.',
        derivedFrom: [evidence.id],
        validAt: T1,
        invalidAt: T3,
      },
      alice,
    );
    expect(first.standing).not.toBe('contested');

    clock.value = T2;
    const overlapping = await engine.assertBelief(
      {
        scopeId,
        operation: 'add',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 57 employees.',
        derivedFrom: [evidence.id],
        validAt: T2,
      },
      alice,
    );

    expect(overlapping.id).not.toBe(first.id);
    expect(overlapping.standing).toBe('contested');
    expect(engine.getBelief(first.id)?.standing).toBe('contested');
    expect(
      engine
        .listBeliefs(scopeId)
        .filter((belief) => belief.claimKey === 'acme#headcount'),
    ).toHaveLength(2);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test('adjacent non-overlapping [T1,T2) and [T2,+Inf) add assertions do not contest', async () => {
    const { engine, alice, scopeId, clock } = setup('p113-20 adjacent-add');
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme's headcount changed from 42 to 57 employees.",
        sourceUri: 'https://hr.example.com/p113-20/adjacent-add',
        sourceClass: 'doc',
      },
      alice,
    );

    const previous = await engine.assertBelief(
      {
        scopeId,
        operation: 'add',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 42 employees.',
        derivedFrom: [evidence.id],
        validAt: T1,
        invalidAt: T2,
      },
      alice,
    );
    clock.value = T2;
    const current = await engine.assertBelief(
      {
        scopeId,
        operation: 'add',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 57 employees.',
        derivedFrom: [evidence.id],
        validAt: T2,
      },
      alice,
    );

    expect(current.id).not.toBe(previous.id);
    expect(current.validAt).toBe(T2);
    expect(previous.invalidAt).toBe(T2);
    expect(engine.getBelief(previous.id)?.standing).not.toBe('contested');
    expect(engine.getBelief(current.id)?.standing).not.toBe('contested');
    expect(
      engine
        .listBeliefs(scopeId)
        .filter((belief) => belief.claimKey === 'acme#headcount'),
    ).toHaveLength(2);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test('supersede targets an active belief whose invalidAt equals the supersede validAt', async () => {
    const { engine, alice, scopeId, clock } = setup('p113-20 adjacent-supersede');
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Acme's headcount changed from 42 to 57 employees.",
        sourceUri: 'https://hr.example.com/p113-20/adjacent-supersede',
        sourceClass: 'doc',
      },
      alice,
    );

    const previous = await engine.assertBelief(
      {
        scopeId,
        operation: 'add',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 42 employees.',
        derivedFrom: [evidence.id],
        validAt: T1,
        invalidAt: T2,
      },
      alice,
    );
    clock.value = T2;
    const replacement = await engine.assertBelief(
      {
        scopeId,
        operation: 'supersede',
        kind: 'fact',
        claimKey: 'acme#headcount',
        content: 'Acme has 57 employees.',
        derivedFrom: [evidence.id],
        validAt: T2,
      },
      alice,
    );

    expect(replacement.id).not.toBe(previous.id);
    expect(replacement.supersedesBeliefId).toBe(previous.id);
    expect(replacement.standing).not.toBe('contested');
    expect(engine.getBelief(previous.id)?.standing).toBe('superseded');
    expect(engine.getBelief(previous.id)?.supersededBy).toBe(replacement.id);
    const active = engine
      .listBeliefs(scopeId)
      .filter((belief) => belief.claimKey === 'acme#headcount');
    expect(active.map((belief) => belief.id)).toEqual([replacement.id]);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});
