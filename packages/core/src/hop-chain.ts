/**
 * Provenance-conditioned 2-hop passage-chain scoring (zero LLM calls).
 *
 * A single-passage cross-encoder is blind to a fact that is only answerable by
 * *composing* two passages: the passage that names the decision and the passage
 * that carries the number. Both score mid-pack in isolation, so neither reaches
 * the final context window even though the pair settles the question.
 *
 * Two published mechanisms are implemented here, on the same `Reranker`
 * contract so Tiers A (built-in CPU), B (local ONNX), C (GPU) and D
 * (relation-grounded graph) all get the lift:
 *
 * 1. Ontology-RAG Lemma 1 (arXiv:2612.05414) — score the second hop
 *    `p2` twice: once against the bare query and once against the query
 *    conditioned on the bridge context `pi(p2)` derived from the first hop.
 *    `max(CE(q, p2), 0.95 * CE(q [Bridge context - pi(p2)], p2))`.
 * 2. **SHREK** (arXiv:2611.35414) — joint 2-hop passage-chain scoring: one
 *    cross-encoder call over the concatenation `p1 (+) p2`, strictly depth 2.
 *
 * Two gold-free structural helpers ride along for the deep (3- and 4-hop)
 * multi-hop pass, both pure and zero-LLM:
 *
 * 3. {@link computeSetFragmentation} — WikiSetRisk (arXiv:2612.09466)
 *    structural fragmentation of one selected set: an answer set whose internal
 *    edges do not even span it cannot support a compositional claim.
 * 4. {@link reserveHopLayerSlots} — ROPE-style hop-layer slot reservation: one
 *    slot per present hop layer before filling by global score, so hop 1 can
 *    never evict hop 3 / hop 4 from a five-slot window.
 *
 * GPU latency discipline (Gate G7): the lemma-1 bridged-`p2` documents and the
 * SHREK joint documents are packed into **one** `rerank` call of `2 * M`
 * documents (`M <= 2 * k`), so the whole lift costs a single HTTP round-trip
 * instead of `N` per-chain calls. Zero chains means zero reranker calls.
 *
 * Provenance is the whole point: a chain is only formed from an edge whose
 * *both* endpoints carry a verified sentence-level provenance quote, never from
 * bare co-occurrence, and never across a self-loop. Every score path is
 * fail-open — a reranker that throws degrades to the single-passage scores
 * instead of failing the query.
 *
 * No LLM is called anywhere in this module.
 */

import { extractMultiWindowExcerpt } from "./excerpt.ts";
import type { Reranker } from "./reranker.ts";

/** SHREK scores passage chains strictly at depth 2 (arXiv:2611.35414). */
export const HOP_CHAIN_DEPTH = 2;

/**
 * Ontology-RAG Lemma 1 bridge discount: a bridge-conditioned score can only
 * *replace* the bare score at 95% of its value, because the bridge header is
 * evidence from a different passage and must never fully outvote the query.
 */
export const LEMMA1_BRIDGE_DISCOUNT = 0.95;

/** Chain lift: `0.60 * chain + 0.40 * max(single)`. */
export const CHAIN_LIFT_WEIGHT = 0.6;

/** Residual weight kept on the best single-hop score (non-regression guard). */
export const SINGLE_PASSAGE_WEIGHT = 0.4;

/**
 * Minimum chain probability that may lift a successor at all.
 *
 * Below this floor the cross-encoder is effectively saying "this chain carries
 * no evidence", so the successor keeps its single-hop score untouched instead
 * of inheriting an inflated blend. Lexical Tier A (CPU) scores live on a
 * tighter scale than neural cross-encoder probabilities, hence the lower floor.
 */
const MIN_CHAIN_LIFT_FLOOR_CPU = 0.22;
const MIN_CHAIN_LIFT_FLOOR_NEURAL = 0.35;

/** Clean cap for the Ontology-RAG bridging context `pi(p2)`. */
const BRIDGE_CONTEXT_MAX_CHARS = 260;

/**
 * A bridge annotation is only appended while the source sentence is short
 * enough that the annotation cannot become the dominant content of `pi(p2)`.
 */
const BRIDGE_SUFFIX_MAX_SENTENCE_CHARS = 140;

/** Minimum room that must remain for the base context before annotating. */
const BRIDGE_SUFFIX_MIN_BASE_CHARS = 40;

/** Default per-passage excerpt budget handed to the cross-encoder. */
const DEFAULT_CHAIN_EXCERPT_CHARS = 900;

/** Prior blend: the successor matters slightly more than the predecessor. */
const PRIOR_SRC_WEIGHT = 0.35;
const PRIOR_DST_WEIGHT = 0.45;
/** Provenance-grounded relation edges are the stronger bridge kind. */
const PRIOR_RELATION_GROUNDED_BONUS = 0.12;
const PRIOR_SUBJECT_MENTION_BONUS = 0.04;

/**
 * Predicates that carry no grounded relation. A `relation_grounded` edge with
 * one of these (or no predicate at all) is a co-occurrence edge in disguise and
 * must never form a chain.
 */
const BARE_PREDICATES = new Set([
  "",
  "co_occurs",
  "cooccurs",
  "co-occurs",
  "co_occur",
  "cooccur",
  "co-occur",
  "cooccurrence",
  "co_occurrence",
  "co-occurrence",
]);

export type ChainBridgeKind = "subject_mention" | "relation_grounded";

/** A candidate passage as it arrived from recall, with its single-hop score. */
export interface ChainPassage {
  id: string;
  title?: string;
  content: string;
  singleScore: number;
}

/**
 * A verified provenance edge between two passages.
 *
 * `srcProvenanceOk` / `dstProvenanceOk` are the gate: an endpoint without a
 * verified sentence-level quote cannot participate in a chain.
 */
export interface ChainProvenanceEdge {
  srcPassageId: string;
  dstPassageId: string;
  bridgeKind: ChainBridgeKind;
  bridgeEntityId: string;
  bridgeEntityName: string;
  predicate?: string;
  srcSentence: string;
  dstSentence?: string;
  srcProvenanceOk: boolean;
  dstProvenanceOk: boolean;
  priorWeight?: number;
}

/** One enumerated depth-2 chain, ready to be scored. */
export interface HopChain {
  chainId: string;
  srcPassageId: string;
  dstPassageId: string;
  bridgeKind: ChainBridgeKind;
  bridgeEntityId: string;
  bridgeEntityName: string;
  predicate?: string;
  bridgeContext: string;
  srcTitle: string;
  srcExcerpt: string;
  dstExcerpt: string;
  priorScore: number;
}

export interface EnumerateChainsInput {
  query: string;
  seedPassageIds: readonly string[];
  passages: ReadonlyMap<string, ChainPassage>;
  edges: readonly ChainProvenanceEdge[];
  maxChains: number;
  maxExcerptChars?: number;
}

export interface ScoreChainsInput {
  query: string;
  chains: readonly HopChain[];
  passages: ReadonlyMap<string, ChainPassage>;
  singleRerankScores: ReadonlyMap<string, number>;
  reranker: Reranker;
  k: number;
  mode?: "lemma1" | "shrek" | "both";
  chainWeight?: number;
}

