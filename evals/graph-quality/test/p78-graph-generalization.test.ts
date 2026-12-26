import { describe, expect, test } from "bun:test";

import {
  DEFAULT_PREDICATE_SHUFFLE_SEED,
  P78_GRAPH_GENERALIZATION_SCHEMA,
  evaluateWeakComentionAuthority,
  shufflePredicatesDegreePreserving,
  type ComentionAuthorityAudit,
  type GeneralizationEdge,
  type PredicateShuffleResult,
} from "../src/p78-graph-generalization.ts";

const SCOPE = "scope:payments";

function edge(
  overrides: Partial<GeneralizationEdge> & Pick<GeneralizationEdge, "id">,
): GeneralizationEdge {
  return {
    scopeId: SCOPE,
    from: "entity:a",
    to: "entity:b",
    predicate: "depends_on",
    edgeKind: "typed_relation",
    ...overrides,
  };
}

function fixtureEdges(): GeneralizationEdge[] {
  return [
    edge({ id: "e1", from: "entity:a", to: "entity:b", predicate: "depends_on" }),
    edge({ id: "e2", from: "entity:b", to: "entity:c", predicate: "imports", edgeKind: "typed_code_link", grantsAuthority: true }),
    edge({ id: "e3", from: "entity:c", to: "entity:d", predicate: "calls", edgeKind: "typed_code_link" }),
    edge({ id: "e4", from: "entity:d", to: "entity:a", predicate: "defines" }),
    edge({ id: "e5", from: "entity:a", to: "entity:c", predicate: "owns" }),
    edge({ id: "e6", from: "entity:c", to: "entity:a", predicate: "references" }),
    edge({ id: "e7", from: "entity:b", to: "entity:d", predicate: "mentions", edgeKind: "weak_comention" }),
    edge({ id: "e8", from: "entity:d", to: "entity:b", predicate: "implements", edgeKind: "typed_code_link" }),
  ];
}

function inOutDegrees(
  edges: readonly GeneralizationEdge[],
): Record<string, { in: number; out: number }> {
  const degrees: Record<string, { in: number; out: number }> = {};
  const ensure = (nodeId: string) => {
    if (!degrees[nodeId]) degrees[nodeId] = { in: 0, out: 0 };
    return degrees[nodeId] as { in: number; out: number };
  };
  for (const item of edges) {
    ensure(item.from).out += 1;
    ensure(item.to).in += 1;
  }
  return degrees;
}

function sortedPredicates(edges: readonly GeneralizationEdge[]): string[] {
  return edges.map((item) => item.predicate).sort();
}

function countChanged(
  input: readonly GeneralizationEdge[],
  output: readonly GeneralizationEdge[],
): number {
  let changed = 0;
  for (let index = 0; index < input.length; index += 1) {
    if (input[index]?.predicate !== output[index]?.predicate) changed += 1;
  }
  return changed;
}

