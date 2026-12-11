/**
 * Wave 36 (D4) — GlobalRAG on-topic facet / theme cluster coverage.
 *
 * Wave 35's cross-document synthesis dump shows the exact failure this module
 * exists to stop: a cluster-coverage ("novelty") reorder over a `grid` question
 * pulled an `archive` document and an `orbital` document into the window,
 * because "covers a theme nobody covered yet" was the only criterion and both
 * documents were, genuinely, about a theme nobody had covered. Cluster coverage
 * must therefore be **hard-gated by on-topic membership**: a document that is
 * not on-topic for the question can never earn a slot by novelty. Coverage
 * distributes the *evidence for this question* across its facets; it does not
 * widen the question.
 *
 * {@link selectPredicateClusterCoverage} implements that as a three-stage
 * selector over an already score-ordered pool:
 *
 *  1. pin the top `pinTop` (default `1`) candidates, so the anchor passage keeps
 *     rank 1 and the window is never re-anchored by a coverage term;
 *  2. greedily add the best candidate whose `onTopicScoreOf` clears
 *     `minOnTopicScore` and that covers a cluster
 *     (`claim_facets` / entity themes / domain facets) not represented yet,
 *     until every covered on-topic cluster has one representative or the window
 *     is full;
 *  3. fill the rest in original global score order.
 *
 * The output is a strict permutation of the input — no id is invented, dropped
 * or duplicated, and the input array is never mutated. Ties resolve to the lower
 * input index, and every non-finite on-topic score (`NaN`, `±Infinity`) counts
 * as off-topic at any threshold, so a broken score can never be promoted by
 * coverage.
 *
 * Pure and deterministic: no model, no network, no clock, no randomness.
 */

/** Default on-topic floor: below this a document may fill but never promote. */
export const DEFAULT_MIN_ON_TOPIC_SCORE = 0.25;

function clampInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.floor(value);
}

/**
 * On-topic score sanitisation: every non-finite value (`NaN`, `±Infinity`) maps
 * to `-Infinity`, so it can never clear the gate even when a caller sets
 * `minOnTopicScore <= 0`. Only a finite score is a usable on-topic signal.
 */
function onTopicValue(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return Number.NEGATIVE_INFINITY;
  }
  return value;
}

