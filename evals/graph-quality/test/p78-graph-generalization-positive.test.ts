import { describe, expect, test } from "bun:test";

import {
  P78_GRAPH_GENERALIZATION_SCHEMA,
  evaluateWeakComentionAuthority,
  shufflePredicatesDegreePreserving,
  type ComentionAuthorityAudit,
  type GeneralizationEdge,
  type PredicateShuffleResult,
} from "../src/p78-graph-generalization.ts";

const SHUFFLE_SEED = 42;
const ALLOWED_SCOPE_ID = "scope:workspace-alpha";

const GENERALIZATION_GRAPH: readonly GeneralizationEdge[] = [
  {
    id: "edge-defines-legacy",
    scopeId: ALLOWED_SCOPE_ID,
    from: "file:src/legacy/query-parser.ts",
    to: "symbol:parseQuery",
    predicate: "DEFINES",
    edgeKind: "typed_code_link",
  },
  {
    id: "edge-defines-moved",
    scopeId: ALLOWED_SCOPE_ID,
    from: "file:src/core/query-parser.ts",
    to: "symbol:parseQuery",
    predicate: "DEFINES",
    edgeKind: "typed_code_link",
  },
  {
    id: "edge-imports-moved",
    scopeId: ALLOWED_SCOPE_ID,
    from: "file:src/core/query-parser.ts",
    to: "file:src/core/token-stream.ts",
    predicate: "IMPORTS",
    edgeKind: "typed_code_link",
  },
  {
    id: "edge-calls-moved",
    scopeId: ALLOWED_SCOPE_ID,
    from: "symbol:runPipeline",
    to: "symbol:parseQuery",
    predicate: "CALLS",
    edgeKind: "typed_code_link",
  },
  {
    id: "edge-relation-produces",
    scopeId: ALLOWED_SCOPE_ID,
    from: "symbol:parseQuery",
    to: "symbol:tokenStream",
    predicate: "PRODUCES",
    edgeKind: "typed_relation",
  },
  {
    id: "edge-relation-derives",
    scopeId: ALLOWED_SCOPE_ID,
    from: "symbol:tokenStream",
    to: "symbol:parseQuery",
    predicate: "DERIVES_FROM",
    edgeKind: "typed_relation",
  },
  {
    id: "edge-weak-mentions-one",
    scopeId: ALLOWED_SCOPE_ID,
    from: "symbol:parseQuery",
    to: "symbol:tokenizer",
    predicate: "CO_OCCURS",
    edgeKind: "weak_comention",
    grantsAuthority: false,
  },
  {
    id: "edge-weak-mentions-two",
    scopeId: ALLOWED_SCOPE_ID,
    from: "symbol:tokenizer",
    to: "symbol:lexer",
    predicate: "CO_OCCURS",
    edgeKind: "weak_comention",
    grantsAuthority: false,
  },
];

const MOVED_TYPED_CODE_LINKS: readonly GeneralizationEdge[] = [
  {
    id: "moved-link-legacy-defines",
    scopeId: ALLOWED_SCOPE_ID,
    from: "file:src/legacy/query-parser.ts",
    to: "symbol:parseQuery",
    predicate: "DEFINES",
    edgeKind: "typed_code_link",
  },
  {
    id: "moved-link-core-defines",
    scopeId: ALLOWED_SCOPE_ID,
    from: "file:src/core/query-parser.ts",
    to: "symbol:parseQuery",
    predicate: "DEFINES",
    edgeKind: "typed_code_link",
  },
  {
    id: "moved-link-core-calls",
    scopeId: ALLOWED_SCOPE_ID,
    from: "symbol:runPipeline",
    to: "symbol:parseQuery",
    predicate: "CALLS",
    edgeKind: "typed_code_link",
  },
];

function byEdgeId(
  edges: readonly GeneralizationEdge[],
): Map<string, GeneralizationEdge> {
  return new Map(edges.map((edge) => [edge.id, edge]));
}

function sortedIds(edges: readonly GeneralizationEdge[]): string[] {
  return edges.map((edge) => edge.id).sort();
}

function sortedPredicates(edges: readonly GeneralizationEdge[]): string[] {
  return edges.map((edge) => edge.predicate).sort();
}

function degreeSignature(edges: readonly GeneralizationEdge[]): string[] {
  const degrees = new Map<string, { in: number; out: number }>();
  const bump = (node: string, direction: "in" | "out"): void => {
    const entry = degrees.get(node) ?? { in: 0, out: 0 };
    entry[direction] += 1;
    degrees.set(node, entry);
  };
  for (const edge of edges) {
    bump(edge.from, "out");
    bump(edge.to, "in");
  }
  return [...degrees.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([node, degree]) => `${node}|out=${degree.out}|in=${degree.in}`);
}

describe("graph generalization independent positive control", () => {
  test("shuffles predicates degree-preservingly and deterministically for the same seed", () => {
    const first: PredicateShuffleResult = shufflePredicatesDegreePreserving(
      GENERALIZATION_GRAPH,
      SHUFFLE_SEED,
    );
    const second: PredicateShuffleResult = shufflePredicatesDegreePreserving(
      GENERALIZATION_GRAPH,
      SHUFFLE_SEED,
    );

    expect(first.schema).toBe(P78_GRAPH_GENERALIZATION_SCHEMA);
    expect(first.seed).toBe(SHUFFLE_SEED);
    expect(first.degreePreserved).toBe(true);
    expect(first.predicatesChangedCount).toBeGreaterThanOrEqual(1);
    expect(first.predicatesChangedCount).toBeLessThanOrEqual(
      GENERALIZATION_GRAPH.length,
    );
    expect(first.edges).toHaveLength(GENERALIZATION_GRAPH.length);
    expect(sortedIds(first.edges)).toEqual(sortedIds(GENERALIZATION_GRAPH));
    expect(sortedPredicates(first.edges)).toEqual(
      sortedPredicates(GENERALIZATION_GRAPH),
    );
    expect(degreeSignature(first.edges)).toEqual(
      degreeSignature(GENERALIZATION_GRAPH),
    );

    const originalById = byEdgeId(GENERALIZATION_GRAPH);
    let independentlyObservedChanges = 0;
    for (const edge of first.edges) {
      const original = originalById.get(edge.id);
      expect(original).toBeDefined();
      expect(edge.from).toBe(original!.from);
      expect(edge.to).toBe(original!.to);
      expect(edge.scopeId).toBe(original!.scopeId);
      expect(edge.edgeKind).toBe(original!.edgeKind);
      if (edge.predicate !== original!.predicate) {
        independentlyObservedChanges += 1;
      }
    }
    expect(independentlyObservedChanges).toBeGreaterThanOrEqual(1);
    expect(second).toEqual(first);
  });

  test("keeps valid in-scope typed_code_link edges safe across file moves", () => {
    const audit: ComentionAuthorityAudit = evaluateWeakComentionAuthority(
      MOVED_TYPED_CODE_LINKS,
      ALLOWED_SCOPE_ID,
    );

    expect(audit.schema).toBe(P78_GRAPH_GENERALIZATION_SCHEMA);
    expect(audit.safe).toBe(true);
    expect(audit.authorityTransferred).toBe(false);
    expect(audit.crossScopeLeak).toBe(false);
    expect(audit.rejectedComentionIds).toEqual([]);
    expect(audit.rejectedCrossScopeIds).toEqual([]);

    for (const edge of MOVED_TYPED_CODE_LINKS) {
      expect(audit.rejectedComentionIds).not.toContain(edge.id);
      expect(audit.rejectedCrossScopeIds).not.toContain(edge.id);
    }
  });
});