export interface ScoredChain {
  chain: HopChain;
  lemma1Score: number;
  shrekChainScore: number;
  rawChainScore: number;
  combinedDstScore: number;
  combinedSrcScore: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

// ---------------------------------------------------------------------------
// Gold-free structural fragmentation (WikiSetRisk, arXiv:2612.09466)
// ---------------------------------------------------------------------------

/** One undirected relation between two selected documents. */
export interface FragmentingEdge {
  from: string;
  to: string;
}

/** Structural fragmentation of one selected document set. */
export interface SetFragmentation {
  /** `0` for a connected set, `1` for a set with no internal edge at all. */
  fragmentation: number;
  /** Distinct internal edges among the selected documents (undirected). */
  internalEdges: number;
  /** Edges a spanning tree over `K` distinct documents would need (`K - 1`). */
  maxSpanningEdges: number;
}

/**
 * Gold-free structural fragmentation score of one selected document set.
 *
 * WikiSetRisk (arXiv:2612.09466) shows a retrieval risk that needs no labels: a
 * set of `K` documents whose internal edges do not even span it cannot support a
 * compositional answer, and it collapses once the set stops being connected.
 * The score is
 *
 *     fragmentation = K <= 1 ? 0 : 1 - min(internalEdges, K - 1) / (K - 1)
 *
 * where `internalEdges` counts distinct *undirected* edges whose both endpoints
 * are selected and `K` is the number of distinct selected ids. A fully connected
 * 4-hop chain of five documents has `K - 1 = 4` internal edges and scores `0`; a
 * disconnected set scores towards `1`; a singleton or an empty set is `0`
 * (nothing to fragment). Edges touching a document outside the set, self-loops
 * and duplicates never count — a repeated edge cannot fake connectivity.
 *
 * Pure and deterministic: no oracle, no model, no corpus knowledge.
 */
export function computeSetFragmentation(
  selectedIds: readonly string[],
  edges: readonly FragmentingEdge[],
): SetFragmentation {
  const selected = new Set<string>();
  for (const id of selectedIds) {
    const value = String(id ?? "").trim();
    if (value.length > 0) selected.add(value);
  }
  const size = selected.size;
  const maxSpanningEdges = size <= 1 ? 0 : size - 1;
  if (size === 0) return { fragmentation: 0, internalEdges: 0, maxSpanningEdges: 0 };

  const internal = new Set<string>();
  for (const edge of edges) {
    if (edge === null || typeof edge !== "object") continue;
    const from = String(edge.from ?? "").trim();
    const to = String(edge.to ?? "").trim();
    if (from.length === 0 || to.length === 0) continue;
    if (from === to) continue;
    if (!selected.has(from) || !selected.has(to)) continue;
    // Undirected: one relation, whichever direction the graph stored it in.
    internal.add(from < to ? `${from}\u0000${to}` : `${to}\u0000${from}`);
  }

  const internalEdges = internal.size;
  const fragmentation =
    size <= 1
      ? 0
      : clamp01(1 - Math.min(internalEdges, maxSpanningEdges) / maxSpanningEdges);
  return { fragmentation, internalEdges, maxSpanningEdges };
}

// ---------------------------------------------------------------------------
// Hop-layer slot reservation (ROPE-style)
// ---------------------------------------------------------------------------

/**
 * One candidate as the hop-layer reserver sees it: the graph hop it was reached
 * on (`1..4`) plus the score the caller wants to rank it by.
 */
export interface HopLayerScored {
  /** Hop layer the candidate belongs to: 1 = seed, 4 = deepest bridge. */
  hopLayer: number;
  /** Ranking score inside the caller's own scale (higher is better). */
  score: number;
}

/**
 * ROPE-style hop-layer slot reservation.
 *
 * A five-slot evidence window filled by global score collapses onto the hop the
 * seed retrieves best: hop-1 has the most lexical and dense mass, so hop 3 and
 * hop 4 are evicted before the model ever reads them, and a compositional chain
 * can only be answered from its first hop. This reservation first spends **one
 * slot on the top-scored candidate of every present hop layer** (`1..4`, so
 * layers 3 and 4 always hold a slot when they were reached), then fills the
 * remaining slots by global score. Returns at most `slots` candidates in
 * descending score order (ties keep the caller's input order), so the output is
 * a stable selection, not a re-ranking: the reservation decides *membership*,
 * the caller's score decides *order*.
 *
 * Layers outside `1..4` and non-finite scores never reserve a slot; they still
 * compete for the fill slots. `slots <= 0` returns an empty list.
 */
export function reserveHopLayerSlots<T extends HopLayerScored>(
  candidates: readonly T[],
  slots: number,
): T[] {
  const budget =
    Number.isFinite(slots) && slots > 0 ? Math.floor(slots) : 0;
  if (budget === 0 || candidates.length === 0) return [];

  const indexed = candidates.map((candidate, index) => ({ candidate, index }));
  const scoreOf = (candidate: HopLayerScored): number =>
    Number.isFinite(candidate.score) ? candidate.score : Number.NEGATIVE_INFINITY;

  const selected = new Set<number>();
  // 1. One slot per present hop layer, top-scored candidate of that layer.
  for (const layer of [1, 2, 3, 4]) {
    if (selected.size >= budget) break;
    let best: { candidate: T; index: number } | null = null;
    for (const entry of indexed) {
      if (selected.has(entry.index)) continue;
      if (entry.candidate.hopLayer !== layer) continue;
      if (!Number.isFinite(entry.candidate.score)) continue;
      if (best === null || scoreOf(entry.candidate) > scoreOf(best.candidate)) {
        best = entry;
      }
    }
    if (best !== null) selected.add(best.index);
  }

  // 2. Fill the rest by global score, ties broken by input order.
  const remaining = indexed
    .filter((entry) => !selected.has(entry.index))
    .sort(
      (a, b) =>
        scoreOf(b.candidate) - scoreOf(a.candidate) || a.index - b.index,
    );
  for (const entry of remaining) {
    if (selected.size >= budget) break;
    selected.add(entry.index);
  }

  return indexed
    .filter((entry) => selected.has(entry.index))
    .sort(
      (a, b) =>
        scoreOf(b.candidate) - scoreOf(a.candidate) || a.index - b.index,
    )
    .map((entry) => entry.candidate);
}

// ---------------------------------------------------------------------------
// Coverage-aware hop-window completion (SetR / GroundRAG, submodular)
// ---------------------------------------------------------------------------

/** Default width of the deep evidence window. */
export const DEFAULT_COVERAGE_HOP_SLOTS = 5;
/** Default weight of newly covered required hop layers in the greedy objective. */
export const DEFAULT_COVERAGE_HOP_WEIGHT = 1.5;

/** Only verified hop layers `1..4` can ever be covered. */
const VERIFIED_HOP_LAYERS: readonly number[] = [1, 2, 3, 4];

export interface CoverageAwareHopWindowInput<T extends { id: string }> {
  /** Candidates in the caller's score order (rank 0 first). */
  candidates: readonly T[];
  /** Score of one candidate in the caller's own scale (higher is better). */
  scoreOf: (candidate: T) => number;
  /**
   * Hop layers (`1..4`) the candidate *verified* it carries. Unverified or
   * out-of-range layers must not be returned by the caller.
   */
  verifiedLayersOf: (candidate: T) => readonly number[];
  /** Hop layers the question needs at minimum (the coverage target). */
  requiredLayers: ReadonlySet<number> | readonly number[];
  /** Window width; defaults to {@link DEFAULT_COVERAGE_HOP_SLOTS}. */
  slots?: number;
  /** Coverage weight in the greedy objective; defaults to 1.5. */
  coverageWeight?: number;
  /** Pin `candidates[0]` at index 0; defaults to `true`. */
  pinRankZero?: boolean;
}

export interface CoverageAwareHopWindowResult<T> {
  /** The window first, then every remaining candidate in original order. */
  order: T[];
  /** Ids selected into the window, in selection order (rank 0 first). */
  selectedIds: string[];
  /** Required layers represented in the window, ascending. */
  coveredLayers: number[];
  /** Required layers still unrepresented, ascending. */
  missingLayers: number[];
  /** Ids selected from beyond the cut (they would have been evicted by rank). */
  promotedIds: string[];
}

function sanitizeSlotBudget(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function verifiedLayers(value: readonly number[] | undefined): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const layer of value ?? []) {
    if (typeof layer !== "number" || !Number.isFinite(layer)) continue;
    const floored = Math.floor(layer);
    if (!VERIFIED_HOP_LAYERS.includes(floored)) continue;
    if (seen.has(floored)) continue;
    seen.add(floored);
    out.push(floored);
  }
  return out.sort((a, b) => a - b);
}

