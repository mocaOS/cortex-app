/**
 * HippoRAG-2-style edge weighting and balanced phrase/passage seeding for
 * personalized PageRank over the knowledge graph.
 *
 * HippoRAG-2 (Gutiérrez et al., 2024) found that treating every edge the same
 * makes the graph's co-occurrence layer dominate retrieval: a predicate-less
 * `co_occurs` edge between two frequently mentioned passages can outweigh a
 * curated `FOUNDED` relation. The fix is an explicit weight hierarchy —
 *
 *   typed relation > derivation > semantic synonymy > entity mention > co-occurrence
 *
 * — plus a seeded PPR whose phrase (entity / fact) reset probability is not
 * drowned out by the far more numerous passage nodes. Both are implemented
 * here as pure, deterministic helpers so the engine can stay oblivious to the
 * policy:
 *
 *  - {@link relationEdgeWeight} / {@link synonymEdgeWeight} /
 *    {@link derivationEdgeWeight} map an edge's provenance and base weight to
 *    the multiplier used by {@link personalizedPageRank}.
 *  - {@link computeBalancedPprSeeds} normalizes entity/fact seeds and passage
 *    seeds separately, then mixes them with a small passage balance factor
 *    (`0.05` by default) so a long tail of passages cannot outvote a handful of
 *    specific entities.
 *
 * Wave 28 adds two evidence-driven edge families on top of that hierarchy
 * without changing any Wave 27 weight:
 *
 *  - {@link semanticGainEdgeWeight} prices an explored neighbor by how much
 *    *novel* information it would add (SG²RAG): a `Novel` neighbor gains weight
 *    while a `Redundant` one is nearly free, yet a typed relation edge always
 *    stays the primary signal.
 *  - {@link evidenceLinkEdgeWeight} prices an EvLink-style evidence link by how
 *    strongly it grounds a claim (relation-grounded vs endpoint alignment).
 *
 * Both apply the I11 poisoning cap: an `untrusted_external` endpoint only ever
 * contributes a tenth of its nominal weight, so a planted external bridge
 * cannot hijack the top of a PPR ranking.
 *
 * Typical usage:
 *
 * ```ts
 * const seeds = computeBalancedPprSeeds({
 *   entitySeeds: new Map([["artist:1", 1], ["style:abstract", 0.6]]),
 *   tripleEntitySeeds: new Map([["artist:1", 0.8]]),
 *   passageSeeds: new Map(passages.map((p) => [p.id, p.denseScore])),
 * });
 * const result = personalizedPageRank(nodes, edges, seeds);
 * ```
 */

import type { IntegrityLevel } from "./types.ts";

/**
 * Edge-weight multipliers, ordered strongest to weakest.
 *
 * `typedRelation` covers LLM-extracted or curated semantic predicates
 * (`FOUNDED`, `CREATED_BY`, `PART_OF`, ...). `derivation` covers edges the
 * graph itself derived (strictly derived structure beats loose synonymy).
 * `synonym` is a dense embedding similarity link; `entityMention` is a plain
 * "this passage mentions this entity" link; `coOccurs` is the predicate-less
 * co-occurrence layer that must never dominate.
 */
export const PPR_EDGE_WEIGHTS = {
  typedRelation: 2.4,
  derivation: 2.0,
  synonym: 1.5,
  coOccurs: 0.6,
  entityMention: 1.0,
} as const;

/**
 * True when a predicate is the placeholder co-occurrence layer — absent,
 * empty/whitespace, or one of the two spellings the graph builder emits.
 */
export function isCoOccurrencePredicate(predicate: string | null | undefined): boolean {
  if (typeof predicate !== "string") return true;
  const trimmed = predicate.trim().toLowerCase();
  return trimmed === "" || trimmed === "co_occurs" || trimmed === "cooccurs";
}

/**
 * Weight for a relation edge.
 *
 * Co-occurrence edges are compressed logarithmically and hard-capped at
 * `0.6 * 1.6 = 0.96`, so even a 50-mention pair stays below a curated typed
 * relation at base weight 1 (`2.4 * 1.25 = 3.0`). Typed relations grow more
 * slowly still and cap at `2.4 * 1.8 = 4.32` to keep hub edges from exploding.
 *
 * A missing, non-finite or non-positive `baseWeight` is treated as `1`.
 */
