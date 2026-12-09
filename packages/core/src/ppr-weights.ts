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