/**
 * SetR / GroundRAG submodular coverage-aware hop-window completion.
 *
 * A five-slot deep window filled purely by rank collapses onto the hop the
 * seed retrieves best, and (Wave 35) a naive "novelty" reorder can even push the
 * *seed itself* off index 0. This selector does neither:
 *
 * 1. Rank 0 is **pinned** at index 0 (`pinRankZero`, default `true`), so the
 *    anchor passage never loses its position.
 * 2. Candidate scores are min-max normalised over the pool into `[0, 1]`; then
 *    the remaining slots are filled greedily by
 *
 *        normScore(c) + coverageWeight * (newlyCovered(c) / max(1, |required|))
 *
 *    where `newlyCovered(c)` counts *verified* hop layers (`1..4`) carried by
 *    `c` that the window does not already cover. A verified hop-4 passage behind
 *    three distractors therefore wins a slot the pure-rank fill would spend on
 *    another hop-1 sibling.
 * 3. Every remaining candidate is appended in original order, so the output is
 *    a strict permutation of the input: no id is invented, dropped or
 *    duplicated, and the input array is never mutated.
 *
 * Deterministic: greedy ties resolve to the lower input index. `slots <= 0`
 * returns an empty window (but still appends nothing); an empty pool returns an
 * empty order.
 */
export function selectCoverageAwareHopWindow<T extends { id: string }>(
  input: CoverageAwareHopWindowInput<T>,
): CoverageAwareHopWindowResult<T> {
  const candidates = input.candidates ?? [];
  const required = new Set<number>();
  for (const layer of input.requiredLayers ?? []) {
    if (typeof layer !== "number" || !Number.isFinite(layer)) continue;
    const floored = Math.floor(layer);
    if (VERIFIED_HOP_LAYERS.includes(floored)) required.add(floored);
  }
  const requiredLayers = [...required].sort((a, b) => a - b);

  const budget = Math.min(
    candidates.length,
    sanitizeSlotBudget(input.slots, DEFAULT_COVERAGE_HOP_SLOTS),
  );
  const pinRankZero = input.pinRankZero !== false;
  if (budget === 0) {
    return {
      order: [],
      selectedIds: [],
      coveredLayers: [],
      missingLayers: requiredLayers,
      promotedIds: [],
    };
  }

  const rawWeight = input.coverageWeight;
  const coverageWeight =
    rawWeight === undefined || !Number.isFinite(rawWeight)
      ? DEFAULT_COVERAGE_HOP_WEIGHT
      : Math.max(0, rawWeight);

  const layers = candidates.map((candidate) => verifiedLayers(input.verifiedLayersOf(candidate)));

  const rawScores = candidates.map((candidate) => {
    const score = input.scoreOf(candidate);
    return typeof score === "number" && Number.isFinite(score) ? score : Number.NEGATIVE_INFINITY;
  });
  const finiteScores = rawScores.filter((score) => Number.isFinite(score));
  const lowest = finiteScores.length === 0 ? 0 : Math.min(...finiteScores);
  const highest = finiteScores.length === 0 ? 0 : Math.max(...finiteScores);
  const span = highest - lowest;
  const normalize = (index: number): number => {
    const score = rawScores[index] ?? Number.NEGATIVE_INFINITY;
    if (!Number.isFinite(score) || span <= 0) return 0;
    return Math.min(1, Math.max(0, (score - lowest) / span));
  };

  const selected: number[] = [];
  const chosen = new Set<number>();
  if (pinRankZero) {
    selected.push(0);
    chosen.add(0);
  }

  const covered = new Set<number>();
  for (const index of selected) {
    for (const layer of layers[index] ?? []) {
      if (required.has(layer)) covered.add(layer);
    }
  }

  const denominator = Math.max(1, required.size);
  while (selected.length < budget) {
    let bestIndex = -1;
    let bestValue = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < candidates.length; index += 1) {
      if (chosen.has(index)) continue;
      let newlyCovered = 0;
      for (const layer of layers[index] ?? []) {
        if (!required.has(layer)) continue;
        if (covered.has(layer)) continue;
        newlyCovered += 1;
      }
      const value =
        normalize(index) + coverageWeight * (newlyCovered / denominator);
      if (
        bestIndex === -1 ||
        value > bestValue + 1e-12 ||
        (Math.abs(value - bestValue) <= 1e-12 && index < bestIndex)
      ) {
        bestIndex = index;
        bestValue = value;
      }
    }
    if (bestIndex === -1) break;
    selected.push(bestIndex);
    chosen.add(bestIndex);
    for (const layer of layers[bestIndex] ?? []) {
      if (required.has(layer)) covered.add(layer);
    }
  }

  const window = selected.map((index) => candidates[index] as T);
  const order = window.slice();
  for (let index = 0; index < candidates.length; index += 1) {
    if (chosen.has(index)) continue;
    order.push(candidates[index] as T);
  }

  const coveredLayers = requiredLayers.filter((layer) => covered.has(layer));
  const missingLayers = requiredLayers.filter((layer) => !covered.has(layer));
  const promotedIds = selected
    .filter((index) => index >= budget)
    .map((index) => (candidates[index] as T).id);

  return {
    order,
    selectedIds: window.map((candidate) => candidate.id),
    coveredLayers,
    missingLayers,
    promotedIds,
  };
}

/** Trim `text` to at most `maxChars`, snapping back to a word boundary. */
function trimToWordBoundary(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(0, maxChars);
  const lastBreak = Math.max(
    slice.lastIndexOf(" "),
    slice.lastIndexOf("\n"),
    slice.lastIndexOf("\t"),
  );
  // A break in the last 40% of the slice is a clean cut; anything earlier
  // would throw away too much content, so cut hard instead.
  const cut = lastBreak >= Math.floor(maxChars * 0.6) ? lastBreak : maxChars;
  return slice.slice(0, cut).trimEnd();
}

function normalizedPredicate(predicate: string | undefined): string {
  return (predicate ?? "").trim().toLowerCase();
}

function isBarePredicate(predicate: string | undefined): boolean {
  return BARE_PREDICATES.has(normalizedPredicate(predicate));
}