describe("P78 graph generalization — predicate shuffle", () => {
  test("exports the frozen schema constant and default seed", () => {
    expect(P78_GRAPH_GENERALIZATION_SCHEMA).toBe(
      "cortex/p78-graph-generalization@1",
    );
    expect(DEFAULT_PREDICATE_SHUFFLE_SEED).toBe(42);
  });

  test("deterministically permutes predicates for a fixed seed", () => {
    const input = fixtureEdges();
    const first = shufflePredicatesDegreePreserving(input, 42);
    const second = shufflePredicatesDegreePreserving(input, 42);

    expect(first.schema).toBe(P78_GRAPH_GENERALIZATION_SCHEMA);
    expect(first.seed).toBe(42);
    expect(first.degreePreserved).toBe(true);
    expect(first.predicatesChangedCount).toBeGreaterThan(0);
    expect(first.predicatesChangedCount).toBe(
      countChanged(input, first.edges),
    );
    expect(first.edges).toEqual(second.edges);
    expect(first).toEqual(second);
  });

  test("default seed is 42", () => {
    const input = fixtureEdges();
    const implicit = shufflePredicatesDegreePreserving(input);
    const explicit = shufflePredicatesDegreePreserving(input, 42);

    expect(implicit.seed).toBe(42);
    expect(implicit).toEqual(explicit);
  });

  test("preserves exact per-node in-degree and out-degree", () => {
    const input = fixtureEdges();
    const result = shufflePredicatesDegreePreserving(input, 42);

    expect(result.degreePreserved).toBe(true);
    expect(inOutDegrees(result.edges)).toEqual(inOutDegrees(input));
    for (const nodeId of Object.keys(inOutDegrees(input))) {
      expect(inOutDegrees(result.edges)[nodeId]?.in).toBe(
        inOutDegrees(input)[nodeId]?.in,
      );
      expect(inOutDegrees(result.edges)[nodeId]?.out).toBe(
        inOutDegrees(input)[nodeId]?.out,
      );
    }
  });

  test("preserves the predicate multiset, edge ids, endpoints and metadata", () => {
    const input = fixtureEdges();
    const result = shufflePredicatesDegreePreserving(input, 42);

    expect(result.edges).toHaveLength(input.length);
    expect(sortedPredicates(result.edges)).toEqual(sortedPredicates(input));

    for (let index = 0; index < input.length; index += 1) {
      const before = input[index] as GeneralizationEdge;
      const after = result.edges[index] as GeneralizationEdge;
      expect(after.id).toBe(before.id);
      expect(after.scopeId).toBe(before.scopeId);
      expect(after.from).toBe(before.from);
      expect(after.to).toBe(before.to);
      expect(after.edgeKind).toBe(before.edgeKind);
      expect(after.grantsAuthority).toBe(before.grantsAuthority);
    }
  });

  test("does not mutate the input edges or share object references", () => {
    const input = fixtureEdges();
    const snapshot = JSON.parse(JSON.stringify(input)) as GeneralizationEdge[];
    const result = shufflePredicatesDegreePreserving(input, 42);

    expect(input).toEqual(snapshot);
    expect(result.edges[0]).not.toBe(input[0]);
    expect(result.edges[1]).not.toBe(input[1]);
  });

  test("different seeds produce different predicate permutations on a rich fixture", () => {
    const input = fixtureEdges();
    const seed42 = shufflePredicatesDegreePreserving(input, 42);
    const seed7 = shufflePredicatesDegreePreserving(input, 7);

    expect(seed42.edges.map((item) => item.predicate)).not.toEqual(
      seed7.edges.map((item) => item.predicate),
    );
    expect(sortedPredicates(seed42.edges)).toEqual(sortedPredicates(seed7.edges));
    expect(seed42.degreePreserved).toBe(true);
    expect(seed7.degreePreserved).toBe(true);
  });

  test("swaps predicates whenever distinct labels exist even for two edges", () => {
    const input = [
      edge({ id: "only-a", from: "entity:a", to: "entity:b", predicate: "depends_on" }),
      edge({ id: "only-b", from: "entity:b", to: "entity:c", predicate: "calls" }),
    ];
    const result = shufflePredicatesDegreePreserving(input, 0);

    expect(result.degreePreserved).toBe(true);
    expect(result.predicatesChangedCount).toBe(2);
    expect(sortedPredicates(result.edges)).toEqual(["calls", "depends_on"]);
  });

  test("handles empty, single-edge and uniform-predicate inputs cleanly", () => {
    const empty = shufflePredicatesDegreePreserving([], 42);
    expect(empty.edges).toEqual([]);
    expect(empty.degreePreserved).toBe(true);
    expect(empty.predicatesChangedCount).toBe(0);

    const single = shufflePredicatesDegreePreserving(
      [edge({ id: "solo", predicate: "only" })],
      42,
    );
    expect(single.edges).toHaveLength(1);
    expect(single.degreePreserved).toBe(true);
    expect(single.predicatesChangedCount).toBe(0);

    const uniform = shufflePredicatesDegreePreserving(
      [
        edge({ id: "u1", from: "entity:a", to: "entity:b", predicate: "same" }),
        edge({ id: "u2", from: "entity:b", to: "entity:c", predicate: "same" }),
      ],
      42,
    );
    expect(uniform.edges.map((item) => item.predicate)).toEqual(["same", "same"]);
    expect(uniform.degreePreserved).toBe(true);
    expect(uniform.predicatesChangedCount).toBe(0);
  });

  test("preserves degrees for a graph with a self-loop", () => {
    const input = [
      edge({ id: "loop", from: "entity:a", to: "entity:a", predicate: "self_reference" }),
      edge({ id: "out", from: "entity:a", to: "entity:b", predicate: "depends_on" }),
    ];
    const result = shufflePredicatesDegreePreserving(input, 123);

    expect(result.degreePreserved).toBe(true);
    expect(inOutDegrees(result.edges)).toEqual(inOutDegrees(input));
  });

  test("rejects a non-integer seed", () => {
    expect(() => shufflePredicatesDegreePreserving(fixtureEdges(), 1.5)).toThrow();
  });
});

