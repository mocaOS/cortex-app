/**
 * Wave 36 (D5) — per-arm max-min (leximin) fairness for comparative queries.
 *
 * A comparative question ("compare X and Y", "which of the two is …") has
 * **arms**, and the answer is only possible when every arm is represented in
 * the evidence window. Global score order does the opposite: the arm with more
 * retrievable mass (more documents, more lexical overlap) fills the window, and
 * the comparison degenerates into a one-sided description of that arm. Wave 35's
 * comparative dump shows exactly this: seven Arm-0 passages ahead of every Arm-1
 * passage, so a top-8 window carries no Arm-1 evidence at all.
 *
 * {@link selectComparativeFairWindow} runs a clean leximin (max-min) greedy
 * selection over the global order:
 *
 *  1. detect the active arms (fewer than two active arms means there is nothing
 *     to balance — the window is the plain prefix);
 *  2. while the least-represented active arm holds fewer than `maxFairPerArm`
 *     candidates, select the highest-ranked remaining candidate that covers that
 *     arm, preferring a single-arm candidate (it does not consume another arm's
 *     budget) and, among multi-arm candidates, one whose *other* arms are not
 *     already at the cap; only then fall back to a candidate that would boost a
 *     capped arm;
 *  3. fill the remaining slots in original global score order, so a
 *     tie-break/slot that fairness does not need still respects relevance.
 *
 * `maxFairPerArm` is capped at `floor(slots / 2)`: fairness may never spend more
 * than half the budget on one arm, or it would recreate the imbalance it is
 * fixing. It is a **floor guarantee**, not a hard ceiling on representation: the
 * selection reaches `min(maxFairPerArm, available)` per active arm, while a
 * shared (dual-arm) passage that covers both arms naturally increments both
 * arms' counts — which is exactly why single-arm candidates are preferred for a
 * starved arm. Arm indices are bounded to `0..63`, so a pathological caller
 * cannot allocate a sparse array. The selection is strictly permutation-only —
 * no id is invented, dropped or duplicated, and the input array is never
 * mutated.
 *
 * Pure and deterministic: no model, no network, no clock, no randomness.
 */

/** Minimum arms a comparative window must see before balancing makes sense. */
const MIN_COMPARATIVE_ARMS = 2;
/** Exclusive upper bound of a usable arm index (keeps counts dense and small). */
const MAX_ARM_INDEX = 64;

function clampInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.floor(value);
}

export interface ComparativeFairWindowInput<T extends { id: string }> {
  /** Candidates in global score order (rank 0 first). */
  candidates: readonly T[];
  /** Arm indices (`0, 1, …`) the candidate supports; `[]` means none. */
  armsOf: (candidate: T) => readonly number[];
  /** Window width (e.g. `8`). */
  slots: number;
  /**
   * Per-arm floor target: the selection reaches
   * `min(maxFairPerArm, available candidates)` for every active arm. Defaults to
   * `floor(slots / 2)` and is capped to at least `1` and at most
   * `max(1, floor(slots / 2))`. It is a floor, not a hard ceiling: a shared
   * dual-arm passage increments both arms.
   */
  maxFairPerArm?: number;
}

export interface ComparativeFairWindowResult<T> {
  /** The window first, then every remaining candidate in original order. */
  order: T[];
  /** Selected count per arm index (`armCounts[i]` for arm `i`). */
  armCounts: number[];
  /** True when every active arm reached `min(target, available candidates)`. */
  balanced: boolean;
  /** Active arms discovered in the candidate pool, ascending. */
  activeArms: number[];
  /** Active arms still below their target when the loop stopped, ascending. */
  starvedArms: number[];
}