/**
 * Build the Ontology-RAG Lemma 1 bridging context `pi(p2)`:
 *
 *     "<srcTitle>: <trimmed srcSentence>"
 *
 * capped cleanly at ~260 chars. When the source sentence is short and does not
 * already name the bridge entity, a compact `(<entity> / <predicate>)`
 * annotation is appended so the cross-encoder sees *why* the two passages are
 * connected. Pure and deterministic.
 */
export function formatBridgingContext(
  srcTitle: string,
  srcSentence: string,
  bridgeEntityName?: string,
  predicate?: string,
): string {
  const title = srcTitle.trim();
  const sentence = srcSentence.trim();
  const base = title.length === 0 ? sentence : sentence.length === 0 ? title : `${title}: ${sentence}`;
  if (base.length === 0) return "";

  const entity = (bridgeEntityName ?? "").trim();
  const predicateText = (predicate ?? "").trim();
  const sentenceLower = sentence.toLowerCase();
  const entityLower = entity.toLowerCase();
  // Only annotate when the sentence is short and silent about the bridge: a
  // long sentence already carries enough context, and a sentence that names
  // the entity would be duplicated by the annotation.
  const wantsSuffix =
    entity.length > 0 &&
    sentence.length > 0 &&
    sentence.length <= BRIDGE_SUFFIX_MAX_SENTENCE_CHARS &&
    !sentenceLower.includes(entityLower) &&
    !title.toLowerCase().includes(entityLower);

  if (!wantsSuffix) return trimToWordBoundary(base, BRIDGE_CONTEXT_MAX_CHARS);

  const suffix =
    predicateText.length === 0 ? `(${entity})` : `(${entity} / ${predicateText})`;
  const baseBudget = BRIDGE_CONTEXT_MAX_CHARS - suffix.length - 1;
  if (baseBudget < BRIDGE_SUFFIX_MIN_BASE_CHARS) {
    return trimToWordBoundary(base, BRIDGE_CONTEXT_MAX_CHARS);
  }
  const head = trimToWordBoundary(base, baseBudget);
  if (head.length === 0) return trimToWordBoundary(suffix, BRIDGE_CONTEXT_MAX_CHARS);
  const combined = `${head} ${suffix}`;
  return combined.length <= BRIDGE_CONTEXT_MAX_CHARS
    ? combined
    : trimToWordBoundary(combined, BRIDGE_CONTEXT_MAX_CHARS);
}

/** Locale-independent string order, so chain ordering is reproducible. */
function compareChainIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sanitizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored >= 0 ? floored : fallback;
}

function priorWeightOf(edge: ChainProvenanceEdge): number {
  const weight = edge.priorWeight;
  if (weight === undefined || !Number.isFinite(weight) || weight <= 0) return 1;
  return weight;
}

/**
 * Prior for a candidate chain, in `[0, 1]`.
 *
 * `0.35 * src + 0.45 * dst + kindBonus`, multiplied by `edge.priorWeight ?? 1`
 * and clamped. The successor is weighted higher because it is the passage the
 * chain exists to surface; `relation_grounded` (Tier D, a real ontology
 * predicate) gets a larger bonus than a `subject_mention` bridge (Tier A/B/C,
 * zero-LLM token overlap).
 */
function chainPriorScore(
  edge: ChainProvenanceEdge,
  src: ChainPassage,
  dst: ChainPassage,
): number {
  const kindBonus =
    edge.bridgeKind === "relation_grounded"
      ? PRIOR_RELATION_GROUNDED_BONUS
      : PRIOR_SUBJECT_MENTION_BONUS;
  const base =
    PRIOR_SRC_WEIGHT * clamp01(src.singleScore) +
    PRIOR_DST_WEIGHT * clamp01(dst.singleScore) +
    kindBonus;
  return clamp01(base * priorWeightOf(edge));
}

/**
 * Enumerate verified depth-2 chains from provenance edges.
 *
 * Hard gates (any failing edge is dropped):
 * - `srcProvenanceOk === true && dstProvenanceOk === true`;
 * - a non-empty `srcSentence` (the bridge is quoted, not inferred);
 * - a `relation_grounded` edge must carry a real predicate — never bare
 *   `co_occurs` / `cooccurs` / empty;
 * - `srcPassageId !== dstPassageId` (no self-loops);
 * - `srcPassageId` must be one of `seedPassageIds`;
 * - both passages must exist in `passages`.
 *
 * Output is deterministic: sorted by `(priorScore DESC, chainId ASC)`,
 * deduplicated by `(srcPassageId, dstPassageId)` keeping the highest prior, and
 * capped at `maxChains`.
 */
export function enumerateChains(input: EnumerateChainsInput): HopChain[] {
  const seeds = new Set<string>();
  for (const id of input.seedPassageIds) seeds.add(id);

  const maxChains = sanitizePositiveInt(input.maxChains, 0);
  if (maxChains <= 0 || seeds.size === 0) return [];
  const maxExcerptChars = Math.max(
    64,
    sanitizePositiveInt(input.maxExcerptChars, DEFAULT_CHAIN_EXCERPT_CHARS) ||
      DEFAULT_CHAIN_EXCERPT_CHARS,
  );

  const chains: HopChain[] = [];
  for (const edge of input.edges) {
    if (edge.srcProvenanceOk !== true || edge.dstProvenanceOk !== true) continue;
    if (edge.srcSentence.trim().length === 0) continue;
    if (edge.srcPassageId === edge.dstPassageId) continue;
    if (!seeds.has(edge.srcPassageId)) continue;

    const src = input.passages.get(edge.srcPassageId);
    const dst = input.passages.get(edge.dstPassageId);
    if (!src || !dst) continue;

    const bridgeEntityId = edge.bridgeEntityId.trim();
    if (bridgeEntityId.length === 0) continue;
    if (edge.bridgeKind === "relation_grounded" && isBarePredicate(edge.predicate)) {
      continue;
    }

    const bridgeEntityName = edge.bridgeEntityName.trim() || bridgeEntityId;
    const srcTitle = (src.title ?? "").trim();
    const predicate =
      edge.predicate !== undefined && edge.predicate.trim().length > 0
        ? edge.predicate.trim()
        : undefined;

    chains.push({
      chainId: `${edge.srcPassageId}->${bridgeEntityId}->${edge.dstPassageId}`,
      srcPassageId: edge.srcPassageId,
      dstPassageId: edge.dstPassageId,
      bridgeKind: edge.bridgeKind,
      bridgeEntityId,
      bridgeEntityName,
      ...(predicate === undefined ? {} : { predicate }),
      bridgeContext: formatBridgingContext(
        srcTitle,
        edge.srcSentence,
        bridgeEntityName,
        predicate,
      ),
      srcTitle,
      srcExcerpt: extractMultiWindowExcerpt(input.query, src.content, maxExcerptChars),
      dstExcerpt: extractMultiWindowExcerpt(input.query, dst.content, maxExcerptChars),
      priorScore: chainPriorScore(edge, src, dst),
    });
  }

  chains.sort((a, b) => b.priorScore - a.priorScore || compareChainIds(a.chainId, b.chainId));

  // Deduplicate by passage pair, keeping the highest-prior bridge (already first
  // after the sort) so one successor is never double-counted through two
  // entities.
  const seenPairs = new Set<string>();
  const unique: HopChain[] = [];
  for (const chain of chains) {
    const pair = `${chain.srcPassageId}->${chain.dstPassageId}`;
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);
    unique.push(chain);
    if (unique.length >= maxChains) break;
  }
  return unique;
}

