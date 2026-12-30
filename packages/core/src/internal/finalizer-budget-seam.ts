/**
 * Strictly internal shared seam for the recall finalizers.
 *
 * Owns conflict-group key derivation, atomic conflict-group partitioning and
 * k-prefix planning, combined visible-token budget checks, lazy explanation
 * mode selection, and the accept-only prefix budget certificate primitives.
 * Never re-exported from packages/core/src/index.ts.
 */

export type ExplanationMode = "full" | "minimal" | "none";

export interface ConflictPackableItem {
  readonly id: string;
  readonly claimKey?: string;
  readonly standing?: string;
  readonly contestedAlternatives?: readonly unknown[];
}

export function conflictGroupPackingKey(
  item: ConflictPackableItem,
): string | undefined {
  const raw = item as unknown as Record<string, unknown>;
  for (const key of ["conflictGroupId", "conflictGroup", "conflict_group_id"]) {
    const value = raw[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return `group:${value.trim()}`;
    }
  }
  const contested =
    item.standing === "contested" ||
    (Array.isArray(item.contestedAlternatives) &&
      item.contestedAlternatives.length > 0);
  if (
    contested &&
    typeof item.claimKey === "string" &&
    item.claimKey.trim().length > 0
  ) {
    return `claim:${item.claimKey.trim()}`;
  }
  return undefined;
}

export interface ConflictPackingGroup<T extends ConflictPackableItem> {
  readonly key?: string;
  readonly items: T[];
}

export function partitionConflictGroups<T extends ConflictPackableItem>(
  items: readonly T[],
  keyOf?: (item: T) => string | undefined,
): ConflictPackingGroup<T>[] {
  const resolveKey = keyOf ?? conflictGroupPackingKey;
  const groups: ConflictPackingGroup<T>[] = [];
  const byKey = new Map<string, T[]>();
  for (const item of items) {
    const key = resolveKey(item);
    if (key === undefined) {
      groups.push({ items: [item] });
      continue;
    }
    const existing = byKey.get(key);
    if (existing !== undefined) {
      existing.push(item);
      continue;
    }
    const list = [item];
    byKey.set(key, list);
    groups.push({ key, items: list });
  }
  return groups;
}

export interface AtomicGroupPrefix<T extends ConflictPackableItem> {
  withinK: T[];
  boundaryGroup?: ConflictPackingGroup<T>;
  blockedByK: boolean;
}

export function planAtomicConflictPrefix<T extends ConflictPackableItem>(
  groups: readonly ConflictPackingGroup<T>[],
  k: number,
): AtomicGroupPrefix<T> {
  const withinK: T[] = [];
  for (const group of groups) {
    if (withinK.length + group.items.length > k) {
      return { withinK, boundaryGroup: group, blockedByK: true };
    }
    withinK.push(...group.items);
  }
  return { withinK, blockedByK: false };
}

export interface CombinedBudgetInput<TItem> {
  fence: string;
  items: readonly TItem[];
  livingBlocks?: unknown;
  watchDeltas?: readonly unknown[];
  explanation?: unknown;
  explanations?: readonly unknown[];
  includeAlternatives?: boolean;
}

export interface CombinedBudgetResult<TItem> {
  tokens: number;
  fits: boolean;
  input: CombinedBudgetInput<TItem>;
}

export function combinedBudgetFits(tokens: number, maxTokens: number): boolean {
  return tokens <= maxTokens;
}

export function checkCombinedBudget<TItem>(
  input: CombinedBudgetInput<TItem>,
  maxTokens: number,
  measure: (input: CombinedBudgetInput<TItem>) => number,
): CombinedBudgetResult<TItem> {
  const tokens = measure(input);
  return { tokens, fits: combinedBudgetFits(tokens, maxTokens), input };
}

export type LazyModeTrigger =
  | "over_budget"
  | "empty"
  | "trimmed"
  | undefined;

export interface LazyModeCandidateView {
  combinedTokens: number;
  keptCount: number;
  trimmedCount: number;
}

