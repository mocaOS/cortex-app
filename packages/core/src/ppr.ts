/**
 * HippoRAG-2-style Personalized PageRank over an undirected weighted graph.
 *
 * Deterministic power iteration: damping 0.5, tolerance 1e-6, max 30 iterations.
 * Seeds carry caller-computed specificity (entity: 1/max(1, evidenceDegree),
 * passage: 0.05 * denseScore).
 */

export interface PprGraphNode {
  id: string;
  type?: string;
}

export interface PprGraphEdge {
  source: string;
  target: string;
  weight?: number;
}

export interface PprOptions {
  damping?: number;
  tolerance?: number;
  maxIterations?: number;
}

export interface PprResult {
  scores: Map<string, number>;
  iterations: number;
  converged: boolean;
}

export type PprSeeds = Map<string, number> | Record<string, number>;

function normalizeSeeds(seeds: PprSeeds, ids: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const entries = seeds instanceof Map ? seeds.entries() : Object.entries(seeds);
  let total = 0;
  for (const [id, weight] of entries) {
    if (!Number.isFinite(weight) || weight <= 0) continue;
    out.set(id, (out.get(id) ?? 0) + weight);
    total += weight;
  }
  if (total <= 0) {
    const uniform = 1 / Math.max(1, ids.length);
    for (const id of ids) out.set(id, uniform);
    return out;
  }
  for (const [id, weight] of out) out.set(id, weight / total);
  return out;
}

export function personalizedPageRank(
  nodes: PprGraphNode[],
  edges: PprGraphEdge[],
  seeds: PprSeeds,
  options: PprOptions = {},
): PprResult {
  const damping = options.damping ?? 0.5;
  const tolerance = options.tolerance ?? 1e-6;
  const maxIterations = options.maxIterations ?? 30;

  const ids = new Set<string>();
  for (const node of nodes) ids.add(node.id);
  for (const edge of edges) {
    ids.add(edge.source);
    ids.add(edge.target);
  }
  const ordered = [...ids].sort();
  const count = ordered.length;
  if (count === 0) {
    return { scores: new Map(), iterations: 0, converged: true };
  }
  const index = new Map<string, number>();
  for (let i = 0; i < count; i += 1) index.set(ordered[i] as string, i);

  const adjacency: Array<Map<number, number>> = Array.from({ length: count }, () => new Map());
  for (const edge of edges) {
    const from = index.get(edge.source);
    const to = index.get(edge.target);
    if (from === undefined || to === undefined || from === to) continue;
    const weight = edge.weight === undefined ? 1 : edge.weight;
    if (!Number.isFinite(weight) || weight <= 0) continue;
    const forward = adjacency[from] as Map<number, number>;
    const backward = adjacency[to] as Map<number, number>;
    forward.set(to, (forward.get(to) ?? 0) + weight);
    backward.set(from, (backward.get(from) ?? 0) + weight);
  }

  const outWeight = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    let sum = 0;
    for (const weight of (adjacency[i] as Map<number, number>).values()) sum += weight;
    outWeight[i] = sum;
  }

  const personal = new Float64Array(count);
  for (const [id, weight] of normalizeSeeds(seeds, ordered)) {
    const idx = index.get(id);
    if (idx !== undefined) personal[idx] = weight;
  }

  let x = Float64Array.from(personal);
  let iterations = 0;
  let converged = false;
  const y = new Float64Array(count);
  for (let iter = 0; iter < maxIterations; iter += 1) {
    iterations = iter + 1;
    y.fill(0);
    let dangling = 0;
    for (let i = 0; i < count; i += 1) {
      const mass = x[i] ?? 0;
      if (mass === 0) continue;
      const neighbors = adjacency[i] as Map<number, number>;
      const weightSum = outWeight[i] ?? 0;
      if (weightSum === 0) {
        dangling += mass;
        continue;
      }
      for (const [target, weight] of neighbors) {
        y[target] = (y[target] ?? 0) + (mass * weight) / weightSum;
      }
    }
    let delta = 0;
    for (let i = 0; i < count; i += 1) {
      const next =
        (1 - damping) * (personal[i] ?? 0) +
        damping * ((y[i] ?? 0) + dangling * (personal[i] ?? 0));
      delta += Math.abs(next - (x[i] ?? 0));
      y[i] = next;
    }
    const previous = x;
    x = Float64Array.from(y);
    if (delta < tolerance) {
      converged = true;
      previous.fill(0);
      break;
    }
  }

  const ranked = ordered
    .map((id, idx) => ({ id, score: x[idx] ?? 0 }))
    .sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const scores = new Map<string, number>();
  for (const entry of ranked) scores.set(entry.id, entry.score);
  return { scores, iterations, converged };
}

/** Graph-native specificity for an entity seed. */
export function specificitySeed(evidenceDegree: number): number {
  return 1 / Math.max(1, evidenceDegree);
}
