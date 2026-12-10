/**
 * Wave 35 Leaf Tier D — bridge-name grounding (GBR, arXiv:2612.06892).
 *
 * A Heavy Mode round names the bridge entity the question never states ("the
 * studio that distributed it"), and a graph walk may then retrieve *any* entity
 * whose label falls out of a fuzzy surface match. Two failure modes follow:
 *
 * 1. **Hub collapse** — a common surface ("the studio", "the board") resolves to
 *    the most-mentioned entity in the corpus, which is a hub, not the bridge: it
 *    is mentioned everywhere, so it connects everything and answers nothing.
 * 2. **Prose-only grounding** — the passages arrive in retrieval-score order, so
 *    hop 3 can appear before hop 1 and a reader (or a downstream judge) cannot
 *    reconstruct the chain.
 *
 * GBR (arXiv:2612.06892) fixes both without a label: a generated bridge name is
 * only grounded against the `subject_mentions` index when its document frequency
 * is *rare enough to be a bridge* (`minDf..maxDf`, default `1..5`), preferring an
 * exact normalized match over a token-subset match, and de-duplicated per entity.
 * {@link orderByChainCitation} then re-orders the grounded passages by the hop
 * (`roundOf`) and the position inside the hop they were cited at, so the window
 * reads as a chain.
 *
 * Pure and deterministic: no clock, no randomness, no I/O, no model call, no
 * dataset name, no environment variable.
 */

/** Default lower document-frequency bound: a bridge is mentioned at least once. */
export const DEFAULT_MIN_DOC_FREQ = 1;
/** Default upper bound: above it a surface is a hub, not a bridge. */
export const DEFAULT_MAX_DOC_FREQ = 5;
/** Default number of grounded bridge names returned. */
export const DEFAULT_MAX_BRIDGE_HITS = 6;
/** Minimum token count of a safe token-subset match. */
const MIN_SUBSET_TOKENS = 2;

// ---------------------------------------------------------------------------
// Deterministic coercion helpers
// ---------------------------------------------------------------------------

/** Code-unit comparison — locale-independent, so ordering is reproducible. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = Math.floor(finiteOr(value, fallback));
  if (number < min) return min;
  if (number > max) return max;
  return number;
}

/**
 * Index-normalized surface: NFKC, case-folded, whitespace collapsed, surrounding
 * quotes and trailing sentence punctuation stripped. The same form is applied to
 * both the generated name and the index row, so an exact match is a comparison of
 * identical strings rather than a fuzzy score.
 */
function normalizeSurface(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d"']/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[\s.,;:!?()[\]{}]+|[\s.,;:!?()[\]{}]+$/gu, "")
    .trim();
}

/** Content tokens of one normalized surface (`[a-z0-9]` groups). */
function surfaceTokens(normalized: string): string[] {
  return normalized.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [];
}

// ---------------------------------------------------------------------------
// Bridge-name grounding
// ---------------------------------------------------------------------------

/** One `subject_mentions` row as the grounder sees it. */
export interface BridgeNameIndexEntry {
  entityId: string;
  /** Human-readable surface the entity is known by. */
  surface: string;
  /** Index-normalized form of {@link surface}. */
  normalized: string;
  /** Number of documents mentioning the entity. */
  docFreq: number;
}

/** One grounded bridge name. */
export interface GroundedBridgeName {
  entityId: string;
  surface: string;
  normalized: string;
  docFreq: number;
  /** True for an exact normalized match, false for a token-subset match. */
  exact: boolean;
  /** The generated name that grounded this row. */
  matched: string;
}

export interface GroundBridgeNamesOptions {
  /** Bridge names a Heavy Mode round proposed. */
  named: readonly string[];
  /** `subject_mentions` rows in scope. */
  index: readonly BridgeNameIndexEntry[];
  /** Lower document-frequency bound; defaults to `1`. */
  minDf?: number;
  /** Upper document-frequency bound; defaults to `5`. */
  maxDf?: number;
  /** Maximum grounded names returned; defaults to `6`. */
  maxHits?: number;
}

/**
 * Grounds proposed bridge names against the `subject_mentions` index.
 *
 * Each index row is eligible only when `docFreq` lies inside
 * `[minDf, maxDf]` — a surface mentioned in more than `maxDf` documents is a hub
 * (it would connect everything, so it grounds nothing), and a surface mentioned
 * in fewer than `minDf` documents is not in the corpus at all. Among the eligible
 * rows the matcher prefers, per entity, an exact normalized match; when no exact
 * match exists a safe token-subset match is accepted, where *every* token of the
 * generated name appears in the row and the generated name has at least
 * {@link MIN_SUBSET_TOKENS} tokens ("Aurel scanners" ⊂ "Aurel scanners
 * qualification run"). A single shared token is too weak to ground anything.
 *
 * Rows are de-duplicated by `entityId` (the best match wins) and sorted by
 * `(exact desc, docFreq asc, entityId asc)`, so a rare exact bridge always precedes
 * a common subset hit, then truncated to `maxHits`.
 */
