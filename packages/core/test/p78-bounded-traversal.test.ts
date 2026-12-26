/**
 * P78 bounded traversal — scope/time filtering, fanout ordering, deadline and
 * genuine-path coverage.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_BOUNDED_TRAVERSAL_SCHEMA,
  traverseTypedActiveInScopeGraph,
  type TypedGraphEdge,
} from "../src/p78-bounded-traversal.ts";

let edgeCounter = 0;

function edge(
  from: string,
  to: string,
  predicate: string,
  extra: Partial<TypedGraphEdge> = {},
): TypedGraphEdge {
  edgeCounter += 1;
  return {
    id: `e${edgeCounter}`,
    scopeId: "scope-a",
    from,
    to,
    predicate,
    active: true,
    evidenceId: `ev${edgeCounter}`,
    ...extra,
  };
}

describe("p78-bounded-traversal", () => {
  test("filters out-of-scope and inactive/out-of-clock edges before traversal", () => {
    const edges: TypedGraphEdge[] = [
      edge("a", "b", "works_at", { scopeId: "scope-b" }),
      edge("a", "b", "works_at", { active: false }),
      edge("a", "b", "works_at", { validFromMs: 200 }),
      edge("a", "b", "works_at", { validUntilMs: 100 }),
      edge("a", "b", "works_at", { validFromMs: 100, validUntilMs: 200 }),
      edge("b", "c", "located_in", { validFromMs: 99, validUntilMs: null }),
    ];
    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["c"],
      scopeId: "scope-a",
      edges,
      asOfValidMs: 100,
      nowMs: () => 0,
    });

    expect(report.schema).toBe(P78_BOUNDED_TRAVERSAL_SCHEMA);
    expect(report.rejectedOutOfScopeEdges).toBe(1);
    expect(report.rejectedInactiveEdges).toBe(3);
    expect(report.paths).toHaveLength(1);
    const path = report.paths[0];
    expect(path?.nodes).toEqual(["a", "b", "c"]);
    expect(path?.edgeIds).toEqual(["e5", "e6"]);
    expect(path?.predicates).toEqual(["works_at", "located_in"]);
    expect(path?.hopCount).toBe(2);
    expect(report.deadlineHit).toBe(false);
    expect(report.elapsedMs).toBe(0);
  });

  test("finds a direct active path and computes the single-hop hub penalty", () => {
    const edges = [
      edge("a", "hub", "rel"),
      edge("hub", "target", "bridges_to"),
    ];
    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      edges,
      nowMs: () => 0,
    });
    expect(report.paths).toHaveLength(1);
    const path = report.paths[0];
    expect(path?.edgeIds).toEqual(edges.map((item) => item.id));
    expect(path?.hopCount).toBe(2);
    expect(path?.hubPenaltyScore).toBeCloseTo(
      1 / Math.log2(3) + 1 / Math.log2(3),
      12,
    );
  });

  test("recovers a rare typed bridge behind a degree-20 hub", () => {
    const decoys: TypedGraphEdge[] = [];
    for (let index = 0; index < 19; index += 1) {
      decoys.push(
        edge("hub", `noise-${index}`, `noise_${index}`),
      );
    }
    // The bridge is appended last, after all decoys would have filled maxFanout.
    const bridge = edge("hub", "target", "context_of", { isBridge: true });
    const startEdge = edge("start", "hub", "mentions");
    const edges = [startEdge, ...decoys, bridge];

    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["start"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      requiredPredicates: ["context_of"],
      edges,
      caps: { maxFanout: 2, maxHops: 4, maxPaths: 8 },
      nowMs: () => 0,
    });

    expect(report.paths).toHaveLength(1);
    const path = report.paths[0];
    expect(path?.nodes).toEqual(["start", "hub", "target"]);
    expect(path?.edgeIds).toEqual([startEdge.id, bridge.id]);
    expect(path?.predicates).toEqual(["mentions", "context_of"]);
    expect(path?.hubPenaltyScore).toBeCloseTo(
      1 / Math.log2(3) + 1 / Math.log2(22),
      12,
    );
  });

  test("returns no path when the true bridge is removed", () => {
    const decoys: TypedGraphEdge[] = [];
    for (let index = 0; index < 19; index += 1) {
      decoys.push(edge("hub", `noise-${index}`, `noise_${index}`));
    }
    const edges = [edge("start", "hub", "mentions"), ...decoys];

    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["start"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      requiredPredicates: ["context_of"],
      edges,
      caps: { maxFanout: 2 },
      nowMs: () => 0,
    });

    expect(report.paths).toEqual([]);
  });

  test("prioritizes matching required predicates before applying fanout", () => {
    const edges = [
      edge("a", "wrong", "other"),
      edge("a", "right", "needed"),
      edge("right", "target", "needed"),
      edge("wrong", "target", "needed"),
    ];
    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      requiredPredicates: ["needed"],
      edges,
      caps: { maxFanout: 1 },
      nowMs: () => 0,
    });
    expect(report.paths).toHaveLength(1);
    expect(report.paths[0]?.nodes).toEqual(["a", "right", "target"]);
  });

  test("avoids cycles and obeys maxHops and maxPaths caps", () => {
    const edges = [
      edge("a", "b", "next"),
      edge("b", "c", "next"),
      edge("c", "a", "next"),
      edge("c", "target", "next"),
      edge("a", "t2", "next"),
    ];
    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["target", "t2"],
      scopeId: "scope-a",
      edges,
      caps: { maxHops: 3, maxPaths: 1 },
      nowMs: () => 0,
    });
    expect(report.paths).toHaveLength(1);
    expect(report.paths[0]?.hopCount).toBeLessThanOrEqual(3);
    for (const path of report.paths) {
      expect(new Set(path.nodes).size).toBe(path.nodes.length);
    }
  });

  test("stops at maxHops", () => {
    const edges = [
      edge("a", "b", "next"),
      edge("b", "c", "next"),
      edge("c", "target", "next"),
    ];
    const tooShort = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      edges,
      caps: { maxHops: 2 },
      nowMs: () => 0,
    });
    expect(tooShort.paths).toEqual([]);

    const enough = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      edges,
      caps: { maxHops: 3 },
      nowMs: () => 0,
    });
    expect(enough.paths).toHaveLength(1);
    expect(enough.paths[0]?.hopCount).toBe(3);
  });

  test("sets deadlineHit and stops when the injected clock expires", () => {
    let tick = 0;
    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      edges: [
        edge("a", "b", "next"),
        edge("b", "target", "next"),
      ],
      caps: { deadlineMs: 5 },
      nowMs: () => {
        tick += 10;
        return tick;
      },
    });
    expect(report.deadlineHit).toBe(true);
    expect(report.paths).toEqual([]);
  });

  test("only emits paths backed by real connected edges", () => {
    const edges = [
      edge("a", "b", "p1"),
      edge("b", "c", "p2"),
      edge("c", "d", "p3"),
    ];
    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["d"],
      scopeId: "scope-a",
      edges,
      nowMs: () => 0,
    });
    expect(report.paths).toHaveLength(1);
    const path = report.paths[0];
    if (!path) throw new Error("expected path");
    const byId = new Map(edges.map((item) => [item.id, item]));
    expect(path.nodes.length).toBe(path.edgeIds.length + 1);
    expect(path.hopCount).toBe(path.edgeIds.length);
    expect(path.predicates.length).toBe(path.edgeIds.length);
    for (let index = 0; index < path.edgeIds.length; index += 1) {
      const backing = byId.get(path.edgeIds[index] ?? "");
      expect(backing).toBeDefined();
      expect(backing?.from).toBe(path.nodes[index]);
      expect(backing?.to).toBe(path.nodes[index + 1]);
      expect(backing?.predicate).toBe(path.predicates[index]);
      expect(backing?.active).toBe(true);
      expect(backing?.scopeId).toBe("scope-a");
    }
  });

  test("counts visited states and uses defaults when caps are omitted", () => {
    const edges = [
      edge("a", "b", "next"),
      edge("b", "c", "next"),
      edge("c", "d", "next"),
      edge("d", "e", "next"),
      edge("e", "target", "next"),
    ];
    const report = traverseTypedActiveInScopeGraph({
      startNodes: ["a"],
      targetNodes: ["target"],
      scopeId: "scope-a",
      edges,
      nowMs: () => 0,
    });
    // Default maxHops = 4 cannot reach target at hop 5.
    expect(report.paths).toEqual([]);
    expect(report.visitedStates).toBeGreaterThan(0);
    expect(report.schema).toBe("cortex/p78-bounded-traversal@1");
  });
});
