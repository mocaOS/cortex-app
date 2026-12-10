/**
 * Wave 35 Leaf Tier D — post-selection organizers (StructRAG / TCC-RAG).
 *
 * Once the evidence budget is filled, the *order* and the *coverage* of the
 * window still decide whether a fused answer is answerable. Two structural
 * questions recur on the Wave 34 dumps:
 *
 * 1. **Aspect completeness** — a multi-entity, multi-aspect question ("compare
 *    the price and the lead time of A, B and C") needs one cell per
 *    `(entity, aspect)` pair; a window filled by score holds three passages about
 *    the cheapest entity's price and none about its lead time. StructRAG's
 *    organizer assigns each candidate to its cell and picks one passage per cell
 *    before filling the remaining slots by score.
 * 2. **Temporal supersession** — a question about a change over time needs the
 *    earliest anchor, the latest anchor and every explicit supersession pair in
 *    chronological order (TCC-RAG), or the window states a stale value as the
 *    current one.
 *
 * Both organizers are **permutation-only**: they re-order (and thereby
 * prioritize) the candidates the caller already retrieved. They never invent an
 * id, never duplicate one and never select outside the candidate list — a cell the
 * caller failed to retrieve stays *missing* and is reported, so a downstream pass
 * can see the gap instead of a fabricated fill.
 *
 * Pure and deterministic: no clock, no randomness, no I/O, no model call, no
 * dataset name, no environment variable.
 */

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Non-negative integer slot budget (`0` when unusable). */
function clampSlots(value: unknown): number {
  const number = Math.floor(finiteOr(value, 0));
  return number > 0 ? number : 0;
}