export interface LazyExplanationModePolicy<C> {
  maxTokens: number;
  view: (candidate: C) => LazyModeCandidateView;
  trigger: (full: LazyModeCandidateView) => LazyModeTrigger;
  allEmptyPrefersMinimal?: boolean;
}

export function selectLazyExplanationMode<C>(
  build: (mode: ExplanationMode) => C,
  policy: LazyExplanationModePolicy<C>,
): C {
  const cache = new Map<ExplanationMode, C>();
  const get = (mode: ExplanationMode): C => {
    const existing = cache.get(mode);
    if (existing !== undefined) return existing;
    const built = build(mode);
    cache.set(mode, built);
    return built;
  };
  const fits = (view: LazyModeCandidateView): boolean =>
    combinedBudgetFits(view.combinedTokens, policy.maxTokens);

  const full = get("full");
  const fullView = policy.view(full);
  const trigger = policy.trigger(fullView);
  if (trigger === undefined) return full;

  if (trigger === "over_budget") {
    const minimal = get("minimal");
    const minimalView = policy.view(minimal);
    if (fits(minimalView) && minimalView.keptCount > 0) return minimal;
    const none = get("none");
    const noneView = policy.view(none);
    if (fits(noneView) && noneView.keptCount > 0) return none;
    if (fits(minimalView)) return minimal;
    if (
      policy.allEmptyPrefersMinimal === true &&
      fullView.keptCount === 0 &&
      minimalView.keptCount === 0 &&
      noneView.keptCount === 0
    ) {
      return minimal;
    }
    return none;
  }

  if (trigger === "empty") {
    const minimal = get("minimal");
    const minimalView = policy.view(minimal);
    if (fits(minimalView) && minimalView.keptCount > 0) return minimal;
    const none = get("none");
    const noneView = policy.view(none);
    if (fits(noneView) && noneView.keptCount > 0) return none;
    return full;
  }

  // trimmed
  const minimal = get("minimal");
  const minimalView = policy.view(minimal);
  if (
    fits(minimalView) &&
    minimalView.keptCount > 0 &&
    minimalView.trimmedCount < fullView.trimmedCount
  ) {
    return minimal;
  }
  const none = get("none");
  const noneView = policy.view(none);
  if (
    fits(noneView) &&
    noneView.keptCount > 0 &&
    noneView.trimmedCount < fullView.trimmedCount
  ) {
    return none;
  }
  return full;
}

// ---------------------------------------------------------------------------
// Accept-only prefix-safe budget certificate primitives
// ---------------------------------------------------------------------------

export interface PinnedTokenCodec {
  utf8Bytes(text: string): number;
  tokensFromBytes(bytes: number): number;
  tokensOf(text: string): number;
}

export interface PrefixFenceLayout<TItem> {
  readonly emptyFenceTokens: number;
  readonly nonEmptyWrapperBytes: number;
  readonly separatorBytes: number;
  readonly escapedEntriesForItem: (item: TItem) => readonly string[];
}

export interface PrefixFenceLedgerState {
  readonly entryCount: number;
  readonly entryBytes: number;
}

export function createPrefixFenceLedger<TItem>(
  layout: PrefixFenceLayout<TItem>,
  codec: PinnedTokenCodec,
): {
  empty(): PrefixFenceLedgerState;
  append(
    state: PrefixFenceLedgerState,
    items: readonly TItem[],
  ): PrefixFenceLedgerState;
  tokens(state: PrefixFenceLedgerState): number;
} {
  return {
    empty(): PrefixFenceLedgerState {
      return { entryCount: 0, entryBytes: 0 };
    },
    append(
      state: PrefixFenceLedgerState,
      items: readonly TItem[],
    ): PrefixFenceLedgerState {
      let entryCount = state.entryCount;
      let entryBytes = state.entryBytes;
      for (const item of items) {
        for (const entry of layout.escapedEntriesForItem(item)) {
          entryCount += 1;
          entryBytes += codec.utf8Bytes(entry);
        }
      }
      return { entryCount, entryBytes };
    },
    tokens(state: PrefixFenceLedgerState): number {
      if (state.entryCount === 0) return layout.emptyFenceTokens;
      const bytes =
        layout.nonEmptyWrapperBytes +
        state.entryBytes +
        layout.separatorBytes * (state.entryCount - 1);
      return codec.tokensFromBytes(bytes);
    },
  };
}