export function groundBridgeNames(options: GroundBridgeNamesOptions): GroundedBridgeName[] {
  const maxHits = clampInt(options.maxHits, 0, 64, DEFAULT_MAX_BRIDGE_HITS);
  if (maxHits === 0) return [];
  const minDf = clampInt(options.minDf, 0, Number.MAX_SAFE_INTEGER, DEFAULT_MIN_DOC_FREQ);
  const maxDf = clampInt(
    options.maxDf,
    minDf,
    Number.MAX_SAFE_INTEGER,
    Math.max(minDf, DEFAULT_MAX_DOC_FREQ),
  );

  const named: Array<{ normalized: string; tokens: Set<string> }> = [];
  const seenNamed = new Set<string>();
  for (const entry of options.named ?? []) {
    const normalized = normalizeSurface(entry);
    if (normalized.length === 0 || seenNamed.has(normalized)) continue;
    seenNamed.add(normalized);
    named.push({ normalized, tokens: new Set(surfaceTokens(normalized)) });
  }
  if (named.length === 0) return [];

  const byEntity = new Map<string, GroundedBridgeName>();
  for (const row of options.index ?? []) {
    if (row === null || typeof row !== "object") continue;
    const entityId = String(row.entityId ?? "").trim();
    if (entityId.length === 0) continue;
    const docFreq = Math.floor(finiteOr(row.docFreq, 0));
    if (docFreq < minDf || docFreq > maxDf) continue;
    const normalized = normalizeSurface(row.normalized || row.surface);
    if (normalized.length === 0) continue;
    const rowTokens = new Set(surfaceTokens(normalized));

    let best: GroundedBridgeName | undefined;
    for (const candidate of named) {
      const exact = candidate.normalized === normalized;
      const subset =
        !exact &&
        candidate.tokens.size >= MIN_SUBSET_TOKENS &&
        [...candidate.tokens].every((token) => rowTokens.has(token));
      if (!exact && !subset) continue;
      const hit: GroundedBridgeName = {
        entityId,
        surface: String(row.surface ?? "").trim(),
        normalized,
        docFreq,
        exact,
        matched: candidate.normalized,
      };
      if (best === undefined || betterHit(hit, best)) best = hit;
    }
    if (best === undefined) continue;
    const previous = byEntity.get(entityId);
    if (previous === undefined || betterHit(best, previous)) byEntity.set(entityId, best);
  }

  return [...byEntity.values()]
    .sort((a, b) => {
      if (a.exact !== b.exact) return a.exact ? -1 : 1;
      if (a.docFreq !== b.docFreq) return a.docFreq - b.docFreq;
      return compareCodeUnits(a.entityId, b.entityId);
    })
    .slice(0, maxHits);
}

/** Exactness first, then rarity, then id — the same order the output uses. */
function betterHit(a: GroundedBridgeName, b: GroundedBridgeName): boolean {
  if (a.exact !== b.exact) return a.exact;
  if (a.docFreq !== b.docFreq) return a.docFreq < b.docFreq;
  return compareCodeUnits(a.entityId, b.entityId) < 0;
}

// ---------------------------------------------------------------------------
// Chain-citation ordering
// ---------------------------------------------------------------------------

/**
 * Orders grounded passages into hop order.
 *
 * GBR's second half: a grounded bridge passage is only useful at the position of
 * the hop it grounds, so the window must read hop 1 → hop 2 → hop 3 rather than
 * in retrieval-score order. Items sort by `(roundOf asc, positionOf asc,
 * originalIndex asc)` — the original index breaks ties, so the order is total and
 * the input is never mutated. A non-finite `roundOf` / `positionOf` sorts last
 * (`+Infinity`) instead of corrupting the comparison.
 */
export function orderByChainCitation<T>(
  items: readonly T[],
  roundOf: (item: T) => number,
  positionOf: (item: T) => number,
): T[] {
  const decorated = items.map((item, index) => ({
    item,
    index,
    round: finiteOr(roundOf(item), Number.POSITIVE_INFINITY),
    position: finiteOr(positionOf(item), Number.POSITIVE_INFINITY),
  }));
  decorated.sort((a, b) => {
    if (a.round !== b.round) return a.round < b.round ? -1 : 1;
    if (a.position !== b.position) return a.position < b.position ? -1 : 1;
    return a.index - b.index;
  });
  return decorated.map((entry) => entry.item);
}
