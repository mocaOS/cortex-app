/**
 * Zero-LLM sentence↔entity bridge activation (LinearRAG).
 *
 * LinearRAG's insight is that the expensive part of "graph RAG with entity
 * linking" is not the graph walk; it is deciding *which relationships matter*
 * for a query. A bipartite sentence↔entity graph already contains that
 * information: a sentence that mentions the seed entity and one other entity is
 * a bridge, and a bridge that keeps receiving activation over a couple of
 * propagation rounds is a relationship the query should see. No LLM call is
 * needed, only two cheap rounds of:
 *
 *     sentenceScore(s) = max_{e' ∈ s} w(s,e') · a(e')
 *     a_next(e)        = max(a(e), damping · Σ_{s ∋ e} w(s,e') · sentenceScore(s))
 *
 * Mention class weights encode how strongly a sentence attaches to an entity:
 * `primary` (the sentence's subject) `1.0`, `explicit` (an entity resolved in
 * the sentence) `0.8`, `incidental` (a passing mention) `0.4`. Propagation is
 * monotone — `max(a, …)` — so an entity never loses the activation it earned in
 * an earlier round, and the damping factor keeps a long chain from dominating.
 *
 * The result is the top entities by activation, deterministic (ties break by
 * entity id), with activations below `minActivation` pruned. Pure: no model, no
 * socket, no clock, no randomness.
 */

/** How strongly a mention attaches its sentence to an entity. */
export type MentionClass = "primary" | "explicit" | "incidental";

/** Class weight table; an unknown/absent class behaves as `explicit`. */
export const MENTION_CLASS_WEIGHTS: Readonly<Record<MentionClass, number>> = {
  primary: 1,
  explicit: 0.8,
  incidental: 0.4,
};

/** One sentence-level seed: the query's own evidence sentence. */
export interface MentionBridgeSeed {
  evidenceId: string;
  sentenceIndex: number;
  /** Seed strength in `[0, 1]`; defaults to `1`. */
  weight?: number;
}

/** One sentence→entity mention edge. */
export interface SentenceMention {
  evidenceId: string;
  sentenceIndex: number;
  entityId: string;
  /** Mention class; defaults to `"explicit"`. */
  kind?: MentionClass;
  /** Explicit edge weight override in `[0, 1]`; wins over `kind`. */
  weight?: number;
}

export interface MentionActivationInput {
  seeds: readonly MentionBridgeSeed[];
  mentions: readonly SentenceMention[];
  /** Propagation rounds, clamped to `1..3`; defaults to `2`. */
  iterations?: number;
  /** Damping of each propagation step, clamped to `[0, 1]`; defaults to `0.85`. */
  damping?: number;
  /** Entities below this activation are pruned; defaults to `1e-3`. */
  minActivation?: number;
  /** Maximum entities returned; defaults to `24`. */
  maxEntities?: number;
}

/** One activated entity, ready for the retrieval window. */
export interface EntityActivation {
  entityId: string;
  /** Final activation after the propagation rounds; `>= minActivation`. */
  activation: number;
}

/** Defaults, named so a caller can reason about the same numbers in traces. */
export const DEFAULT_MENTION_ITERATIONS = 2;
export const DEFAULT_MENTION_DAMPING = 0.85;
export const DEFAULT_MIN_ACTIVATION = 1e-3;
export const DEFAULT_MAX_ACTIVATED_ENTITIES = 24;
/**
 * Numeric convergence epsilon for early stopping. Deliberately fixed and tiny:
 * `minActivation` is a *pruning* threshold and must not cut propagation short.
 */
export const CONVERGENCE_EPSILON = 1e-9;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function resolveNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function sentenceKey(evidenceId: string, sentenceIndex: number): string {
  return `${evidenceId}\u0000${sentenceIndex}`;
}

/** Class weight of one mention; an explicit `weight` override wins. */
function mentionWeight(mention: SentenceMention): number {
  if (typeof mention.weight === "number" && Number.isFinite(mention.weight)) {
    return clamp01(mention.weight);
  }
  const kind = mention.kind ?? "explicit";
  return MENTION_CLASS_WEIGHTS[kind] ?? MENTION_CLASS_WEIGHTS.explicit;
}

interface SentenceNode {
  key: string;
  /** entity id → strongest mention weight in this sentence. */
  entities: Map<string, number>;
}

/**
 * Runs sentence↔entity bridge activation from query seeds.
 *
 * Every sentence mentioned in `mentions` is a node; a mention edge carries its
 * class weight (`primary 1.0`, `explicit 0.8`, `incidental 0.4`, or an explicit
 * `weight` override). Seeds initialize the activation of the entities their
 * sentence mentions (`seedWeight · edgeWeight`, taking the max), then
 * `iterations` rounds (default 2, clamped to 1..3) propagate:
 * `sentenceScore = max(w · a)` over the sentence's entities, and
 * `a_next(e) = max(a(e), damping · Σ_{s ∋ e} w · sentenceScore)`.
 *
 * Entities below `minActivation` (default `1e-3`) are pruned **after** all
 * requested rounds have run (`minActivation` is a pruning floor, not a
 * convergence threshold; early stopping uses a fixed `1e-9` epsilon); the rest
 * are sorted by activation descending with `entityId ASC` as the deterministic
 * tie-break, and capped at `maxEntities` (default 24). No seeds — or a seed
 * whose sentence has no mentions — returns an empty list. Repeated runs on the
 * same input return the identical array.
 */