interface AlternativeShape {
  readonly beliefId?: unknown;
  readonly standing?: unknown;
  readonly content?: unknown;
}

export function alternativeLineEntries(item: {
  readonly contestedAlternatives?: readonly AlternativeShape[];
}): readonly string[] {
  const alternatives = item.contestedAlternatives;
  if (!Array.isArray(alternatives) || alternatives.length === 0) return [];
  const lines: string[] = [];
  for (const alternative of alternatives) {
    lines.push(
      `[alternative ${String(alternative.beliefId)} standing=${String(alternative.standing)}] ${String(alternative.content)}`,
    );
  }
  return lines;
}

export function alternativeTokensForItem(
  item: { readonly contestedAlternatives?: readonly AlternativeShape[] },
  codec: PinnedTokenCodec,
): number {
  let total = 0;
  for (const line of alternativeLineEntries(item)) {
    total += codec.tokensOf(line);
  }
  return total;
}

export function exactAlternativeTokensForItems(
  items: readonly {
    readonly contestedAlternatives?: readonly AlternativeShape[];
  }[],
  fence: string,
  codec: PinnedTokenCodec,
): number {
  let total = 0;
  for (const item of items) {
    const alternatives = item.contestedAlternatives;
    if (!Array.isArray(alternatives)) continue;
    for (const alternative of alternatives) {
      const content = String(alternative.content ?? "");
      if (fence.includes(content)) continue;
      const line = `[alternative ${String(alternative.beliefId)} standing=${String(alternative.standing)}] ${content}`;
      total += codec.tokensOf(line);
    }
  }
  return total;
}

export interface PrefixSnapshot<TItem> {
  readonly items: readonly TItem[];
  readonly key: string;
}

export function createPrefixSnapshot<TItem>(
  items: readonly TItem[],
  revisionOf: (item: TItem) => string,
): PrefixSnapshot<TItem> {
  const copy = [...items];
  const key = copy.map((item, index) => `${index}:${revisionOf(item)}`).join("\u0001");
  return { items: copy, key };
}

export interface PrefixDerivedMemo<TItem, TDerived> {
  snapshot(items: readonly TItem[]): PrefixSnapshot<TItem>;
  derive(
    snapshot: PrefixSnapshot<TItem>,
    compute: (items: readonly TItem[]) => TDerived,
  ): TDerived;
  deriveFor(
    items: readonly TItem[],
    compute: (items: readonly TItem[]) => TDerived,
  ): { snapshot: PrefixSnapshot<TItem>; derived: TDerived };
}

export function createPrefixDerivedMemo<TItem, TDerived>(
  revisionOf: (item: TItem) => string,
): PrefixDerivedMemo<TItem, TDerived> {
  const memo = new Map<string, TDerived>();
  const snapshot = (items: readonly TItem[]): PrefixSnapshot<TItem> =>
    createPrefixSnapshot(items, revisionOf);
  return {
    snapshot,
    derive(snap, compute) {
      const cached = memo.get(snap.key);
      if (cached !== undefined) return cached;
      const derived = compute(snap.items);
      memo.set(snap.key, derived);
      return derived;
    },
    deriveFor(items, compute) {
      const snap = snapshot(items);
      return { snapshot: snap, derived: this.derive(snap, compute) };
    },
  };
}

export function measureExplanationWitnessTokens(
  witness: unknown,
  codec: PinnedTokenCodec,
): number {
  const serialized = JSON.stringify(witness);
  return typeof serialized === "string" ? codec.tokensOf(serialized) : 0;
}