function normalizeArms(value: readonly number[] | undefined): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const arm of value ?? []) {
    if (typeof arm !== "number" || !Number.isFinite(arm)) continue;
    const floored = Math.floor(arm);
    if (floored < 0 || floored >= MAX_ARM_INDEX) continue;
    if (seen.has(floored)) continue;
    seen.add(floored);
    out.push(floored);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Per-arm max-min (leximin) comparative evidence window.
 *
 * See the module header for the algorithm. `slots <= 0` and an empty pool both
 * return an empty order. With fewer than two active arms the plain global prefix
 * is returned with `balanced: false`, because there is no comparison to balance.
 */
export function selectComparativeFairWindow<T extends { id: string }>(
  input: ComparativeFairWindowInput<T>,
): ComparativeFairWindowResult<T> {
  const candidates = input.candidates ?? [];
  const slots = Math.min(
    candidates.length,
    Math.max(0, clampInt(input.slots, 0)),
  );
  const armsPerCandidate = candidates.map((candidate) =>
    normalizeArms(input.armsOf(candidate)),
  );

  if (slots === 0) {
    return {
      order: [],
      armCounts: [],
      balanced: false,
      activeArms: [],
      starvedArms: [],
    };
  }

  const activeArms = [...new Set(armsPerCandidate.flat())].sort((a, b) => a - b);
  const selected: number[] = [];
  const chosen = new Set<number>();

  if (activeArms.length < MIN_COMPARATIVE_ARMS) {
    for (let index = 0; index < slots; index += 1) {
      selected.push(index);
      chosen.add(index);
    }
    const counts = new Array<number>(Math.max(0, ...activeArms) + 1).fill(0);
    for (const index of selected) {
      for (const arm of armsPerCandidate[index] ?? []) {
        counts[arm] = (counts[arm] ?? 0) + 1;
      }
    }
    const order = selected.map((index) => candidates[index] as T);
    for (let index = 0; index < candidates.length; index += 1) {
      if (chosen.has(index)) continue;
      order.push(candidates[index] as T);
    }
    return {
      order,
      armCounts: counts,
      balanced: false,
      activeArms,
      starvedArms: activeArms.slice(),
    };
  }

  const halfBudget = Math.max(1, Math.floor(slots / 2));
  const rawTarget = clampInt(input.maxFairPerArm, halfBudget);
  const maxFairPerArm = Math.min(halfBudget, Math.max(1, rawTarget));

  const counts = new Array<number>(Math.max(0, ...activeArms) + 1).fill(0);
  const candidatesForArm = new Map<number, number[]>();
  for (const arm of activeArms) candidatesForArm.set(arm, []);
  for (let index = 0; index < candidates.length; index += 1) {
    for (const arm of armsPerCandidate[index] ?? []) {
      candidatesForArm.get(arm)?.push(index);
    }
  }

  /**
   * Highest-ranked remaining candidate for one arm.
   *
   * Preference order:
   *  1. a single-arm candidate for that arm — it does not consume another
   *     arm's fairness budget;
   *  2. a multi-arm candidate none of whose *other* arms is already at the cap,
   *     so an already-satisfied arm is not unnecessarily boosted;
   *  3. any remaining candidate (the only way to satisfy the starved arm).
   */
  const bestForArm = (arm: number): number => {
    const pool = candidatesForArm.get(arm) ?? [];
    let cleanFallback = -1;
    let anyFallback = -1;
    for (const index of pool) {
      if (chosen.has(index)) continue;
      const arms = armsPerCandidate[index] ?? [];
      if (arms.length === 1 && arms[0] === arm) return index;
      if (anyFallback === -1) anyFallback = index;
      const boostsCappedArm = arms.some(
        (other) => other !== arm && (counts[other] ?? 0) >= maxFairPerArm,
      );
      if (!boostsCappedArm && cleanFallback === -1) cleanFallback = index;
    }
    if (cleanFallback !== -1) return cleanFallback;
    return anyFallback;
  };

  while (selected.length < slots) {
    let lowest = Number.POSITIVE_INFINITY;
    for (const arm of activeArms) {
      const count = counts[arm] ?? 0;
      if (count < lowest) lowest = count;
    }
    if (!Number.isFinite(lowest) || lowest >= maxFairPerArm) break;

    let targetArm = -1;
    let targetIndex = -1;
    for (const arm of activeArms) {
      if ((counts[arm] ?? 0) > lowest) continue;
      const index = bestForArm(arm);
      if (index === -1) continue;
      // Ties on the starved count go to the highest-ranked remaining candidate.
      if (targetArm === -1 || index < targetIndex) {
        targetArm = arm;
        targetIndex = index;
      }
    }
    if (targetArm === -1 || targetIndex === -1) break;

    selected.push(targetIndex);
    chosen.add(targetIndex);
    for (const arm of armsPerCandidate[targetIndex] ?? []) {
      counts[arm] = (counts[arm] ?? 0) + 1;
    }
  }

  // Fill the rest in original global score order.
  for (let index = 0; index < candidates.length && selected.length < slots; index += 1) {
    if (chosen.has(index)) continue;
    selected.push(index);
    chosen.add(index);
    for (const arm of armsPerCandidate[index] ?? []) {
      counts[arm] = (counts[arm] ?? 0) + 1;
    }
  }

  const order = selected.map((index) => candidates[index] as T);
  for (let index = 0; index < candidates.length; index += 1) {
    if (chosen.has(index)) continue;
    order.push(candidates[index] as T);
  }

  const starvedArms = activeArms.filter((arm) => {
    const available = candidatesForArm.get(arm)?.length ?? 0;
    return (counts[arm] ?? 0) < Math.min(maxFairPerArm, available);
  });

  return {
    order,
    armCounts: counts.slice(0, Math.max(0, ...activeArms) + 1),
    balanced: starvedArms.length === 0,
    activeArms,
    starvedArms,
  };
}