export function relationEdgeWeight(
  predicate: string | null | undefined,
  baseWeight?: number | null,
): number {
  const w =
    typeof baseWeight === "number" && Number.isFinite(baseWeight) && baseWeight > 0
      ? baseWeight
      : 1;
  if (isCoOccurrencePredicate(predicate)) {
    return PPR_EDGE_WEIGHTS.coOccurs * Math.min(1.6, 0.7 + 0.3 * Math.log1p(w));
  }
  return PPR_EDGE_WEIGHTS.typedRelation * Math.min(1.8, 1 + 0.25 * Math.log1p(w));
}

/**
 * Weight for a synonymy edge, scaled by embedding cosine similarity.
 *
 * The cosine is clamped into `[0.5, 1.0]` (non-finite input falls to the `0.5`
 * floor), yielding weights in `[0.75, 1.5]`. At a typical `0.85`–`0.95`
 * similarity this sits clearly above co-occurrence but slightly below a direct
 * typed relation — semantic paraphrase should help recall without rewriting
 * the graph's curated facts.
 */
export function synonymEdgeWeight(cosine: number): number {
  const finite = Number.isFinite(cosine) ? cosine : 0.5;
  const clamped = Math.min(1, Math.max(0.5, finite));
  return PPR_EDGE_WEIGHTS.synonym * clamped;
}

/**
 * Weight for a derived edge. Weakly implied derivations (`"weak"`) are
 * discounted to 60% so strict structure keeps priority.
 */
export function derivationEdgeWeight(edgeStrength?: "strict" | "weak" | string | null): number {
  return edgeStrength === "weak"
    ? PPR_EDGE_WEIGHTS.derivation * 0.6
    : PPR_EDGE_WEIGHTS.derivation;
}

/**
 * Ceiling of a typed relation edge: `PPR_EDGE_WEIGHTS.typedRelation * 1.8`.
 *
 * This is exactly the cap {@link relationEdgeWeight} already enforces for an
 * arbitrarily repeated typed relation (`2.4 * 1.8 = 4.32`). Wave 28 re-exports
 * it so the semantic-gain ceiling can be expressed relative to the strongest
 * possible typed edge instead of a magic number.
 */
export const MAX_TYPED_RELATION_WEIGHT = PPR_EDGE_WEIGHTS.typedRelation * 1.8;

/**
 * Hard spec cap for {@link semanticGainEdgeWeight}: `1.5 * 4.32 = 6.48`.
 *
 * A semantic-gain edge may never be worth more than 1.5x the strongest typed
 * relation edge. The actual gain multiplier is far below this ceiling
 * (`semanticGainBase = 1.8`), so the cap is a guard against future tuning, not
 * a weight any current input reaches.
 */
export const SEMANTIC_GAIN_WEIGHT_CAP = MAX_TYPED_RELATION_WEIGHT * 1.5;

/**
 * Wave 28 edge-weight bases.
 *
 * Kept in a separate object (rather than added to {@link PPR_EDGE_WEIGHTS}) so
 * the Wave 27 weight table and its key set stay exactly as they were.
 *
 *  - `semanticGainBase` (1.8) scales a fully `Novel` neighbor. At `gain = 1`
 *    that is `1.8`, still below a single typed relation
 *    (`2.4 * 1.25 = 3.0`), so typed relations keep precedence while novel
 *    neighbors sit well above the `co_occurs` band (`0.6`).
 *  - `relationGroundedLink` (2.1) is an EvLink evidence link backed by an
 *    explicit relation; `endpointAlignmentLink` (1.2) only aligns endpoints.
 *  - `untrustedBridgeCap` (0.1) is the I11 poisoning cap applied to any edge
 *    whose endpoint is `untrusted_external`.
 */
export const WAVE28_PPR_EDGE_WEIGHTS = {
  semanticGainBase: 1.8,
  relationGroundedLink: 2.1,
  endpointAlignmentLink: 1.2,
  untrustedBridgeCap: 0.1,
} as const;

/**
 * Wave 35 edge-weight bases for the zero-token cross-document bridges.
 *
 * Kept in their own object so the Wave 28 table (and every value a Wave 28 test
 * pins) stays byte-identical.
 *
 *  - `claimAlgebraLink` (`1.4`) is a claim-key bridge — a shared entity-scoped
 *    claim key (`SUPERSEDES`/`CORROBORATES`/`CONTRADICTS`/`COMPARES`). It sits
 *    above a plain `endpoint_alignment` (`1.2`) because two documents asserting
 *    the same specific claim is a stronger signal than two documents mentioning
 *    the same named entity, and below a `relation_grounded` link (`2.1`) because
 *    no extracted relation backs it.
 *  - `joinKeyLink` (`0.9`) is a rare-join-key bridge (`2024-03-01`,
 *    `ISO-27001`, `240 GB`). It is high precision but semantically shallow, so
 *    it lands between the `co_occurs` band (`0.6`) and an entity-mention link
 *    (`1.0`).
 *
 * Both still pass through {@link evidenceLinkEdgeWeight}'s I11 cap, so an
 * `untrusted_external` endpoint contributes a tenth of the base.
 */