/** Trimmed, case-folded cell label (`""` when the value names nothing). */
function normalizeLabel(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

/** Score used for ordering: non-finite scores sort last. */
function scoreOf(value: unknown): number {
  return finiteOr(value, Number.NEGATIVE_INFINITY);
}

/**
 * Descending score comparison with a stable input-index tie-break.
 *
 * Comparing the two scores directly (rather than their difference) keeps a
 * `NaN`-scored candidate out of the head of the window: a `NaN` score becomes
 * `-Infinity`, and any finite score compares strictly ahead of it, while two
 * unusable scores tie by input order. A `delta`-based comparison fails exactly
 * there — both `0.9 - (-Infinity)` and `(-Infinity) - 0.9` are infinite, so
 * `Number.isFinite(delta)` rejects the pair and the candidate keeps its input
 * index, which is index 0 for the first candidate.
 */
function compareByScoreDescending(
  a: { score: number },
  b: { score: number },
  indexA: number,
  indexB: number,
): number {
  const sa = scoreOf(a.score);
  const sb = scoreOf(b.score);
  if (sa !== sb) return sa > sb ? -1 : 1;
  return indexA - indexB;
}

// ---------------------------------------------------------------------------
// Aspect × entity matrix
// ---------------------------------------------------------------------------

/** One candidate as the aspect organizer sees it. */
export interface AspectCandidate {
  id: string;
  /** Ranking score inside the caller's own scale (higher is better). */
  score: number;
  /** Entity the passage is about; matched case-insensitively. */
  entity?: string;
  /** Aspect / facet the passage answers; matched case-insensitively. */
  aspect?: string;
  /** Optional valid-time anchor (unused here, accepted for passthrough). */
  validAtMs?: number;
}

/** One filled matrix cell. */
export interface AspectCell {
  entity: string;
  aspect: string;
  candidateId: string;
}

export interface AspectMatrixOptions {
  /** Entity axis, in the order the caller wants it presented. */
  entities: readonly string[];
  /** Aspect axis, in the order the caller wants it presented. */
  aspects: readonly string[];
  /** Evidence slots the window may hold. */
  slots: number;
}

export interface AspectMatrixResult<T> {
  /** The permuted, truncated window — a subset of `candidates`, no duplicates. */
  order: T[];
  /** One entry per filled cell, in `entities × aspects` order. */
  cells: AspectCell[];
  filledCells: number;
  /** Cells the candidate list could not fill — reported, never invented. */
  missingCells: number;
  /** Cell keys (`entity\u0000aspect`) that stayed empty, in axis order. */
  missing: string[];
}

/**
 * Assigns candidates to an `entities × aspects` matrix and orders the window.
 *
 * Every candidate whose normalized `entity` and `aspect` both match an axis
 * label lands in that cell; each cell keeps its highest-scored distinct candidate
 * (ties keep the caller's input order). The output order is the filled cells in
 * `entities × aspects` order — one passage per covered cell *first*, so a
 * high-scoring entity cannot monopolize the head of the window — followed by the
 * remaining candidates by `(score desc, input order)` until `slots` is reached.
 *
 * Permutation-only guarantees: `order` is a subsequence of `candidates` (same
 * object identities, each at most once) of length `min(slots, candidates.length)`.
 * A cell no candidate covers is *missing* and reported; it is never filled with a
 * neighbour from another cell. Non-finite scores sort last; `slots <= 0` returns
 * an empty window with every cell missing.
 */
export function assembleAspectEntityMatrix<T extends AspectCandidate>(
  candidates: readonly T[],
  options: AspectMatrixOptions,
): AspectMatrixResult<T> {
  const slots = clampSlots(options.slots);
  const entities: Array<{ label: string; key: string }> = [];
  const seenEntities = new Set<string>();
  for (const entity of options.entities ?? []) {
    const label = String(entity ?? "").trim();
    const key = normalizeLabel(label);
    if (key.length === 0 || seenEntities.has(key)) continue;
    seenEntities.add(key);
    entities.push({ label, key });
  }
  const aspects: Array<{ label: string; key: string }> = [];
  const seenAspects = new Set<string>();
  for (const aspect of options.aspects ?? []) {
    const label = String(aspect ?? "").trim();
    const key = normalizeLabel(label);
    if (key.length === 0 || seenAspects.has(key)) continue;
    seenAspects.add(key);
    aspects.push({ label, key });
  }

  const byCell = new Map<string, number>();
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index] as T;
    const entityKey = normalizeLabel(candidate.entity);
    const aspectKey = normalizeLabel(candidate.aspect);
    if (!seenEntities.has(entityKey) || !seenAspects.has(aspectKey)) continue;
    const cellKey = `${entityKey}\u0000${aspectKey}`;
    const previous = byCell.get(cellKey);
    if (
      previous === undefined ||
      scoreOf(candidate.score) > scoreOf((candidates[previous] as T).score)
    ) {
      byCell.set(cellKey, index);
    }
  }

  const cells: AspectCell[] = [];
  const chosen: number[] = [];
  const chosenSet = new Set<number>();
  const missing: string[] = [];
  for (const entity of entities) {
    for (const aspect of aspects) {
      const index = byCell.get(`${entity.key}\u0000${aspect.key}`);
      if (index === undefined) {
        missing.push(`${entity.key}\u0000${aspect.key}`);
        continue;
      }
      cells.push({
        entity: entity.label,
        aspect: aspect.label,
        candidateId: (candidates[index] as T).id,
      });
      if (chosenSet.has(index)) continue;
      chosenSet.add(index);
      chosen.push(index);
    }
  }

  const totalCells = entities.length * aspects.length;
  const order: T[] = [];
  for (const index of chosen) {
    if (order.length >= slots) break;
    order.push(candidates[index] as T);
  }
  const rest = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter((entry) => !chosenSet.has(entry.index))
    .sort((a, b) => compareByScoreDescending(a.candidate, b.candidate, a.index, b.index));
  for (const entry of rest) {
    if (order.length >= slots) break;
    order.push(entry.candidate);
  }

  return {
    order,
    cells,
    filledCells: cells.length,
    missingCells: Math.max(0, totalCells - cells.length),
    missing,
  };
}

// ---------------------------------------------------------------------------
// Change-point timeline
// ---------------------------------------------------------------------------