/** Deterministic cluster identity: NFKC, casefolded, whitespace collapsed. */
function clusterKey(value: string): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function clustersOfCandidate(raw: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const cluster of raw ?? []) {
    const key = clusterKey(cluster);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export interface PredicateClusterCoverageInput<T extends { id: string }> {
  /** Candidates in global score order (rank 0 first). */
  candidates: readonly T[];
  /** Clusters (facets / themes / domain facets) the candidate covers. */
  clustersOf: (candidate: T) => readonly string[];
  /** On-topic score in `[0, 1]`; below `minOnTopicScore` the candidate is gated. */
  onTopicScoreOf: (candidate: T) => number;
  /** Hard on-topic floor; defaults to {@link DEFAULT_MIN_ON_TOPIC_SCORE}. */
  minOnTopicScore?: number;
  /** Window width. */
  slots: number;
  /** Top candidates pinned in order; defaults to `1`. */
  pinTop?: number;
}

export interface PredicateClusterCoverageResult<T> {
  /** The window first, then every remaining candidate in original order. */
  order: T[];
  /** Ids selected into the window, in selection order (pinned first). */
  selectedIds: string[];
  /** Clusters represented in the window, in first-seen order. */
  coveredClusters: string[];
  /** Clusters that only on-topic candidates carry and nobody selected covers. */
  uncoveredClusters: string[];
  /** Ids gated by the on-topic floor (they may still fill a spare slot). */
  offTopicRejectedIds: string[];
  /** Ids pinned by `pinTop`, in input order. */
  pinnedIds: string[];
}

/**
 * GlobalRAG on-topic cluster coverage window.
 *
 * See the module header for the three stages. `slots <= 0` and an empty pool
 * both return an empty order. Off-topic candidates are recorded in
 * `offTopicRejectedIds`; they are never selected by the coverage stage, but the
 * final fill may still use them, exactly like any other spare-slot candidate.
 */
export function selectPredicateClusterCoverage<T extends { id: string }>(
  input: PredicateClusterCoverageInput<T>,
): PredicateClusterCoverageResult<T> {
  const candidates = input.candidates ?? [];
  const slots = Math.min(
    candidates.length,
    Math.max(0, clampInt(input.slots, 0)),
  );
  if (slots === 0) {
    return {
      order: [],
      selectedIds: [],
      coveredClusters: [],
      uncoveredClusters: [],
      offTopicRejectedIds: [],
      pinnedIds: [],
    };
  }

  const rawMin = input.minOnTopicScore;
  const minOnTopicScore =
    rawMin === undefined || !Number.isFinite(rawMin) ? DEFAULT_MIN_ON_TOPIC_SCORE : rawMin;

  const clusters = candidates.map((candidate) =>
    clustersOfCandidate(input.clustersOf(candidate)),
  );
  const onTopic = candidates.map((candidate) => onTopicValue(input.onTopicScoreOf(candidate)));
  const isOnTopic = onTopic.map((score) => score >= minOnTopicScore);

  const pinTop = Math.min(slots, Math.max(0, clampInt(input.pinTop, 1)));

  const selected: number[] = [];
  const chosen = new Set<number>();
  for (let index = 0; index < pinTop; index += 1) {
    selected.push(index);
    chosen.add(index);
  }

  const covered = new Set<string>();
  for (const index of selected) {
    for (const cluster of clusters[index] ?? []) covered.add(cluster);
  }

  // Clusters that on-topic evidence already carries: the coverage target.
  const targetClusters: string[] = [];
  const targetSeen = new Set<string>();
  for (let index = 0; index < candidates.length; index += 1) {
    if (!isOnTopic[index]) continue;
    for (const cluster of clusters[index] ?? []) {
      if (targetSeen.has(cluster)) continue;
      targetSeen.add(cluster);
      targetClusters.push(cluster);
    }
  }

  while (selected.length < slots) {
    let bestIndex = -1;
    let bestGain = 0;
    for (let index = 0; index < candidates.length; index += 1) {
      if (chosen.has(index)) continue;
      if (!isOnTopic[index]) continue; // hard on-topic gate
      let gain = 0;
      for (const cluster of clusters[index] ?? []) {
        if (covered.has(cluster)) continue;
        gain += 1;
      }
      if (gain <= 0) continue;
      if (bestIndex === -1 || gain > bestGain) {
        bestIndex = index;
        bestGain = gain;
      }
    }
    if (bestIndex === -1) break;
    selected.push(bestIndex);
    chosen.add(bestIndex);
    for (const cluster of clusters[bestIndex] ?? []) covered.add(cluster);
  }

  // Fill the remaining slots in original global score order.
  for (let index = 0; index < candidates.length && selected.length < slots; index += 1) {
    if (chosen.has(index)) continue;
    selected.push(index);
    chosen.add(index);
    for (const cluster of clusters[index] ?? []) covered.add(cluster);
  }

  const order = selected.map((index) => candidates[index] as T);
  for (let index = 0; index < candidates.length; index += 1) {
    if (chosen.has(index)) continue;
    order.push(candidates[index] as T);
  }

  const coveredClusters: string[] = [];
  const seenCovered = new Set<string>();
  for (const index of selected) {
    for (const cluster of clusters[index] ?? []) {
      if (seenCovered.has(cluster)) continue;
      seenCovered.add(cluster);
      coveredClusters.push(cluster);
    }
  }

  const uncoveredClusters = targetClusters.filter((cluster) => !covered.has(cluster));
  const offTopicRejectedIds: string[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (isOnTopic[index]) continue;
    offTopicRejectedIds.push((candidates[index] as T).id);
  }

  return {
    order,
    selectedIds: selected.map((index) => (candidates[index] as T).id),
    coveredClusters,
    uncoveredClusters,
    offTopicRejectedIds,
    pinnedIds: selected.slice(0, pinTop).map((index) => (candidates[index] as T).id),
  };
}