export const WAVE35_PPR_EDGE_WEIGHTS = {
  claimAlgebraLink: 1.4,
  joinKeyLink: 0.9,
} as const;

/** Clamp into `[0, 1]`; non-finite input falls back to `fallback`. */
function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/** Apply the I11 `0.1x` poisoning cap for `untrusted_external` endpoints. */
function applyIntegrityCap(weight: number, integrity?: IntegrityLevel): number {
  return integrity === "untrusted_external"
    ? weight * WAVE28_PPR_EDGE_WEIGHTS.untrustedBridgeCap
    : weight;
}

/**
 * Weight for a semantic-gain edge (SG²RAG exploration bonus).
 *
 * `gain` is the normalized novelty of the neighbor in `[0, 1]` — `Novel` 1.0,
 * `Significant` 0.6, `Minor` 0.25, `Redundant` 0.05 — so
 * {@link semanticGainEdgeWeight} is monotone in gain:
 *
 *   `Novel 1.8 > Significant 1.08 > Minor 0.45 > Redundant 0.09`
 *
 * (`Redundant` deliberately lands on the same `0.09` band the Wave 27
 * `typedRelation`/`synonym` helpers reserve for near-worthless links.)
 *
 * Non-finite gains are treated as `0`; finite gains are clamped into `[0, 1]`
 * and the result is hard-capped at {@link SEMANTIC_GAIN_WEIGHT_CAP}. An
 * `untrusted_external` neighbor is capped to a tenth of that value (I11), so a
 * planted external bridge cannot outrank a genuine relation or a `Novel`
 * internal neighbor.
 */
export function semanticGainEdgeWeight(gain: number, integrity?: IntegrityLevel): number {
  const clamped = clampUnit(gain, 0);
  const raw = Math.min(
    SEMANTIC_GAIN_WEIGHT_CAP,
    WAVE28_PPR_EDGE_WEIGHTS.semanticGainBase * clamped,
  );
  return applyIntegrityCap(raw, integrity);
}

/**
 * Every evidence-link kind the store can write (Wave 35 widens the Wave 28
 * pair with the two zero-token cross-document bridges).
 */
export type EvidenceLinkWeightKind =
  | "relation_grounded"
  | "endpoint_alignment"
  | "claim_algebra"
  | "join_key";

/**
 * Weight for an EvLink-style evidence link.
 *
 * `kind` selects the base: a `relation_grounded` link (an explicit relation
 * backs the claim) starts at `2.1`, an `endpoint_alignment` link (the evidence
 * merely shares endpoints) starts at `1.2`, a `claim_algebra` bridge at `1.4`
 * and a `join_key` bridge at `0.9` (Wave 35). `confidence` in `[0, 1]` scales
 * the base by `0.5 + 0.5 * confidence`, so a fully confident link keeps its full
 * base weight — below a typed relation (`3.0` at base weight 1) and well above
 * the `co_occurs` band — while an unconfident one still carries half.
 *
 * Non-finite confidences fall back to `0.5`. `untrusted_external` endpoints are
 * capped to a tenth of the resulting weight (I11 poisoning cap).
 */
export function evidenceLinkEdgeWeight(
  kind: EvidenceLinkWeightKind,
  confidence = 1,
  integrity?: IntegrityLevel,
): number {
  const clamped = clampUnit(confidence, 0.5);
  const base =
    kind === "relation_grounded"
      ? WAVE28_PPR_EDGE_WEIGHTS.relationGroundedLink
      : kind === "endpoint_alignment"
        ? WAVE28_PPR_EDGE_WEIGHTS.endpointAlignmentLink
        : kind === "claim_algebra"
          ? WAVE35_PPR_EDGE_WEIGHTS.claimAlgebraLink
          : WAVE35_PPR_EDGE_WEIGHTS.joinKeyLink;
  return applyIntegrityCap(base * (0.5 + 0.5 * clamped), integrity);
}