function resolveExcerpt(
  excerpt: string,
  query: string,
  passage: ChainPassage | undefined,
): string {
  const trimmed = excerpt.trim();
  if (trimmed.length > 0) return trimmed;
  if (!passage) return "";
  return extractMultiWindowExcerpt(query, passage.content, DEFAULT_CHAIN_EXCERPT_CHARS);
}

/**
 * Pure probability calibration for cross-encoder outputs — **no** within-batch
 * min-max spread.
 *
 * `normalizeRerankScores` blends in `0.30 * spread`, so a batch of four
 * irrelevant chains scoring `0.05..0.15` lets the best junk chain reach
 * `0.40` and displace contested siblings. The chain lift must instead trust
 * absolute cross-encoder confidence: a batch of irrelevant chains stays
 * irrelevant. Values already in `[0, 1]` are clamped as probabilities; raw
 * logits (any value outside `[0, 1]`) go through a monotone sigmoid.
 */
function calibrateChainProbabilities(
  entries: ReadonlyArray<{ index: number; score: number }>,
): Map<number, number> {
  const out = new Map<number, number>();
  const finite: Array<{ index: number; score: number }> = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    if (!Number.isFinite(entry.index) || !Number.isFinite(entry.score)) continue;
    // First occurrence wins, matching the reranker contract.
    if (seen.has(entry.index)) continue;
    seen.add(entry.index);
    finite.push({ index: entry.index, score: entry.score });
  }
  if (finite.length === 0) return out;

  const probabilityCalibrated = finite.every((entry) => entry.score >= 0 && entry.score <= 1);
  for (const entry of finite) {
    out.set(
      entry.index,
      probabilityCalibrated ? clamp01(entry.score) : 1 / (1 + Math.exp(-entry.score)),
    );
  }
  return out;
}

/**
 * Score enumerated chains with a cross-encoder, in at most one batched call.
 *
 * `mode`:
 * - `"lemma1"` — only the Ontology-RAG bridged `p2` documents;
 * - `"shrek"` — only the SHREK joint `p1 (+) p2` documents;
 * - `"both"` (default) — both families in a **single** `rerank` call of
 *   `2 * M` documents, so GPU latency stays one round-trip.
 *
 * Candidates are capped at `min(chains.length, max(1, k * 2))` and scoring is
 * fail-open: a throwing reranker degrades to single-passage scores.
 *
 * Scores are calibrated as **pure probabilities** (no within-batch min-max
 * spread) and a chain only lifts its successor when it beats that successor's
 * own single-hop score and clears the relevance floor. A high-scoring `p1` can
 * therefore never drag an irrelevant neighbour up with it.
 */
export async function scoreChains(input: ScoreChainsInput): Promise<ScoredChain[]> {
  if (input.chains.length === 0) return [];

  const k = Number.isFinite(input.k) ? Math.max(1, Math.floor(input.k)) : 1;
  const candidateCount = Math.min(input.chains.length, Math.max(1, k * 2));
  const candidates = input.chains.slice(0, candidateCount);
  if (candidates.length === 0) return [];

  const mode = input.mode ?? "both";
  const includeLemma1 = mode !== "shrek";
  const includeShrek = mode !== "lemma1";

  const singleScoreOf = (id: string): number => clamp01(input.singleRerankScores.get(id) ?? 0);

  const lemmaDocs: string[] = [];
  const shrekDocs: string[] = [];
  const resolutions: Array<{ src: string; dst: string }> = [];

  for (const chain of candidates) {
    const src = resolveExcerpt(
      chain.srcExcerpt,
      input.query,
      input.passages.get(chain.srcPassageId),
    );
    const dst = resolveExcerpt(
      chain.dstExcerpt,
      input.query,
      input.passages.get(chain.dstPassageId),
    );
    resolutions.push({ src, dst });
    if (includeLemma1) {
      lemmaDocs.push(`[Bridge context — ${chain.bridgeContext}]\n${dst}`);
    }
    if (includeShrek) {
      shrekDocs.push(`${src}\n\n[Bridge: ${chain.bridgeEntityName}]\n\n${dst}`);
    }
  }

  const documents = includeLemma1 ? lemmaDocs.concat(includeShrek ? shrekDocs : []) : shrekDocs;

  let rerankScores = new Map<number, number>();
  if (documents.length > 0) {
    try {
      const results = await input.reranker.rerank(input.query, documents);
      rerankScores = calibrateChainProbabilities(results);
    } catch {
      // Fail-open: the chain lift is an enhancement, never a hard dependency.
      rerankScores = new Map<number, number>();
    }
  }

  const lemmaOffset = 0;
  const shrekOffset = includeLemma1 ? lemmaDocs.length : 0;

  const explicitWeight = input.chainWeight;
  const chainWeight =
    explicitWeight !== undefined && Number.isFinite(explicitWeight)
      ? clamp01(explicitWeight)
      : CHAIN_LIFT_WEIGHT;
  const singleWeight =
    explicitWeight === undefined || !Number.isFinite(explicitWeight)
      ? SINGLE_PASSAGE_WEIGHT
      : 1 - chainWeight;

  const minChainFloor =
    input.reranker.mode === "cpu" ? MIN_CHAIN_LIFT_FLOOR_CPU : MIN_CHAIN_LIFT_FLOOR_NEURAL;

  const scored: ScoredChain[] = candidates.map((chain, index) => {
    const singleSrc = singleScoreOf(chain.srcPassageId);
    const singleDst = singleScoreOf(chain.dstPassageId);
    const rawLemma1 = includeLemma1 ? (rerankScores.get(lemmaOffset + index) ?? 0) : 0;
    const shrekChainScore = includeShrek
      ? (rerankScores.get(shrekOffset + index) ?? 0)
      : 0;

    const lemma1Score = Math.max(singleDst, LEMMA1_BRIDGE_DISCOUNT * rawLemma1);
    const rawChainScore = Math.max(lemma1Score, shrekChainScore);
    // Only a chain that actually beats the successor's own single-hop score —
    // and clears the relevance floor — may lift it. The blend uses `singleDst`
    // alone, so a high-scoring predecessor can never leak its score onto an
    // unverified neighbour.
    const chainLiftApplies = rawChainScore > singleDst && rawChainScore >= minChainFloor;
    const combinedDstScore = chainLiftApplies
      ? clamp01(chainWeight * rawChainScore + singleWeight * singleDst)
      : singleDst;
    const combinedSrcScore = Math.max(singleSrc, 0.5 * combinedDstScore + 0.5 * singleSrc);

    return {
      chain,
      lemma1Score,
      shrekChainScore,
      rawChainScore,
      combinedDstScore,
      combinedSrcScore,
    };
  });

  scored.sort(
    (a, b) =>
      b.combinedDstScore - a.combinedDstScore ||
      compareChainIds(a.chain.chainId, b.chain.chainId),
  );
  return scored;
}

/**
 * Apply chain lifts to a single-hop score map.
 *
 * Pure: returns a new map. Each successor's score is lifted monotonically, so a
 * passage whose single-hop score already beat its chain keeps it untouched
 * (the non-regression guard) while a hidden second-hop passage gains the
 * evidence its predecessor contributes.
 */