/** One dated candidate as the timeline organizer sees it. */
export interface TimedCandidate {
  id: string;
  score: number;
  /** Valid-time anchor in epoch milliseconds; absent means undated. */
  validAtMs?: number;
}

/** One explicit supersession: `newer` replaces `older`. */
export interface SupersessionPair {
  newer: string;
  older: string;
}

export interface ChangePointTimelineOptions {
  /** Evidence slots the window may hold. */
  slots: number;
  /**
   * Explicit change points: the `older` value is superseded by the `newer` one,
   * so a timeline must cite the older before the newer.
   */
  supersedes?: readonly SupersessionPair[];
}

export interface ChangePointTimelineResult<T> {
  /** The permuted, truncated window — a subset of `candidates`, no duplicates. */
  order: T[];
  /** Earliest dated anchor id (absent when nothing is dated). */
  firstId: string | undefined;
  /**
   * Latest dated anchor id (absent when nothing is dated).
   *
   * {@link firstId} / {@link lastId} name the timestamp extremes; when an
   * explicit supersession reverses those timestamps, `order` follows the
   * supersession chain instead (the chain's head leads).
   */
  lastId: string | undefined;
  /** Superseded / superseding ids cited in chronological order. */
  changePointIds: string[];
}

/**
 * Orders a window into a change-point timeline.
 *
 * Dated candidates are ordered by `validAtMs` (ties keep the caller's input
 * order). The window then prioritizes, in this order:
 *
 * 1. the **earliest** anchor (`first`) — the state before any change — unless it
 *    is itself part of a supersession chain, where the chain's topological head
 *    is the true beginning;
 * 2. every id named by an explicit `supersedes` pair, topologically ordered
 *    (`older` before `newer`, and a chain `x -> y -> z` reads `x, y, z`) — a
 *    change point is only readable as a transition, so an explicit edge always
 *    beats a timestamp; independent change points stay chronological, and an
 *    undated member of a pair is cited after the dated ones;
 * 3. the **latest** anchor (`last`) — the current state;
 * 4. the remaining candidates by `(score desc, input order)` until `slots`.
 *
 * Permutation-only: `order` is a subsequence of `candidates` (same object
 * identities, each at most once) of length `min(slots, candidates.length)`. A
 * `supersedes` pair that names an id outside the candidate list is ignored
 * (never fetched, never invented). `slots <= 0` returns an empty window.
 */
