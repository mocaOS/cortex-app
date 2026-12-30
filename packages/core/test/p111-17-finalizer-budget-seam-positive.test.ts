/**
 * Wave 111 p111-17 positive control — internal finalizer budget seam.
 *
 * Directly exercises packages/core/src/internal/finalizer-budget-seam.ts and
 * proves finalizeRecallResponse (p63) and finalizeAnyRecallResponse (p74)
 * share the seam's conflict-group partitioning, atomic budget admission and
 * lazy full -> minimal -> none explanation-mode selection, while the seam
 * stays free of any public re-export from packages/core/src/index.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  checkCombinedBudget,
  combinedBudgetFits,
  conflictGroupPackingKey,
  partitionConflictGroups,
  planAtomicConflictPrefix,
  selectLazyExplanationMode,
  type CombinedBudgetInput,
  type ConflictPackableItem,
  type ExplanationMode,
  type LazyModeCandidateView,
  type LazyModeTrigger,
} from '../src/internal/finalizer-budget-seam.ts';
import {
  finalizeRecallResponse,
  measureCombinedAgentVisibleTokens,
  measurePinnedTokens,
  renderFencedRecallContext,
} from '../src/p63-recall-finalizer.ts';
import { finalizeAnyRecallResponse } from '../src/p74-unified-finalizer.ts';
import type { DefaultPackedSufficiencyVerdict } from '../src/p59-default-sufficiency.ts';
import type { RecallItem, RecallResponse, RecallStats } from '../src/types.ts';
import * as publicSurface from '../src/index.ts';

const NOW = 1_700_000_000_000;
const SCOPE_ID = 'scope:p111-17-finalizer-budget';
const QUERY = 'What is the refund policy?';
const REFUND_CONTENT = 'The refund policy allows returns within 30 days.';

type ConflictFields = {
  conflictGroupId?: string;
  conflictGroup?: string;
  conflict_group_id?: string;
  conflictSide?: string;
  conflict_side?: string;
};
type FixtureItem = RecallItem & ConflictFields;
type SeamItem = ConflictPackableItem & ConflictFields;

function makeEvidence(
  id: string,
  content: string,
  extra: Partial<FixtureItem> = {},
): FixtureItem {
  return {
    id,
    type: 'evidence',
    scopeId: SCOPE_ID,
    score: 1,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: 'verified_internal',
    recordedAt: NOW,
    sourceUri: 'cortex://p111-17/policy.md',
    ...extra,
  };
}

function makeBelief(
  id: string,
  content: string,
  extra: Partial<FixtureItem> = {},
): FixtureItem {
  return {
    id,
    type: 'belief',
    scopeId: SCOPE_ID,
    score: 0.9,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: 'agent_derived',
    recordedAt: NOW,
    kind: 'fact',
    claimKey: `claim:${id}`,
    standing: 'proposed',
    ...extra,
  };
}

function makeStats(overrides: Partial<RecallStats> = {}): RecallStats {
  return {
    scopeId: SCOPE_ID,
    query: QUERY,
    k: 8,
    fts: { candidates: 0, bestScore: 0 },
    vector: { candidates: 0, bestScore: 0 },
    ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: 0,
    returned: 0,
    abstained: false,
    elapsedMs: 4,
    ...overrides,
  };
}

function makeResponse(
  items: readonly FixtureItem[],
  overrides: Partial<RecallResponse> = {},
): RecallResponse {
  const cloned = [...items];
  return {
    status: cloned.length === 0 ? 'nothing_known' : 'ok',
    items: cloned,
    watchDeltas: [],
    fencedContext: renderFencedRecallContext(cloned),
    stats: makeStats({
      fusedCandidates: cloned.length,
      returned: cloned.length,
      abstained: cloned.length === 0,
    }),
    instruction: false,
    ...overrides,
  };
}

function combinedVisibleTokens(response: RecallResponse): number {
  return measureCombinedAgentVisibleTokens({
    fence: response.fencedContext,
    items: response.items,
    livingBlocks: response.livingBlocks,
    watchDeltas: response.watchDeltas,
    explanation: response.explanation,
    includeAlternatives: true,
  });
}

function withoutExplanationTokens(response: RecallResponse): number {
  return measureCombinedAgentVisibleTokens({
    fence: response.fencedContext,
    items: response.items,
    livingBlocks: response.livingBlocks,
    watchDeltas: response.watchDeltas,
    explanation: undefined,
    includeAlternatives: true,
  });
}

function makeDefaultVerdict(
  sufficient: boolean,
  outcome: 'sufficient' | 'abstain' | 'partial_support',
  reasonCode: DefaultPackedSufficiencyVerdict['reasonCode'] | undefined,
): DefaultPackedSufficiencyVerdict {
  return {
    sufficient,
    outcome,
    reasonCode,
    diagnostic: {
      rule: 'default_packed_sufficiency',
      applied: true,
      profile: 'hash_cpu',
      outcome,
      reasonCode,
      itemCount: 1,
      language: 'en',
      crossLingual: false,
      conflictVisible: false,
      asOfApplied: false,
      entityAnchors: 0,
      entityAnchorsMatched: 0,
      requestedTargets: 0,
      requestedTargetsMatched: 0,
      endpointsTotal: 0,
      endpointsGrounded: 0,
      checks: {
        validity: 'skipped',
        identity: 'passed',
        property: 'passed',
        bridge: 'not_required',
      },
    },
  } as unknown as DefaultPackedSufficiencyVerdict;
}

function summarizeGroups(
  groups: readonly { key?: string; items: readonly { id: string }[] }[],
): Array<{ key: string | null; ids: string[] }> {
  return groups.map((group) => ({
    key: group.key ?? null,
    ids: group.items.map((item) => item.id),
  }));
}

describe('finalizer-budget-seam direct contract', () => {
  test('exports pure helpers and canonical conflictGroupPackingKey precedence', () => {
    expect(typeof conflictGroupPackingKey).toBe('function');
    expect(typeof partitionConflictGroups).toBe('function');
    expect(typeof planAtomicConflictPrefix).toBe('function');
    expect(typeof checkCombinedBudget).toBe('function');
    expect(typeof combinedBudgetFits).toBe('function');
    expect(typeof selectLazyExplanationMode).toBe('function');

    const explicit: SeamItem = {
      id: 'x',
      conflictGroupId: '  alpha  ',
      conflictGroup: 'beta',
      conflict_group_id: 'gamma',
      standing: 'proposed',
      claimKey: 'claim:z',
    };
    expect(conflictGroupPackingKey(explicit)).toBe('group:alpha');

    const conflictGroupFallback: SeamItem = { id: 'z', conflictGroup: '  beta  ' };
    expect(conflictGroupPackingKey(conflictGroupFallback)).toBe('group:beta');

    const snakeCaseFallback: SeamItem = { id: 'y', conflict_group_id: '  gamma  ', claimKey: 'claim:z', standing: 'proposed' };
    expect(conflictGroupPackingKey(snakeCaseFallback)).toBe('group:gamma');

    const contestedClaim: SeamItem = { id: 'c1', standing: 'contested', claimKey: '  refund.window  ' };
    expect(conflictGroupPackingKey(contestedClaim)).toBe('claim:refund.window');

    const alternativesClaim: SeamItem = {
      id: 'c2',
      standing: 'proposed',
      claimKey: '  refund.alt  ',
      contestedAlternatives: [{ beliefId: 'alt', content: 'x', standing: 'proposed', authorPrincipalId: 'agent:a' }],
    };
    expect(conflictGroupPackingKey(alternativesClaim)).toBe('claim:refund.alt');

    const plainClaim: SeamItem = { id: 'p1', standing: 'proposed', claimKey: 'claim:plain' };
    expect(conflictGroupPackingKey(plainClaim)).toBeUndefined();

    const contestedNoClaim: SeamItem = { id: 'c3', standing: 'contested' };
    expect(conflictGroupPackingKey(contestedNoClaim)).toBeUndefined();

    const blankExplicit: SeamItem = { id: 'c4', conflictGroupId: '   ', standing: 'contested', claimKey: ' fallback ' };
    expect(conflictGroupPackingKey(blankExplicit)).toBe('claim:fallback');

    const unkeyed: SeamItem = { id: 'u1' };
    expect(conflictGroupPackingKey(unkeyed)).toBeUndefined();
  });

  test('partitionConflictGroups preserves first-seen slots, intra-group order and keyOf override', () => {
    const items: SeamItem[] = [
      { id: 'a', conflictGroupId: 'g1' },
      { id: 'b' },
      { id: 'c', conflictGroupId: ' g1 ' },
      { id: 'd', conflictGroupId: 'g2' },
      { id: 'e', conflictGroupId: 'g1' },
      { id: 'f', standing: 'contested', claimKey: 'ck' },
      { id: 'g', standing: 'contested', claimKey: 'ck' },
    ];
    const snapshot = JSON.parse(JSON.stringify(items)) as SeamItem[];
    const groups = partitionConflictGroups(items);
    expect(summarizeGroups(groups)).toEqual([
      { key: 'group:g1', ids: ['a', 'c', 'e'] },
      { key: null, ids: ['b'] },
      { key: 'group:g2', ids: ['d'] },
      { key: 'claim:ck', ids: ['f', 'g'] },
    ]);
    expect(items).toEqual(snapshot);
    expect(partitionConflictGroups([])).toEqual([]);

    const calls: string[] = [];
    const custom = partitionConflictGroups(items, (item) => {
      calls.push(item.id);
      return item.id === 'b' || item.id === 'd' ? 'custom' : undefined;
    });
    expect(calls).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(summarizeGroups(custom)).toEqual([
      { key: null, ids: ['a'] },
      { key: 'custom', ids: ['b', 'd'] },
      { key: null, ids: ['c'] },
      { key: null, ids: ['e'] },
      { key: null, ids: ['f'] },
      { key: null, ids: ['g'] },
    ]);
    expect(items).toEqual(snapshot);
  });

  test('planAtomicConflictPrefix never splits a group across the k boundary', () => {
    const items: SeamItem[] = [
      { id: 'solo' },
      { id: 'g-a', conflictGroupId: 'g' },
      { id: 'g-b', conflictGroupId: 'g' },
      { id: 'h-a', conflictGroupId: 'h' },
      { id: 'h-b', conflictGroupId: 'h' },
    ];
    const groups = partitionConflictGroups(items);
    const snapshot = summarizeGroups(groups);

    const straddle = planAtomicConflictPrefix(groups, 2);
    expect(straddle.withinK.map((item) => item.id)).toEqual(['solo']);
    expect(straddle.blockedByK).toBe(true);
    expect(straddle.boundaryGroup?.key).toBe('group:g');
    expect(straddle.boundaryGroup?.items.map((item) => item.id)).toEqual(['g-a', 'g-b']);

    const firstGroupTooLarge = planAtomicConflictPrefix(
      partitionConflictGroups(items.slice(1, 3)),
      1,
    );
    expect(firstGroupTooLarge.withinK).toEqual([]);
    expect(firstGroupTooLarge.blockedByK).toBe(true);
    expect(firstGroupTooLarge.boundaryGroup?.items.map((item) => item.id)).toEqual(['g-a', 'g-b']);

    const allFit = planAtomicConflictPrefix(groups, 8);
    expect(allFit.withinK.map((item) => item.id)).toEqual(['solo', 'g-a', 'g-b', 'h-a', 'h-b']);
    expect(allFit.blockedByK).toBe(false);
    expect(allFit.boundaryGroup).toBeUndefined();
    expect(summarizeGroups(groups)).toEqual(snapshot);
  });

  test('combined budget helpers keep the exact <= threshold and one-shot injected measurer', () => {
    expect(combinedBudgetFits(100, 100)).toBe(true);
    expect(combinedBudgetFits(101, 100)).toBe(false);
    expect(combinedBudgetFits(0, 0)).toBe(true);

    const input: CombinedBudgetInput<{ id: string }> = {
      fence: '<fence>',
      items: [{ id: 'a' }],
      livingBlocks: [{ id: 'block' }],
      watchDeltas: [{ id: 'delta' }],
      explanation: { sufficiency: 'ok' },
      explanations: [{ detail: 'extra' }],
      includeAlternatives: true,
    };
    const seen: CombinedBudgetInput<{ id: string }>[] = [];
    const fits = checkCombinedBudget(input, 7, (candidate) => {
      seen.push(candidate);
      return 7;
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(input);
    expect(fits.tokens).toBe(7);
    expect(fits.fits).toBe(true);
    expect(fits.input).toBe(input);

    const over = checkCombinedBudget(input, 6, () => 7);
    expect(over.tokens).toBe(7);
    expect(over.fits).toBe(false);
    expect(over.input).toBe(input);
  });
});

interface FakeCandidate {
  mode: ExplanationMode;
  combinedTokens: number;
  keptCount: number;
  trimmedCount: number;
}

function fakeCandidate(
  mode: ExplanationMode,
  combinedTokens: number,
  keptCount: number,
  trimmedCount = 0,
): FakeCandidate {
  return { mode, combinedTokens, keptCount, trimmedCount };
}

function runSelection(config: {
  maxTokens: number;
  full: FakeCandidate;
  minimal?: FakeCandidate;
  none?: FakeCandidate;
  trigger: (full: LazyModeCandidateView) => LazyModeTrigger;
  allEmptyPrefersMinimal?: boolean;
}): {
  result: FakeCandidate;
  built: ExplanationMode[];
  counts: Record<ExplanationMode, number>;
} {
  const built: ExplanationMode[] = [];
  const counts: Record<ExplanationMode, number> = { full: 0, minimal: 0, none: 0 };
  const build = (mode: ExplanationMode): FakeCandidate => {
    counts[mode] += 1;
    built.push(mode);
    const candidate = mode === 'full' ? config.full : mode === 'minimal' ? config.minimal : config.none;
    if (candidate === undefined) throw new Error(`unexpected lazy build for ${mode}`);
    return candidate;
  };
  const result = selectLazyExplanationMode(build, {
    maxTokens: config.maxTokens,
    view: (candidate: FakeCandidate): LazyModeCandidateView => ({
      combinedTokens: candidate.combinedTokens,
      keptCount: candidate.keptCount,
      trimmedCount: candidate.trimmedCount,
    }),
    trigger: config.trigger,
    ...(config.allEmptyPrefersMinimal !== undefined
      ? { allEmptyPrefersMinimal: config.allEmptyPrefersMinimal }
      : {}),
  });
  return { result, built, counts: { ...counts } };
}

function overAt(maxTokens: number): (view: LazyModeCandidateView) => LazyModeTrigger {
  return (view) => (view.combinedTokens > maxTokens ? 'over_budget' : undefined);
}

describe('selectLazyExplanationMode laziness and priority', () => {
  test('returns full without building minimal or none when no trigger fires', () => {
    const full = fakeCandidate('full', 80, 2);
    const outcome = runSelection({
      maxTokens: 100,
      full,
      trigger: () => undefined,
    });
    expect(outcome.result).toBe(full);
    expect(outcome.built).toEqual(['full']);
    expect(outcome.counts).toEqual({ full: 1, minimal: 0, none: 0 });
  });

  test('over_budget prefers a fitting non-empty minimal then none lazily', () => {
    const fullOver = fakeCandidate('full', 120, 2);
    const minimalFit = fakeCandidate('minimal', 80, 1);
    const noneFit = fakeCandidate('none', 40, 1);

    const minimalWins = runSelection({
      maxTokens: 100,
      full: fullOver,
      minimal: minimalFit,
      none: noneFit,
      trigger: overAt(100),
    });
    expect(minimalWins.result).toBe(minimalFit);
    expect(minimalWins.built).toEqual(['full', 'minimal']);
    expect(minimalWins.counts).toEqual({ full: 1, minimal: 1, none: 0 });

    const boundaryMinimal = fakeCandidate('minimal', 100, 1);
    const exactFit = runSelection({
      maxTokens: 100,
      full: fullOver,
      minimal: boundaryMinimal,
      none: noneFit,
      trigger: overAt(100),
    });
    expect(exactFit.result).toBe(boundaryMinimal);
    expect(exactFit.built).toEqual(['full', 'minimal']);

    const noneWins = runSelection({
      maxTokens: 100,
      full: fakeCandidate('full', 130, 2),
      minimal: fakeCandidate('minimal', 110, 1),
      none: noneFit,
      trigger: overAt(100),
    });
    expect(noneWins.result).toBe(noneFit);
    expect(noneWins.built).toEqual(['full', 'minimal', 'none']);
    expect(noneWins.counts).toEqual({ full: 1, minimal: 1, none: 1 });

    const minimalEmpty = runSelection({
      maxTokens: 100,
      full: fullOver,
      minimal: fakeCandidate('minimal', 80, 0),
      none: noneFit,
      trigger: overAt(100),
    });
    expect(minimalEmpty.result).toBe(noneFit);
    expect(minimalEmpty.built).toEqual(['full', 'minimal', 'none']);

    const minimalEmptyFits = fakeCandidate('minimal', 80, 0);
    const emptyMinimalOnly = runSelection({
      maxTokens: 85,
      full: fullOver,
      minimal: minimalEmptyFits,
      none: fakeCandidate('none', 90, 0),
      trigger: overAt(85),
    });
    expect(emptyMinimalOnly.result).toBe(minimalEmptyFits);
    expect(emptyMinimalOnly.built).toEqual(['full', 'minimal', 'none']);
  });

  test('over_budget all-empty fallback honors allEmptyPrefersMinimal', () => {
    const emptyFull = fakeCandidate('full', 20, 0);
    const emptyMinimal = fakeCandidate('minimal', 15, 0);
    const emptyNone = fakeCandidate('none', 12, 0);
    const preferMinimal = runSelection({
      maxTokens: 10,
      full: emptyFull,
      minimal: emptyMinimal,
      none: emptyNone,
      trigger: overAt(10),
      allEmptyPrefersMinimal: true,
    });
    expect(preferMinimal.result).toBe(emptyMinimal);
    expect(preferMinimal.built).toEqual(['full', 'minimal', 'none']);
    expect(preferMinimal.counts).toEqual({ full: 1, minimal: 1, none: 1 });

    const preferNone = runSelection({
      maxTokens: 10,
      full: emptyFull,
      minimal: emptyMinimal,
      none: emptyNone,
      trigger: overAt(10),
      allEmptyPrefersMinimal: false,
    });
    expect(preferNone.result).toBe(emptyNone);
    expect(preferNone.built).toEqual(['full', 'minimal', 'none']);
  });

  test('empty trigger falls back minimally and returns full when no non-empty candidate fits', () => {
    const fullEmpty = fakeCandidate('full', 70, 0);
    const minimalFits = fakeCandidate('minimal', 80, 1);
    const noneFits = fakeCandidate('none', 50, 1);
    const emptyTrigger = (view: LazyModeCandidateView): LazyModeTrigger =>
      view.keptCount === 0 ? 'empty' : undefined;

    const minimalWins = runSelection({
      maxTokens: 100,
      full: fullEmpty,
      minimal: minimalFits,
      none: noneFits,
      trigger: emptyTrigger,
    });
    expect(minimalWins.result).toBe(minimalFits);
    expect(minimalWins.built).toEqual(['full', 'minimal']);
    expect(minimalWins.counts).toEqual({ full: 1, minimal: 1, none: 0 });

    const minimalEmpty = fakeCandidate('minimal', 80, 0);
    const noneWins = runSelection({
      maxTokens: 100,
      full: fullEmpty,
      minimal: minimalEmpty,
      none: noneFits,
      trigger: emptyTrigger,
    });
    expect(noneWins.result).toBe(noneFits);
    expect(noneWins.built).toEqual(['full', 'minimal', 'none']);

    const noneEmpty = fakeCandidate('none', 60, 0);
    const fallbackFull = runSelection({
      maxTokens: 100,
      full: fullEmpty,
      minimal: minimalEmpty,
      none: noneEmpty,
      trigger: emptyTrigger,
    });
    expect(fallbackFull.result).toBe(fullEmpty);
    expect(fallbackFull.built).toEqual(['full', 'minimal', 'none']);
    expect(fallbackFull.counts).toEqual({ full: 1, minimal: 1, none: 1 });
  });

  test('trimmed trigger prefers a candidate that reduces trimmed content', () => {
    const full = fakeCandidate('full', 90, 2, 3);
    const minimalReduced = fakeCandidate('minimal', 85, 2, 1);
    const noneReduced = fakeCandidate('none', 80, 2, 0);
    const trimmedTrigger = (view: LazyModeCandidateView): LazyModeTrigger =>
      view.trimmedCount > 0 ? 'trimmed' : undefined;

    const minimalWins = runSelection({
      maxTokens: 100,
      full,
      minimal: minimalReduced,
      none: noneReduced,
      trigger: trimmedTrigger,
    });
    expect(minimalWins.result).toBe(minimalReduced);
    expect(minimalWins.built).toEqual(['full', 'minimal']);
    expect(minimalWins.counts).toEqual({ full: 1, minimal: 1, none: 0 });

    const minimalSame = fakeCandidate('minimal', 85, 2, 3);
    const noneWins = runSelection({
      maxTokens: 100,
      full,
      minimal: minimalSame,
      none: noneReduced,
      trigger: trimmedTrigger,
    });
    expect(noneWins.result).toBe(noneReduced);
    expect(noneWins.built).toEqual(['full', 'minimal', 'none']);

    const noneSame = fakeCandidate('none', 80, 2, 3);
    const fallbackFull = runSelection({
      maxTokens: 100,
      full,
      minimal: minimalSame,
      none: noneSame,
      trigger: trimmedTrigger,
    });
    expect(fallbackFull.result).toBe(full);
    expect(fallbackFull.built).toEqual(['full', 'minimal', 'none']);
    expect(fallbackFull.counts).toEqual({ full: 1, minimal: 1, none: 1 });
  });
});

describe('finalizer seam through p63 and p74', () => {
  test('p63 and p74 share conflict-group partition ordering and atomic budget admission', () => {
    const g1 = makeBelief(
      'b1',
      'Refund policy side alpha says returns within thirty days.',
      {
        conflictGroupId: 'g-refund',
        conflictSide: 'alpha',
        standing: 'contested',
        contestedAlternatives: [
          {
            beliefId: 'alt-b1',
            content: 'Refund policy side beta says no returns.',
            standing: 'proposed',
            authorPrincipalId: 'agent:other',
          },
        ],
      },
    );
    const anchor = makeEvidence('ev1', 'Refund policy notice: returns within thirty days.');
    const g2 = makeBelief(
      'b2',
      'Refund policy side beta says returns within ten days.',
      { conflictGroupId: 'g-refund', conflictSide: 'beta', standing: 'contested' },
    );
    const h1 = makeBelief(
      'b3',
      'Shipping policy side one says two days.',
      { conflictGroupId: 'g-ship', standing: 'contested' },
    );
    const h2 = makeBelief(
      'b4',
      'Shipping policy side two says five days.',
      { conflictGroupId: 'g-ship', standing: 'contested' },
    );
    const groupedItems = [g1, anchor, g2, h1, h2];
    const expectedOrder = ['b1', 'b2', 'ev1', 'b3', 'b4'];
    const p63Grouped = finalizeRecallResponse({
      query: QUERY,
      items: groupedItems,
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
    });
    const p74Grouped = finalizeAnyRecallResponse(makeResponse(groupedItems), {
      route: 'single_scope',
      maxTokens: 100_000,
    }).response;
    expect(p63Grouped.status).toBe('ok');
    expect(p74Grouped.status).toBe('ok');
    expect(p63Grouped.items.map((item) => item.id)).toEqual(expectedOrder);
    expect(p74Grouped.items.map((item) => item.id)).toEqual(expectedOrder);
    expect(p63Grouped.items.map((item) => item.id)).toEqual(
      p74Grouped.items.map((item) => item.id),
    );

    const hugeContent = 'Refund policy contested statement '.repeat(300);
    const sideA = makeBelief('b-a', hugeContent, {
      conflictGroupId: 'g-big',
      standing: 'contested',
      conflictSide: 'a',
    });
    const sideB = makeBelief('b-b', hugeContent, {
      conflictGroupId: 'g-big',
      standing: 'contested',
      conflictSide: 'b',
    });
    const p63Single = finalizeRecallResponse({
      query: QUERY,
      items: [sideA],
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
    });
    const p74Single = finalizeAnyRecallResponse(makeResponse([sideA]), {
      route: 'single_scope',
      maxTokens: 100_000,
    }).response;
    const oneSideBudget = Math.max(
      combinedVisibleTokens(p63Single),
      combinedVisibleTokens(p74Single),
    );
    const bothSidesFenceTokens = measurePinnedTokens(
      renderFencedRecallContext([sideA, sideB]),
    );
    expect(oneSideBudget).toBeLessThan(bothSidesFenceTokens);

    const p63GroupOmitted = finalizeRecallResponse({
      query: QUERY,
      items: [sideA, sideB],
      k: 8,
      maxTokens: oneSideBudget,
      defaultPackedSufficiency: false,
    });
    const p74GroupResult = finalizeAnyRecallResponse(makeResponse([sideA, sideB]), {
      route: 'single_scope',
      maxTokens: oneSideBudget,
    });
    expect(p63GroupOmitted.items).toEqual([]);
    expect(p74GroupResult.response.items).toEqual([]);
    expect(p63GroupOmitted.status).toBe('nothing_known');
    expect(p74GroupResult.response.status).toBe('nothing_known');
    expect(p63GroupOmitted.fencedContext).not.toContain('b-a');
    expect(p74GroupResult.response.fencedContext).not.toContain('b-a');
    expect(
      p74GroupResult.audit.issues.filter((issue) => issue.code === 'budget_exceeded'),
    ).toEqual([]);

    const shortItem = makeEvidence('ev-short', REFUND_CONTENT);
    const longItem = makeEvidence(
      'ev-long',
      `Refund policy archive passage: ${'returns within thirty days '.repeat(2_000)}`,
    );
    const p63Short = finalizeRecallResponse({
      query: QUERY,
      items: [shortItem],
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
    });
    const p74Short = finalizeAnyRecallResponse(makeResponse([shortItem]), {
      route: 'single_scope',
      maxTokens: 100_000,
    }).response;
    const itemBudget = Math.max(
      combinedVisibleTokens(p63Short),
      combinedVisibleTokens(p74Short),
    );
    expect(itemBudget).toBeLessThan(
      measurePinnedTokens(renderFencedRecallContext([shortItem, longItem])),
    );

    const p63Items = finalizeRecallResponse({
      query: QUERY,
      items: [shortItem, longItem],
      k: 8,
      maxTokens: itemBudget,
      defaultPackedSufficiency: false,
    });
    const p74Items = finalizeAnyRecallResponse(makeResponse([shortItem, longItem]), {
      route: 'single_scope',
      maxTokens: itemBudget,
    });
    expect(p63Items.items.map((item) => item.id)).toEqual(['ev-short']);
    expect(p74Items.response.items.map((item) => item.id)).toEqual(['ev-short']);
    expect(p63Items.items[0]?.content).toBe(REFUND_CONTENT);
    expect(p74Items.response.items[0]?.content).toBe(REFUND_CONTENT);
    expect(p63Items.fencedContext).not.toContain('ev-long');
    expect(p74Items.response.fencedContext).not.toContain('ev-long');
    expect(combinedVisibleTokens(p63Items)).toBeLessThanOrEqual(itemBudget);
    expect(p74Items.audit.ok).toBe(true);
  });

  test('p63 finalizeRecallResponse lazily selects full -> minimal -> none', () => {
    const item = makeEvidence('ev-mode', REFUND_CONTENT);
    const full = finalizeRecallResponse({
      query: QUERY,
      items: [item],
      k: 8,
      maxTokens: 100_000,
      defaultPackedSufficiency: false,
    });
    expect(full.status).toBe('ok');
    expect(full.items.map((entry) => entry.id)).toEqual(['ev-mode']);
    expect(full.explanation?.sufficiency).toBeDefined();
    expect(full.explanation?.qfsrDecision).toBeDefined();
    const fullTokens = combinedVisibleTokens(full);
    const noneTokens = withoutExplanationTokens(full);
    expect(noneTokens).toBeLessThan(fullTokens);

    const minimalBudget = Math.floor(fullTokens * 0.4);
    expect(minimalBudget).toBeGreaterThan(noneTokens);
    const minimal = finalizeRecallResponse({
      query: QUERY,
      items: [item],
      k: 8,
      maxTokens: minimalBudget,
      defaultPackedSufficiency: false,
    });
    expect(minimal.status).toBe('ok');
    expect(minimal.items.map((entry) => entry.id)).toEqual(['ev-mode']);
    expect(minimal.explanation).toBeDefined();
    expect(minimal.explanation?.sufficiency).toBeDefined();
    expect(minimal.explanation?.qfsrDecision).toBeUndefined();
    expect(minimal.explanation?.defaultSufficiency).toBeUndefined();
    const minimalTokens = combinedVisibleTokens(minimal);
    expect(minimalTokens).toBeLessThan(fullTokens);
    expect(minimalTokens).toBeLessThanOrEqual(minimalBudget);

    const noneBudget = Math.floor((noneTokens + minimalTokens) / 2);
    expect(noneBudget).toBeGreaterThanOrEqual(noneTokens);
    expect(noneBudget).toBeLessThan(minimalTokens);
    const none = finalizeRecallResponse({
      query: QUERY,
      items: [item],
      k: 8,
      maxTokens: noneBudget,
      defaultPackedSufficiency: false,
    });
    expect(none.status).toBe('ok');
    expect(none.items.map((entry) => entry.id)).toEqual(['ev-mode']);
    expect(none.explanation).toBeUndefined();
    expect(combinedVisibleTokens(none)).toBe(noneTokens);
    expect(combinedVisibleTokens(none)).toBeLessThanOrEqual(noneBudget);
    expect(none.stats.usedTokens).toBe(full.stats.usedTokens);
  });

  test('p74 finalizeAnyRecallResponse lazily selects full -> minimal -> none', () => {
    const item = makeEvidence('ev-mode', REFUND_CONTENT);
    const input = makeResponse([item], {
      defaultSufficiency: makeDefaultVerdict(true, 'sufficient', undefined) as unknown as RecallResponse['defaultSufficiency'],
    });
    const fullResult = finalizeAnyRecallResponse(input, {
      route: 'single_scope',
      maxTokens: 100_000,
    });
    expect(fullResult.audit.ok).toBe(true);
    const full = fullResult.response;
    expect(full.status).toBe('ok');
    expect(full.items.map((entry) => entry.id)).toEqual(['ev-mode']);
    expect(full.explanation?.sufficiency).toBeDefined();
    expect(full.explanation?.defaultSufficiency).toBeDefined();
    expect(full.explanation?.qfsrDecision).toBeUndefined();
    const fullTokens = combinedVisibleTokens(full);
    const noneTokens = withoutExplanationTokens(full);
    expect(noneTokens).toBeLessThan(fullTokens);

    const minimalBudget = fullTokens - 1;
    expect(minimalBudget).toBeGreaterThan(noneTokens);
    const minimalResult = finalizeAnyRecallResponse(input, {
      route: 'single_scope',
      maxTokens: minimalBudget,
    });
    expect(minimalResult.response.status).toBe('ok');
    expect(minimalResult.response.items.map((entry) => entry.id)).toEqual(['ev-mode']);
    expect(minimalResult.response.explanation).toBeDefined();
    expect(minimalResult.response.explanation?.sufficiency).toBeDefined();
    expect(minimalResult.response.explanation?.defaultSufficiency).toBeUndefined();
    expect(minimalResult.response.explanation?.qfsrDecision).toBeUndefined();
    const minimalTokens = combinedVisibleTokens(minimalResult.response);
    expect(minimalTokens).toBeLessThan(fullTokens);
    expect(minimalTokens).toBeLessThanOrEqual(minimalBudget);
    expect(
      minimalResult.audit.issues.filter((issue) => issue.code === 'budget_exceeded'),
    ).toEqual([]);

    const noneBudget = Math.floor((noneTokens + minimalTokens) / 2);
    expect(noneBudget).toBeGreaterThanOrEqual(noneTokens);
    expect(noneBudget).toBeLessThan(minimalTokens);
    const noneResult = finalizeAnyRecallResponse(input, {
      route: 'single_scope',
      maxTokens: noneBudget,
    });
    expect(noneResult.response.status).toBe('ok');
    expect(noneResult.response.items.map((entry) => entry.id)).toEqual(['ev-mode']);
    expect(noneResult.response.explanation).toBeUndefined();
    expect(combinedVisibleTokens(noneResult.response)).toBe(noneTokens);
    expect(combinedVisibleTokens(noneResult.response)).toBeLessThanOrEqual(noneBudget);
    expect(
      noneResult.audit.issues.filter((issue) => issue.code === 'budget_exceeded'),
    ).toEqual([]);
  });
});

describe('finalizer budget seam visibility', () => {
  test('seam has zero public re-export from packages/core/src/index.ts', () => {
    const seamRuntimeExports = [
      'conflictGroupPackingKey',
      'partitionConflictGroups',
      'planAtomicConflictPrefix',
      'checkCombinedBudget',
      'combinedBudgetFits',
      'selectLazyExplanationMode',
    ];
    const publicKeys = new Set(Object.keys(publicSurface));
    for (const name of seamRuntimeExports) {
      expect(publicKeys.has(name)).toBe(false);
    }
    const indexSource = readFileSync(
      new URL('../src/index.ts', import.meta.url),
      'utf8',
    );
    expect(indexSource.includes('finalizer-budget-seam')).toBe(false);
    expect(indexSource.includes('./internal/')).toBe(false);
  });
});