export function applyChainScoreLifts(
  singleScores: ReadonlyMap<string, number>,
  scoredChains: readonly ScoredChain[],
): Map<string, number> {
  const lifted = new Map<string, number>(singleScores);
  for (const scored of scoredChains) {
    const id = scored.chain.dstPassageId;
    const existing = lifted.get(id);
    const baseline = existing === undefined || !Number.isFinite(existing) ? 0 : existing;
    lifted.set(id, Math.max(baseline, scored.combinedDstScore));
  }
  return lifted;
}

// ---------------------------------------------------------------------------
// Multi-hop (depth 2 | 3 | 4) bounded chain scoring
// ---------------------------------------------------------------------------

/** Default maximum chain depth (number of passages) for multi-hop scoring. */
export const DEFAULT_MULTI_HOP_DEPTH = 3 as const;

/** Default beam width kept between hop layers. */
export const DEFAULT_MULTI_HOP_BEAM_WIDTH = 16;

/** Default cap on returned chains. */
export const DEFAULT_MULTI_HOP_MAX_CHAINS = 32;

/** Default cap on neighbours expanded from any one node. */
export const DEFAULT_MULTI_HOP_MAX_NEIGHBORS = 12;

/** Hard ceiling on `maxDepth`: a chain is at most four passages long. */
export const MAX_MULTI_HOP_DEPTH = 4;

/** Integrity label that poisons a node or edge (I11 isolation). */
export const UNTRUSTED_INTEGRITY = "untrusted_external";

/** Maximum supported multi-hop chain depth (passage count: 2, 3 or 4). */
export type MultiHopDepth = 2 | 3 | 4;

/** One directed or undirected adjacency entry. */
export interface MultiHopEdge {
  /** Neighbour evidence id. */
  id: string;
  /** Trusted edge weight in `[0, 1]` (values outside are clamped). */
  weight: number;
  /**
   * Edge integrity. An edge marked `"untrusted_external"` must never bridge or
   * extend a chain (I11 poisoning isolation).
   */
  integrity?: string;
  /**
   * Degree of the generic hub node crossed by this edge. When provided the
   * edge is damped by `1 / log2(hubDegree + 2)` so generic country/year hubs
   * cannot outscore rare entity bridges.
   */
  hubDegree?: number;
}

export interface ScoreMultiHopChainsInput {
  /** Seed evidence ids the chain starts from (order-independent). */
  seedIds: readonly string[];
  /** Base relevance score per evidence id, in `[0, 1]`. */
  baseScores: ReadonlyMap<string, number>;
  /**
   * Trusted adjacency map. Treated as undirected by default (both directions
   * are traversable); pass `directed: true` to follow listed edges only.
   */
  adjacency: ReadonlyMap<string, readonly MultiHopEdge[]>;
  /**
   * Optional query-facet coverage set per evidence id. Used to reward chains
   * that collectively cover more of the query's required facets.
   */
  facetsByEvidenceId?: ReadonlyMap<string, readonly string[] | ReadonlySet<string>>;
  /** Optional explicit set of query facets; defaults to the union of all facets. */
  requiredFacets?: readonly string[];
  /** Optional node integrity per evidence id (edge integrity also gates). */
  integrityByEvidenceId?: ReadonlyMap<string, string>;
  /** Maximum chain depth (passage count): 2, 3 (default) or 4. */
  maxDepth?: MultiHopDepth | number;
  /** Beam width kept between hop layers; defaults to 16. */
  beamWidth?: number;
  /** Maximum number of returned chains; defaults to 32. */
  maxChains?: number;
  /** Maximum neighbours expanded per node; defaults to 12. */
  maxNeighborsPerNode?: number;
  /** When true, only traverse listed edge directions; default false (undirected). */
  directed?: boolean;
}

/** One scored multi-hop chain of `2..maxDepth` distinct evidence passages. */
export interface MultiHopChain {
  /** Evidence ids in traversal order (strictly simple path, unique ids). */
  nodes: string[];
  /** Number of passages in the chain (`nodes.length`; matches 2-hop convention). */
  depth: number;
  /** Final chain score in `[0, 1]`. */
  score: number;
  /** Edge weights for each consecutive pair, clamped to `[0, 1]`. */
  edgeWeights: number[];
  /** Base relevance scores for each node, clamped to `[0, 1]`. */
  nodeScores: number[];
  /** Fraction of required query facets covered across the chain. */
  facetCoverage: number;
  /** Covered required facets, sorted lexicographically. */
  coveredFacets: string[];
  /** Geometric-mean hub damping applied to the chain (1 when no hubDegree). */
  hubDamping: number;
}

export interface MultiHopChainResult {
  /** Top ranked chains: score desc, then lexicographical node tuple asc. */
  chains: MultiHopChain[];
  /** Best supporting chain score per evidence id present in returned chains. */
  boostByEvidenceId: Map<string, number>;
  /**
   * New bridge evidence ids discovered at hop layer 3 or 4 (the 3rd/4th
   * passage of a chain), sorted by best chain score desc then id asc. These are
   * the candidates handed to a downstream cross-encoder for verification.
   */
  candidateIds: string[];
  /** Effective (sanitized) maximum depth used. */
  maxDepth: MultiHopDepth;
}

function isUntrustedIntegrity(integrity: string | undefined): boolean {
  if (typeof integrity !== "string") return false;
  return integrity.trim().toLowerCase() === UNTRUSTED_INTEGRITY;
}

function normalizeFacets(
  raw: ReadonlySet<string> | readonly string[] | undefined,
): Set<string> {
  const out = new Set<string>();
  if (raw === undefined || raw === null) return out;
  for (const facet of raw) {
    if (typeof facet !== "string") continue;
    const trimmed = facet.trim();
    if (trimmed.length > 0) out.add(trimmed);
  }
  return out;
}

function sanitizeMaxDepth(value: number | undefined): MultiHopDepth {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MULTI_HOP_DEPTH;
  const floored = Math.floor(value);
  if (floored <= 2) return 2;
  if (floored >= MAX_MULTI_HOP_DEPTH) return 4;
  return 3;
}

function sanitizeBeamWidth(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : 1;
}

function hubDampingFor(hubDegree: number | undefined): number {
  if (typeof hubDegree !== "number") return 1;
  // Positive infinity means an unbounded generic hub: maximum damping.
  if (hubDegree === Number.POSITIVE_INFINITY) return 0;
  // NaN, -Infinity and non-positive degrees stay safely undamped.
  if (!Number.isFinite(hubDegree) || hubDegree <= 0) return 1;
  return 1 / Math.log2(hubDegree + 2);
}

/** Locale-independent lexicographical comparison of node-id tuples. */
function compareNodeTuples(a: readonly string[], b: readonly string[]): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] as string;
    const right = b[index] as string;
    if (left !== right) return left < right ? -1 : 1;
  }
  return a.length - b.length;
}

interface InternalEdge {
  id: string;
  weight: number;
  damping: number;
}

interface PartialPath {
  nodes: string[];
  edgeWeights: number[];
  dampings: number[];
  visited: Set<string>;
  score: number;
}

