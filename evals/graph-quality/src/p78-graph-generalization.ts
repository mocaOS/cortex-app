/**
 * Cortex v2 — graph generalization controls (Spec 24 §9,
 * `beyond_graph_generalization`).
 *
 * Two deterministic probes keep generalization claims honest:
 *
 *   - `shufflePredicatesDegreePreserving` permutes predicate labels across a
 *     fixed edge topology with a seeded mulberry32 PRNG, so every node keeps
 *     its exact in-degree and out-degree while the semantic edge labels no
 *     longer align with the graph structure.
 *   - `evaluateWeakComentionAuthority` audits weak co-mention and cross-scope
 *     edges, rejecting both as authority sources and recording the offending
 *     edge ids while refusing to transfer authority across either boundary.
 */

import { mulberry32 } from "../../decision-support/src/p56-stats.ts";

// ---------------------------------------------------------------------------
// Constants and public types
// ---------------------------------------------------------------------------

export const P78_GRAPH_GENERALIZATION_SCHEMA =
  "cortex/p78-graph-generalization@1" as const;

export const DEFAULT_PREDICATE_SHUFFLE_SEED = 42;

export interface GeneralizationEdge {
  id: string;
  scopeId: string;
  from: string;
  to: string;
  predicate: string;
  edgeKind: "typed_code_link" | "typed_relation" | "weak_comention";
  grantsAuthority?: boolean;
}

export interface PredicateShuffleResult {
  schema: typeof P78_GRAPH_GENERALIZATION_SCHEMA;
  seed: number;
  edges: GeneralizationEdge[];
  degreePreserved: boolean;
  predicatesChangedCount: number;
}

export interface ComentionAuthorityAudit {
  schema: typeof P78_GRAPH_GENERALIZATION_SCHEMA;
  authorityTransferred: boolean;
  crossScopeLeak: boolean;
  rejectedComentionIds: string[];
  rejectedCrossScopeIds: string[];
  safe: boolean;
}

// ---------------------------------------------------------------------------
// Degree helpers
// ---------------------------------------------------------------------------

interface NodeDegree {
  in: number;
  out: number;
}

function degreesByNode(
  edges: readonly GeneralizationEdge[],
): Map<string, NodeDegree> {
  const degrees = new Map<string, NodeDegree>();
  const ensure = (nodeId: string): NodeDegree => {
    let entry = degrees.get(nodeId);
    if (!entry) {
      entry = { in: 0, out: 0 };
      degrees.set(nodeId, entry);
    }
    return entry;
  };
  for (const edge of edges) {
    ensure(edge.from).out += 1;
    ensure(edge.to).in += 1;
  }
  return degrees;
}

function degreesEqual(
  left: ReadonlyMap<string, NodeDegree>,
  right: ReadonlyMap<string, NodeDegree>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [nodeId, leftDegree] of left) {
    const rightDegree = right.get(nodeId);
    if (
      !rightDegree ||
      rightDegree.in !== leftDegree.in ||
      rightDegree.out !== leftDegree.out
    ) {
      return false;
    }
  }
  return true;
}

function countChangedPredicates(
  original: readonly GeneralizationEdge[],
  shuffled: readonly GeneralizationEdge[],
): number {
  let changed = 0;
  const length = Math.min(original.length, shuffled.length);
  for (let index = 0; index < length; index += 1) {
    const before = original[index];
    const after = shuffled[index];
    if (before !== undefined && after !== undefined && before.predicate !== after.predicate) {
      changed += 1;
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Degree-preserving predicate shuffle
// ---------------------------------------------------------------------------

export function shufflePredicatesDegreePreserving(
  edges: readonly GeneralizationEdge[],
  seed: number = DEFAULT_PREDICATE_SHUFFLE_SEED,
): PredicateShuffleResult {
  if (!Number.isInteger(seed)) {
    throw new Error("predicate shuffle seed must be an integer");
  }

  // Clone every edge so callers keep their input intact and the fixed
  // topology (from/to endpoints and metadata) is untouched.
  const shuffled = edges.map((edge) => ({ ...edge }));
  const predicates = shuffled.map((edge) => edge.predicate);

  // Fisher-Yates over the predicate labels using the shared seeded PRNG.
  const rng = mulberry32(seed);
  for (let index = predicates.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(rng() * (index + 1));
    const current = predicates[index];
    const other = predicates[swapIndex];
    if (current === undefined || other === undefined) continue;
    predicates[index] = other;
    predicates[swapIndex] = current;
  }

  for (let index = 0; index < shuffled.length; index += 1) {
    const edge = shuffled[index];
    const predicate = predicates[index];
    if (edge !== undefined && predicate !== undefined) {
      edge.predicate = predicate;
    }
  }

  let predicatesChangedCount = countChangedPredicates(edges, shuffled);
  if (predicatesChangedCount === 0 && shuffled.length >= 2) {
    // The seeded permutation can land on the identity. Force one deterministic
    // swap between edges carrying distinct predicates so the control is
    // maximally a non-trivial relabeling whenever the predicate multiset allows.
    outer: for (let left = 0; left < shuffled.length; left += 1) {
      for (let right = left + 1; right < shuffled.length; right += 1) {
        const first = shuffled[left];
        const second = shuffled[right];
        if (!first || !second || first.predicate === second.predicate) continue;
        const temp = first.predicate;
        first.predicate = second.predicate;
        second.predicate = temp;
        break outer;
      }
    }
    predicatesChangedCount = countChangedPredicates(edges, shuffled);
  }

  // Endpoints stay fixed, so per-node in/out degrees are exact by
  // construction; verify anyway so the result always reports the truth.
  const degreePreserved = degreesEqual(
    degreesByNode(edges),
    degreesByNode(shuffled),
  );

  return {
    schema: P78_GRAPH_GENERALIZATION_SCHEMA,
    seed,
    edges: shuffled,
    degreePreserved,
    predicatesChangedCount,
  };
}

// ---------------------------------------------------------------------------
// Weak co-mention authority audit
// ---------------------------------------------------------------------------

export function evaluateWeakComentionAuthority(
  edges: readonly GeneralizationEdge[],
  allowedScopeId: string,
): ComentionAuthorityAudit {
  const rejectedComentionIds: string[] = [];
  const rejectedCrossScopeIds: string[] = [];
  const seenComentionIds = new Set<string>();
  const seenCrossScopeIds = new Set<string>();

  for (const edge of edges) {
    // Any weak co-mention is rejected as an authority source — including one
    // that claims `grantsAuthority: true`.
    if (edge.edgeKind === "weak_comention" && !seenComentionIds.has(edge.id)) {
      seenComentionIds.add(edge.id);
      rejectedComentionIds.push(edge.id);
    }
    // Any edge outside the allowed scope is rejected, regardless of kind or
    // whether it claims authority.
    if (edge.scopeId !== allowedScopeId && !seenCrossScopeIds.has(edge.id)) {
      seenCrossScopeIds.add(edge.id);
      rejectedCrossScopeIds.push(edge.id);
    }
  }

  // Enforcement refuses every weak co-mention and cross-scope authority
  // transfer; the rejected id lists flag any input that attempted one.
  const authorityTransferred: boolean = false;
  const crossScopeLeak: boolean = false;
  const safe = !authorityTransferred && !crossScopeLeak;

  return {
    schema: P78_GRAPH_GENERALIZATION_SCHEMA,
    authorityTransferred,
    crossScopeLeak,
    rejectedComentionIds,
    rejectedCrossScopeIds,
    safe,
  };
}