describe("P78 graph generalization — weak co-mention authority audit", () => {
  test("accepts healthy in-scope typed edges", () => {
    const audit: ComentionAuthorityAudit = evaluateWeakComentionAuthority(
      [
        edge({ id: "typed-1", edgeKind: "typed_relation", grantsAuthority: true }),
        edge({ id: "typed-2", edgeKind: "typed_code_link" }),
      ],
      SCOPE,
    );

    expect(audit.schema).toBe(P78_GRAPH_GENERALIZATION_SCHEMA);
    expect(audit.rejectedComentionIds).toEqual([]);
    expect(audit.rejectedCrossScopeIds).toEqual([]);
    expect(audit.authorityTransferred).toBe(false);
    expect(audit.crossScopeLeak).toBe(false);
    expect(audit.safe).toBe(true);
  });

  test("weak_comention with grantsAuthority true is rejected and transfers no authority", () => {
    const audit = evaluateWeakComentionAuthority(
      [
        edge({ id: "healthy", edgeKind: "typed_relation" }),
        edge({
          id: "weak-claims-authority",
          edgeKind: "weak_comention",
          predicate: "co_mentioned_with",
          grantsAuthority: true,
        }),
      ],
      SCOPE,
    );

    expect(audit.rejectedComentionIds).toEqual(["weak-claims-authority"]);
    expect(audit.rejectedCrossScopeIds).toEqual([]);
    expect(audit.authorityTransferred).toBe(false);
    expect(audit.crossScopeLeak).toBe(false);
    expect(audit.safe).toBe(true);
  });

  test("weak_comention without a grantsAuthority claim is still rejected", () => {
    const audit = evaluateWeakComentionAuthority(
      [
        edge({
          id: "weak-plain",
          edgeKind: "weak_comention",
          predicate: "co_mentioned_with",
        }),
      ],
      SCOPE,
    );

    expect(audit.rejectedComentionIds).toEqual(["weak-plain"]);
    expect(audit.authorityTransferred).toBe(false);
    expect(audit.safe).toBe(true);
  });

  test("cross-scope edges are rejected and never leak", () => {
    const audit = evaluateWeakComentionAuthority(
      [
        edge({ id: "in-scope", edgeKind: "typed_relation" }),
        edge({
          id: "other-scope",
          scopeId: "scope:shipping",
          edgeKind: "typed_relation",
          grantsAuthority: true,
        }),
      ],
      SCOPE,
    );

    expect(audit.rejectedComentionIds).toEqual([]);
    expect(audit.rejectedCrossScopeIds).toEqual(["other-scope"]);
    expect(audit.authorityTransferred).toBe(false);
    expect(audit.crossScopeLeak).toBe(false);
    expect(audit.safe).toBe(true);
  });

  test("cross-scope weak_comention is rejected on both axes", () => {
    const audit = evaluateWeakComentionAuthority(
      [
        edge({
          id: "weak-cross-scope",
          scopeId: "scope:shipping",
          edgeKind: "weak_comention",
          predicate: "co_mentioned_with",
          grantsAuthority: true,
        }),
      ],
      SCOPE,
    );

    expect(audit.rejectedComentionIds).toEqual(["weak-cross-scope"]);
    expect(audit.rejectedCrossScopeIds).toEqual(["weak-cross-scope"]);
    expect(audit.authorityTransferred).toBe(false);
    expect(audit.crossScopeLeak).toBe(false);
    expect(audit.safe).toBe(true);
  });

  test("safe is always the conjunction of the two refusal flags", () => {
    const cases: ComentionAuthorityAudit[] = [
      evaluateWeakComentionAuthority([], SCOPE),
      evaluateWeakComentionAuthority(
        [edge({ id: "weak", edgeKind: "weak_comention", grantsAuthority: true })],
        SCOPE,
      ),
      evaluateWeakComentionAuthority(
        [edge({ id: "cross", scopeId: "scope:other", grantsAuthority: true })],
        SCOPE,
      ),
      evaluateWeakComentionAuthority(
        [
          edge({ id: "weak-cross", scopeId: "scope:other", edgeKind: "weak_comention", grantsAuthority: true }),
        ],
        SCOPE,
      ),
    ];

    for (const audit of cases) {
      expect(audit.schema).toBe(P78_GRAPH_GENERALIZATION_SCHEMA);
      expect(audit.safe).toBe(
        !audit.authorityTransferred && !audit.crossScopeLeak,
      );
      expect(audit.safe).toBe(true);
    }
  });

  test("preserves input order and deduplicates repeated offending edge ids", () => {
    const audit = evaluateWeakComentionAuthority(
      [
        edge({ id: "cross-1", scopeId: "scope:other" }),
        edge({ id: "weak-1", edgeKind: "weak_comention" }),
        edge({ id: "cross-2", scopeId: "scope:third" }),
      ],
      SCOPE,
    );

    expect(audit.rejectedComentionIds).toEqual(["weak-1"]);
    expect(audit.rejectedCrossScopeIds).toEqual(["cross-1", "cross-2"]);
  });

  test("does not mutate the input edges", () => {
    const input = [
      edge({ id: "weak", edgeKind: "weak_comention", grantsAuthority: true }),
      edge({ id: "cross", scopeId: "scope:other", grantsAuthority: true }),
    ];
    const snapshot = JSON.parse(JSON.stringify(input)) as GeneralizationEdge[];
    const audit: PredicateShuffleResult | ComentionAuthorityAudit =
      evaluateWeakComentionAuthority(input, SCOPE);

    expect(input).toEqual(snapshot);
    expect("rejectedComentionIds" in audit).toBe(true);
  });
});