export function assembleChangePointTimeline<T extends TimedCandidate>(
  candidates: readonly T[],
  options: ChangePointTimelineOptions,
): ChangePointTimelineResult<T> {
  const slots = clampSlots(options.slots);
  const indexById = new Map<string, number>();
  for (let index = 0; index < candidates.length; index += 1) {
    const id = String((candidates[index] as T).id ?? "").trim();
    if (id.length === 0 || indexById.has(id)) continue;
    indexById.set(id, index);
  }

  const dated: number[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const validAtMs = (candidates[index] as T).validAtMs;
    if (typeof validAtMs === "number" && Number.isFinite(validAtMs)) dated.push(index);
  }
  dated.sort((a, b) => {
    const delta =
      ((candidates[a] as T).validAtMs as number) - ((candidates[b] as T).validAtMs as number);
    if (delta !== 0) return delta < 0 ? -1 : 1;
    return a - b;
  });

  const firstId = dated.length > 0 ? (candidates[dated[0] as number] as T).id : undefined;
  const lastId =
    dated.length > 0 ? (candidates[dated[dated.length - 1] as number] as T).id : undefined;

  const priority: number[] = [];
  const chosen = new Set<number>();
  const pushIndex = (index: number): void => {
    if (chosen.has(index)) return;
    chosen.add(index);
    priority.push(index);
  };

  // Explicit supersession members, oldest first. A pair member that is undated
  // sorts after every dated change point but keeps its pair's relative order.
  const pairs: Array<{ older: number; newer: number }> = [];
  for (const pair of options.supersedes ?? []) {
    if (pair === null || typeof pair !== "object") continue;
    const older = indexById.get(String(pair.older ?? "").trim());
    const newer = indexById.get(String(pair.newer ?? "").trim());
    if (older === undefined || newer === undefined || older === newer) continue;
    pairs.push({ older, newer });
  }
  const pairMembers = new Set<number>();
  for (const pair of pairs) {
    pairMembers.add(pair.older);
    pairMembers.add(pair.newer);
  }
  /** Chronological order of change points: dated first, then input order. */
  const byTime = (a: number, b: number): number => {
    const timeA = (candidates[a] as T).validAtMs;
    const timeB = (candidates[b] as T).validAtMs;
    const datedA = typeof timeA === "number" && Number.isFinite(timeA);
    const datedB = typeof timeB === "number" && Number.isFinite(timeB);
    if (datedA && datedB && timeA !== timeB) return (timeA as number) < (timeB as number) ? -1 : 1;
    if (datedA !== datedB) return datedA ? -1 : 1;
    return a - b;
  };
  // A pair's older member must precede its newer member even when the newer one
  // carries an earlier timestamp (a correction recorded out of order), and a
  // *chain* `x -> y -> z` must read `x, y, z` throughout: `y` supersedes `x` and
  // is superseded by `z`, so no timestamp can place `y` outside its chain. A
  // single-step "pull the older partner forward" pass is not enough — it emits
  // `y, z, x` for reversed timestamps — so the change points are ordered by a
  // Kahn topological sort over the supersession edges.
  const members = [...pairMembers];
  const indegree = new Map<number, number>();
  const successors = new Map<number, number[]>();
  for (const index of members) {
    indegree.set(index, 0);
    successors.set(index, []);
  }
  for (const pair of pairs) {
    const list = successors.get(pair.older) ?? [];
    if (list.includes(pair.newer)) continue;
    list.push(pair.newer);
    successors.set(pair.older, list);
    indegree.set(pair.newer, (indegree.get(pair.newer) ?? 0) + 1);
  }
  // Frontier priority is chronological, so independent change points (no edge
  // between them) still read oldest-first while chained ones keep their edge
  // order.
  const frontier: number[] = members
    .filter((index) => (indegree.get(index) ?? 0) === 0)
    .sort(byTime);
  const ordered: number[] = [];
  const emitted = new Set<number>();
  while (frontier.length > 0) {
    const index = frontier.shift() as number;
    if (emitted.has(index)) continue;
    emitted.add(index);
    ordered.push(index);
    for (const successor of (successors.get(index) ?? []).slice().sort(byTime)) {
      const remaining = (indegree.get(successor) ?? 0) - 1;
      indegree.set(successor, remaining);
      if (remaining <= 0 && !emitted.has(successor)) {
        frontier.push(successor);
        frontier.sort(byTime);
      }
    }
  }
  // A supersession cycle has no topological order; its residue is appended
  // chronologically (deterministic, never dropped).
  for (const index of members.filter((entry) => !emitted.has(entry)).sort(byTime)) {
    emitted.add(index);
    ordered.push(index);
  }

  // The earliest anchor leads the window — unless it is itself part of a
  // supersession chain, where the chain's own head is the true beginning (a
  // superseded state can never be cited before the state it replaces).
  const earliestAnchor = dated.length > 0 ? (dated[0] as number) : undefined;
  const chain = new Set(ordered);
  if (earliestAnchor !== undefined && !chain.has(earliestAnchor)) pushIndex(earliestAnchor);
  for (const index of ordered) pushIndex(index);
  const changePointIds = ordered.map((index) => (candidates[index] as T).id);

  if (dated.length > 0) pushIndex(dated[dated.length - 1] as number);

  const order: T[] = [];
  for (const index of priority) {
    if (order.length >= slots) break;
    order.push(candidates[index] as T);
  }
  const rest = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter((entry) => !chosen.has(entry.index))
    .sort((a, b) => compareByScoreDescending(a.candidate, b.candidate, a.index, b.index));
  for (const entry of rest) {
    if (order.length >= slots) break;
    order.push(entry.candidate);
  }

  return { order, firstId, lastId, changePointIds };
}