export function activateMentionBridges(
  input: MentionActivationInput,
): EntityActivation[] {
  const seeds = Array.isArray(input.seeds) ? input.seeds : [];
  const mentions = Array.isArray(input.mentions) ? input.mentions : [];
  const iterations = Math.round(
    resolveNumber(input.iterations, DEFAULT_MENTION_ITERATIONS, 1, 3),
  );
  const damping = resolveNumber(input.damping, DEFAULT_MENTION_DAMPING, 0, 1);
  const minActivation = resolveNumber(
    input.minActivation,
    DEFAULT_MIN_ACTIVATION,
    0,
    Number.POSITIVE_INFINITY,
  );
  const maxEntities = Math.round(
    resolveNumber(
      input.maxEntities,
      DEFAULT_MAX_ACTIVATED_ENTITIES,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
  );
  if (maxEntities <= 0) return [];

  const sentences = new Map<string, SentenceNode>();
  const entityIds = new Set<string>();
  for (const mention of mentions) {
    if (mention === null || mention === undefined) continue;
    const evidenceId = String(mention.evidenceId ?? "");
    const entityId = String(mention.entityId ?? "");
    if (entityId.length === 0) continue;
    const weight = mentionWeight(mention);
    if (weight <= 0) continue;
    const key = sentenceKey(evidenceId, mention.sentenceIndex);
    let node = sentences.get(key);
    if (node === undefined) {
      node = { key, entities: new Map<string, number>() };
      sentences.set(key, node);
    }
    const existing = node.entities.get(entityId) ?? 0;
    if (weight > existing) node.entities.set(entityId, weight);
    entityIds.add(entityId);
  }

  let activation = new Map<string, number>();
  for (const entityId of entityIds) activation.set(entityId, 0);

  // Seeds light up the entities of their own sentence.
  for (const seed of seeds) {
    if (seed === null || seed === undefined) continue;
    const key = sentenceKey(String(seed.evidenceId ?? ""), seed.sentenceIndex);
    const node = sentences.get(key);
    if (node === undefined) continue;
    const seedWeight =
      typeof seed.weight === "number" && Number.isFinite(seed.weight)
        ? clamp01(seed.weight)
        : 1;
    if (seedWeight <= 0) continue;
    for (const [entityId, weight] of node.entities) {
      const value = seedWeight * weight;
      if (value > (activation.get(entityId) ?? 0)) activation.set(entityId, value);
    }
  }

  // Entity → sentence index, so each round is linear in mention edges.
  const entitySentences = new Map<string, Array<{ key: string; weight: number }>>();
  for (const node of sentences.values()) {
    for (const [entityId, weight] of node.entities) {
      const list = entitySentences.get(entityId) ?? [];
      list.push({ key: node.key, weight });
      entitySentences.set(entityId, list);
    }
  }

  for (let round = 0; round < iterations; round += 1) {
    // Sentence scores use the previous round's activations (synchronous update).
    const sentenceScores = new Map<string, number>();
    for (const node of sentences.values()) {
      let score = 0;
      for (const [entityId, weight] of node.entities) {
        const value = weight * (activation.get(entityId) ?? 0);
        if (value > score) score = value;
      }
      sentenceScores.set(node.key, score);
    }
    const next = new Map(activation);
    let maxDelta = 0;
    for (const entityId of entityIds) {
      let propagated = 0;
      for (const edge of entitySentences.get(entityId) ?? []) {
        propagated += edge.weight * (sentenceScores.get(edge.key) ?? 0);
      }
      const current = activation.get(entityId) ?? 0;
      const value = Math.max(current, damping * propagated);
      next.set(entityId, value);
      const delta = value - current;
      if (delta > maxDelta) maxDelta = delta;
    }
    activation = next;
    // Fixed numeric convergence epsilon, never the pruning floor: with a large
    // `minActivation` the propagation must still run every requested round, and
    // only the *output* is pruned afterwards.
    if (maxDelta < CONVERGENCE_EPSILON) break;
  }

  const out: EntityActivation[] = [];
  for (const [entityId, value] of activation) {
    if (!Number.isFinite(value) || value < minActivation) continue;
    out.push({ entityId, activation: value });
  }
  out.sort((left, right) => {
    if (left.activation !== right.activation) return right.activation - left.activation;
    return left.entityId < right.entityId ? -1 : left.entityId > right.entityId ? 1 : 0;
  });
  return out.slice(0, maxEntities);
}