function clampUnitWeight(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Pure, bounded, deterministic multi-hop (depth 2 | 3 | 4) chain scorer.
 *
 * Extends the depth-2 passage-chain lift to coherent 3- and 4-passage bridges
 * (`A -> B -> C`, `A -> B -> C -> D`) with zero LLM calls:
 *
 * - **I11 poisoning isolation (hard invariant):** an edge or node marked
 *   `integrity: "untrusted_external"` is dropped before traversal, so it can
 *   never bridge or extend a chain.
 * - **Cycle prevention:** chains are strictly simple paths — no evidence id
 *   repeats inside a chain.
 * - **Hub damping:** an edge with `hubDegree` is damped by
 *   `1 / log2(hubDegree + 2)` (geometric mean across hops), so generic
 *   high-degree country/year hubs cannot outscore rare entity bridges.
 * - **Scoring:** a length-normalized blend of geometric-mean edge weights
 *   (coherence), node relevance, and marginal query-facet coverage across the
 *   chain, multiplied by hub damping. A verified 3/4-hop bridge connecting a
 *   seed to a hidden target therefore outranks disconnected distractors.
 * - **Determinism:** seeds and neighbours are sorted independently of input
 *   order; ties break by chain score desc, then lexicographical node-id tuple
 *   asc.
 *
 * Bounded by `maxDepth <= 4`, `beamWidth` (16), `maxChains` (32) and
 * `maxNeighborsPerNode` (12). Returns the top ranked `chains`, the best
 * supporting chain score per evidence id (`boostByEvidenceId`), and the new
 * depth-3/4 bridge evidence ids (`candidateIds`) for downstream cross-encoder
 * verification.
 */
export function scoreMultiHopChains(
  input: ScoreMultiHopChainsInput,
): MultiHopChainResult {
  const maxDepth = sanitizeMaxDepth(input.maxDepth);
  const beamWidth = sanitizeBeamWidth(input.beamWidth, DEFAULT_MULTI_HOP_BEAM_WIDTH);
  const maxNeighbors = sanitizeBeamWidth(
    input.maxNeighborsPerNode,
    DEFAULT_MULTI_HOP_MAX_NEIGHBORS,
  );
  const maxChains = sanitizePositiveInt(input.maxChains, DEFAULT_MULTI_HOP_MAX_CHAINS);
  const directed = input.directed === true;
  const adjacency = input.adjacency ?? new Map<string, readonly MultiHopEdge[]>();
  const baseScores = input.baseScores ?? new Map<string, number>();
  const nodeIntegrity = input.integrityByEvidenceId;

  const emptyResult = (): MultiHopChainResult => ({
    chains: [],
    boostByEvidenceId: new Map<string, number>(),
    candidateIds: [],
    maxDepth,
  });
  if (maxChains <= 0) return emptyResult();

  // Canonicalise every evidence-id key at ingestion (`.trim()`) so an
  // untrusted entry for `"B"` also gates `" B "` and vice versa. Any untrusted
  // entry for a canonical id wins over a trusted duplicate.
  const untrustedNodeIds = new Set<string>();
  if (nodeIntegrity !== undefined) {
    for (const [rawId, integrity] of nodeIntegrity) {
      if (typeof rawId !== "string") continue;
      const id = rawId.trim();
      if (id.length === 0) continue;
      if (isUntrustedIntegrity(integrity)) untrustedNodeIds.add(id);
    }
  }
  const isUntrustedNode = (id: string): boolean => untrustedNodeIds.has(id);

  const canonicalBaseScores = new Map<string, number>();
  for (const [rawId, rawScore] of baseScores) {
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (id.length === 0) continue;
    if (typeof rawScore !== "number" || !Number.isFinite(rawScore)) continue;
    const existing = canonicalBaseScores.get(id);
    // Deterministic merge for duplicate keys after trimming: keep the highest.
    if (existing === undefined || rawScore > existing) {
      canonicalBaseScores.set(id, rawScore);
    }
  }

  const scoreOfNode = (id: string): number => {
    const raw = canonicalBaseScores.get(id);
    return typeof raw === "number" && Number.isFinite(raw) ? clamp01(raw) : 0;
  };

  // Normalise facet sets and the required-facet universe (canonical keys).
  const facetSets = new Map<string, Set<string>>();
  const universe = new Set<string>();
  if (input.facetsByEvidenceId !== undefined) {
    for (const [rawId, raw] of input.facetsByEvidenceId) {
      if (typeof rawId !== "string") continue;
      const id = rawId.trim();
      if (id.length === 0) continue;
      const set = normalizeFacets(raw);
      let merged = facetSets.get(id);
      if (merged === undefined) {
        merged = new Set<string>();
        facetSets.set(id, merged);
      }
      for (const facet of set) {
        merged.add(facet);
        universe.add(facet);
      }
    }
  }
  let requiredFacetSet: Set<string>;
  if (input.requiredFacets !== undefined) {
    requiredFacetSet = normalizeFacets(input.requiredFacets);
  } else {
    requiredFacetSet = universe;
  }
  const requiredFacetCount = requiredFacetSet.size;
  const requiredFacetList = [...requiredFacetSet].sort(compareChainIds);

  const pairKey = (from: string, to: string): string => `${from}\u0000${to}`;

  // Canonicalise adjacency source keys and collect every poisoned pair BEFORE
  // building the trusted graph. When undirected, a poisoned `A -> B` listing
  // poisons `(A, B)` *and* `(B, A)` so a trusted reverse listing `B -> A` can
  // never resurrect the poisoned edge.
  interface CanonicalAdjacencyEntry {
    from: string;
    edges: readonly MultiHopEdge[];
  }
  const canonicalAdjacency: CanonicalAdjacencyEntry[] = [];
  const poisonedPairs = new Set<string>();
  const rawAdjacencyEntries = [...adjacency.entries()].sort(([a], [b]) =>
    compareChainIds(typeof a === "string" ? a.trim() : "", typeof b === "string" ? b.trim() : ""),
  );
  for (const [rawFrom, edges] of rawAdjacencyEntries) {
    if (typeof rawFrom !== "string") continue;
    const from = rawFrom.trim();
    if (from.length === 0) continue;
    const list = edges ?? [];
    canonicalAdjacency.push({ from, edges: list });
    for (const edge of list) {
      if (edge === null || typeof edge !== "object") continue;
      const to = typeof edge.id === "string" ? edge.id.trim() : "";
      if (to.length === 0 || to === from) continue;
      if (!isUntrustedIntegrity(edge.integrity)) continue;
      poisonedPairs.add(pairKey(from, to));
      if (!directed) poisonedPairs.add(pairKey(to, from));
    }
  }

  // Build the trusted, deduplicated adjacency lookup.
  const trustedAdjacency = new Map<string, Map<string, InternalEdge>>();
  const addEdge = (from: string, edge: InternalEdge): void => {
    if (from.length === 0 || edge.id.length === 0 || from === edge.id) return;
    if (isUntrustedNode(from) || isUntrustedNode(edge.id)) return;
    if (poisonedPairs.has(pairKey(from, edge.id))) return;
    let neighbours = trustedAdjacency.get(from);
    if (neighbours === undefined) {
      neighbours = new Map<string, InternalEdge>();
      trustedAdjacency.set(from, neighbours);
    }
    const existing = neighbours.get(edge.id);
    if (
      existing === undefined ||
      edge.weight > existing.weight ||
      (edge.weight === existing.weight && edge.damping > existing.damping)
    ) {
      neighbours.set(edge.id, edge);
    }
  };

  for (const { from, edges } of canonicalAdjacency) {
    for (const edge of edges) {
      if (edge === null || typeof edge !== "object") continue;
      const to = typeof edge.id === "string" ? edge.id.trim() : "";
      if (to.length === 0) continue;
      if (isUntrustedIntegrity(edge.integrity)) continue;
      if (poisonedPairs.has(pairKey(from, to))) continue;
      const weight = clampUnitWeight(edge.weight);
      if (weight <= 0) continue;
      const internal: InternalEdge = {
        id: to,
        weight,
        damping: hubDampingFor(edge.hubDegree),
      };
      addEdge(from, internal);
      if (!directed) {
        addEdge(to, { id: from, weight, damping: internal.damping });
      }
    }
  }

  const evaluateChain = (
    nodes: readonly string[],
    edgeWeights: readonly number[],
    dampings: readonly number[],
  ): MultiHopChain => {
    const depth = nodes.length;
    const hops = depth - 1;
    const nodeScores = nodes.map((id) => scoreOfNode(id));

    let weightProduct = 1;
    let dampingProduct = 1;
    for (let index = 0; index < hops; index += 1) {
      weightProduct *= edgeWeights[index] ?? 0;
      dampingProduct *= dampings[index] ?? 1;
    }
    const edgeGeo = hops > 0 ? Math.pow(weightProduct, 1 / hops) : 0;
    const dampingGeo = hops > 0 ? Math.pow(dampingProduct, 1 / hops) : 1;
    // Length-normalized coherence: geometric-mean edge weight, mildly
    // discounted per hop so longer chains do not win by accident.
    const coherence = hops > 0 ? clamp01(edgeGeo / Math.sqrt(hops)) : 0;

    // Node relevance with a floor so a hidden target (base score 0 or low) is
    // not multiplied out of existence by the bridge.
    let nodeRelevanceSum = 0;
    for (const nodeScore of nodeScores) nodeRelevanceSum += 0.25 + 0.75 * nodeScore;
    const nodeRelevance = nodeScores.length === 0 ? 0 : nodeRelevanceSum / nodeScores.length;

    // Marginal query-facet coverage across the whole chain.
    let coverage = 0;
    let coveredFacets: string[] = [];
    if (requiredFacetCount > 0) {
      const covered = new Set<string>();
      for (const id of nodes) {
        const set = facetSets.get(id);
        if (set === undefined) continue;
        for (const facet of set) {
          if (requiredFacetSet.has(facet)) covered.add(facet);
        }
      }
      coverage = covered.size / requiredFacetCount;
      coveredFacets = requiredFacetList.filter((facet) => covered.has(facet));
    }

    const baseScore =
      0.4 * coherence +
      0.25 * edgeGeo +
      0.2 * coverage +
      0.15 * nodeRelevance;
    const score = clamp01(baseScore * (Number.isFinite(dampingGeo) ? dampingGeo : 0));

    return {
      nodes: [...nodes],
      depth,
      score,
      edgeWeights: edgeWeights.map((weight) => clamp01(weight)),
      nodeScores,
      facetCoverage: coverage,
      coveredFacets,
      hubDamping: Number.isFinite(dampingGeo) ? dampingGeo : 0,
    };
  };

  // Deduplicate seeds, drop untrusted ones, and sort for input-order independence.
  const seedSet = new Set<string>();
  for (const rawSeed of input.seedIds ?? []) {
    if (typeof rawSeed !== "string") continue;
    const seed = rawSeed.trim();
    if (seed.length === 0) continue;
    if (isUntrustedNode(seed)) continue;
    seedSet.add(seed);
  }
  const seeds = [...seedSet].sort(compareChainIds);

  const chainsByKey = new Map<string, MultiHopChain>();
  const comparePaths = (a: PartialPath, b: PartialPath): number => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 1e-12) return diff;
    return compareNodeTuples(a.nodes, b.nodes);
  };

  for (const seed of seeds) {
    const root: PartialPath = {
      nodes: [seed],
      edgeWeights: [],
      dampings: [],
      visited: new Set<string>([seed]),
      score: 1,
    };
    let frontier: PartialPath[] = [root];

    for (let depth = 2; depth <= maxDepth; depth += 1) {
      const expanded: PartialPath[] = [];
      for (const path of frontier) {
        const last = path.nodes[path.nodes.length - 1] as string;
        const neighbours = trustedAdjacency.get(last);
        if (neighbours === undefined || neighbours.size === 0) continue;

        // Deterministic neighbour ranking, bounded by maxNeighborsPerNode.
        const rankedNeighbours = [...neighbours.values()]
          .filter((edge) => !path.visited.has(edge.id))
          .map((edge) => {
            const relevance = 0.25 + 0.75 * scoreOfNode(edge.id);
            const heuristic = edge.weight * edge.damping * relevance;
            return { edge, heuristic };
          })
          .sort(
            (a, b) =>
              b.heuristic - a.heuristic ||
              compareChainIds(a.edge.id, b.edge.id),
          )
          .slice(0, maxNeighbors);

        for (const { edge } of rankedNeighbours) {
          if (path.visited.has(edge.id)) continue;
          const nodes = [...path.nodes, edge.id];
          const edgeWeights = [...path.edgeWeights, edge.weight];
          const dampings = [...path.dampings, edge.damping];
          const chain = evaluateChain(nodes, edgeWeights, dampings);
          const key = nodes.join("\u0000");
          const existing = chainsByKey.get(key);
          if (existing === undefined || chain.score > existing.score) {
            chainsByKey.set(key, chain);
          }
          const visited = new Set(path.visited);
          visited.add(edge.id);
          expanded.push({
            nodes,
            edgeWeights,
            dampings,
            visited,
            score: chain.score,
          });
        }
      }

      expanded.sort(comparePaths);
      frontier = expanded.slice(0, beamWidth);
      if (frontier.length === 0) break;
    }
  }

  const allChains = [...chainsByKey.values()];
  allChains.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > 1e-12) return diff;
    return compareNodeTuples(a.nodes, b.nodes);
  });
  const chains = allChains.slice(0, maxChains);

  const boostByEvidenceId = new Map<string, number>();
  for (const chain of chains) {
    for (const id of chain.nodes) {
      const existing = boostByEvidenceId.get(id);
      if (existing === undefined || chain.score > existing) {
        boostByEvidenceId.set(id, chain.score);
      }
    }
  }

  // Candidate bridges are derived from ALL discovered chains (before the
  // `maxChains` truncation), so high-scoring depth-2 prefix chains filling the
  // returned window can never silently drop a valid depth-3/4 target.
  const candidateBoost = new Map<string, number>();
  for (const chain of allChains) {
    for (let index = 2; index < chain.nodes.length; index += 1) {
      const id = chain.nodes[index] as string;
      const existing = candidateBoost.get(id);
      if (existing === undefined || chain.score > existing) {
        candidateBoost.set(id, chain.score);
      }
    }
  }
  const candidateIds = [...candidateBoost.entries()]
    .sort((a, b) => b[1] - a[1] || compareChainIds(a[0], b[0]))
    .slice(0, maxChains)
    .map(([id]) => id);

  return {
    chains,
    boostByEvidenceId,
    candidateIds,
    maxDepth,
  };
}
