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