/** Input for {@link computeBalancedPprSeeds}. */
export interface BalancedPprSeedsInput {
  /** Curated + auto + entity-vector matched entity seeds (nodeId -> positive weight). */
  entitySeeds: ReadonlyMap<string, number>;
  /** Optional triple-matched entity seeds (nodeId -> positive weight, HippoRAG-2 fact linking). */
  tripleEntitySeeds?: ReadonlyMap<string, number>;
  /** Passage/belief dense+lexical seeds (nodeId -> positive weight). */
  passageSeeds: ReadonlyMap<string, number>;
  /** Passage reset balance factor when phrase/entity seeds exist (HippoRAG-2 default 0.05). */
  passageWeightFactor?: number;
  /** Multiplier for triple-linked entity seeds relative to direct entity seeds (default 1.4). */
  tripleSeedBoost?: number;
}

const DEFAULT_PASSAGE_WEIGHT_FACTOR = 0.05;
const DEFAULT_TRIPLE_SEED_BOOST = 1.4;

function collectPositive(
  seeds: ReadonlyMap<string, number> | undefined,
): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  if (!seeds) return out;
  for (const [id, weight] of seeds) {
    if (typeof id !== "string" || id.trim() === "") continue;
    if (!Number.isFinite(weight) || weight <= 0) continue;
    out.push([id, weight]);
  }
  return out;
}

function normalizeMap(weights: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  let total = 0;
  for (const weight of weights.values()) total += weight;
  if (!Number.isFinite(total) || total <= 0) return out;
  for (const [id, weight] of weights) out.set(id, weight / total);
  return out;
}

/**
 * Build the PPR seed distribution from phrase (entity/fact) and passage seeds.
 *
 * Phrase seeds (curated/auto/entity-vector seeds plus boosted triple-linked
 * entity seeds) and passage seeds are normalized independently to sum to 1,
 * then mixed with `alpha = passageWeightFactor` (clamped to `[0.01, 0.95]`,
 * default `0.05`):
 *
 *   `seed(node) = (1 - alpha) * phraseNorm(node) + alpha * passageNorm(node)`
 *
 * so passage mass is a fixed minority of the reset distribution regardless of
 * how many passages were retrieved. Triple-linked entity seeds are scaled by
 * `tripleSeedBoost` (default `1.4`) before normalization, because a fact that
 * matched an entity triple is stronger evidence than a loose entity-vector
 * match.
 *
 * Non-finite and non-positive entries are ignored. An empty side simply gives
 * all of its mass to the other side; if neither side has a positive seed the
 * result is an empty map (no uniform fallback — callers decide that).
 */
export function computeBalancedPprSeeds(input: BalancedPprSeedsInput): Map<string, number> {
  const boostInput = input.tripleSeedBoost;
  const tripleSeedBoost =
    typeof boostInput === "number" && Number.isFinite(boostInput) && boostInput > 0
      ? boostInput
      : DEFAULT_TRIPLE_SEED_BOOST;

  const phraseWeights = new Map<string, number>();
  for (const [id, weight] of collectPositive(input.entitySeeds)) {
    phraseWeights.set(id, (phraseWeights.get(id) ?? 0) + weight);
  }
  for (const [id, weight] of collectPositive(input.tripleEntitySeeds)) {
    phraseWeights.set(id, (phraseWeights.get(id) ?? 0) + weight * tripleSeedBoost);
  }

  const passageWeights = new Map<string, number>();
  for (const [id, weight] of collectPositive(input.passageSeeds)) {
    passageWeights.set(id, (passageWeights.get(id) ?? 0) + weight);
  }

  const phraseNorm = normalizeMap(phraseWeights);
  const passageNorm = normalizeMap(passageWeights);

  if (phraseNorm.size === 0 && passageNorm.size === 0) return new Map();
  if (passageNorm.size === 0) return phraseNorm;
  if (phraseNorm.size === 0) return passageNorm;

  const factorInput = input.passageWeightFactor;
  const alpha =
    typeof factorInput === "number" && Number.isFinite(factorInput)
      ? Math.min(0.95, Math.max(0.01, factorInput))
      : DEFAULT_PASSAGE_WEIGHT_FACTOR;

  const phraseMass = 1 - alpha;
  const mixed = new Map<string, number>();
  for (const [id, weight] of phraseNorm) mixed.set(id, phraseMass * weight);
  for (const [id, weight] of passageNorm) {
    mixed.set(id, (mixed.get(id) ?? 0) + alpha * weight);
  }
  return normalizeMap(mixed);
}
