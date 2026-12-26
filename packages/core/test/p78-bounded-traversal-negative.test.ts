/**
 * Independent negative/failure controls for p78-bounded-traversal.
 *
 * Consumes only the frozen contract from
 * "../src/p78-bounded-traversal.ts". These cases prove that traversal never
 * fabricates a path when the sole connecting bridge is removed, placed in a
 * different scope, marked inactive, or expired.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_BOUNDED_TRAVERSAL_SCHEMA,
  traverseTypedActiveInScopeGraph,
  type BoundedTraversalCaps,
  type BoundedTraversalReport,
  type TypedGraphEdge,
} from "../src/p78-bounded-traversal.ts";

const SCOPE_ID = "scope:traversal-negative";
const OTHER_SCOPE_ID = "scope:traversal-other";

const START_NODE = "node:start";
const HUB_NODE = "node:hub";
const TARGET_NODE = "node:target";

const START_EDGE: TypedGraphEdge = {
  id: "edge:start-to-hub",
  scopeId: SCOPE_ID,
  from: START_NODE,
  to: HUB_NODE,
  predicate: "rel:leads_to",
  active: true,
  validFromMs: 0,
  validUntilMs: null,
  evidenceId: "ev:start-to-hub",
};

const BRIDGE_EDGE: TypedGraphEdge = {
  id: "edge:true-bridge",
  scopeId: SCOPE_ID,
  from: HUB_NODE,
  to: TARGET_NODE,
  predicate: "rel:bridges",
  active: true,
  validFromMs: 0,
  validUntilMs: 10_000,
  evidenceId: "ev:true-bridge",
  isBridge: true,
};

const CAPS: BoundedTraversalCaps = {
  maxHops: 4,
  maxFanout: 32,
  maxPaths: 8,
  deadlineMs: 1_000_000,
};

function traverse(
  edges: readonly TypedGraphEdge[],
  asOfValidMs = 5_000,
): BoundedTraversalReport {
  let now = 0;
  return traverseTypedActiveInScopeGraph({
    startNodes: [START_NODE],
    targetNodes: [TARGET_NODE],
    scopeId: SCOPE_ID,
    edges,
    asOfValidMs,
    caps: CAPS,
    nowMs: () => {
      now += 1;
      return now;
    },
  });
}

function expectWellFormed(result: BoundedTraversalReport): void {
  expect(result.schema).toBe(P78_BOUNDED_TRAVERSAL_SCHEMA);
  expect(Array.isArray(result.paths)).toBe(true);
  expect(typeof result.deadlineHit).toBe("boolean");
  expect(typeof result.visitedStates).toBe("number");
  expect(result.visitedStates).toBeGreaterThanOrEqual(0);
  expect(typeof result.rejectedOutOfScopeEdges).toBe("number");
  expect(result.rejectedOutOfScopeEdges).toBeGreaterThanOrEqual(0);
  expect(typeof result.rejectedInactiveEdges).toBe("number");
  expect(result.rejectedInactiveEdges).toBeGreaterThanOrEqual(0);
  expect(typeof result.elapsedMs).toBe("number");
  expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
}

describe("p78-bounded-traversal negative controls", () => {
  test("baseline true bridge yields a path and zero rejections", () => {
    const baseline = traverse([START_EDGE, BRIDGE_EDGE]);

    expectWellFormed(baseline);
    expect(baseline.deadlineHit).toBe(false);
    expect(baseline.rejectedOutOfScopeEdges).toBe(0);
    expect(baseline.rejectedInactiveEdges).toBe(0);
    expect(baseline.paths.length).toBeGreaterThanOrEqual(1);

    const bridgePath = baseline.paths.find((path) =>
      path.edgeIds.includes(BRIDGE_EDGE.id),
    );
    expect(bridgePath).toBeDefined();
    expect(bridgePath?.nodes).toEqual([START_NODE, HUB_NODE, TARGET_NODE]);
    expect(bridgePath?.predicates).toContain(BRIDGE_EDGE.predicate);
    expect(bridgePath?.hopCount).toBe(2);
  });

  test("removing the true bridge returns paths: [] with no fabricated path", () => {
    const baseline = traverse([START_EDGE, BRIDGE_EDGE]);
    expectWellFormed(baseline);
    expect(baseline.paths.length).toBeGreaterThanOrEqual(1);

    const withoutBridge = traverse([START_EDGE]);

    expectWellFormed(withoutBridge);
    expect(withoutBridge.deadlineHit).toBe(false);
    expect(withoutBridge.paths).toEqual([]);
    expect(
      withoutBridge.paths.some((path) => path.edgeIds.includes(BRIDGE_EDGE.id)),
    ).toBe(false);
    expect(
      withoutBridge.paths.some((path) => path.nodes.includes(TARGET_NODE)),
    ).toBe(false);
  });

  test("placing the bridge in another scope rejects it and returns paths: []", () => {
    const outOfScopeBridge: TypedGraphEdge = {
      ...BRIDGE_EDGE,
      scopeId: OTHER_SCOPE_ID,
    };

    const result = traverse([START_EDGE, outOfScopeBridge]);

    expectWellFormed(result);
    expect(result.paths).toEqual([]);
    expect(result.rejectedOutOfScopeEdges).toBeGreaterThanOrEqual(1);
  });

  test("marking the bridge inactive rejects it and returns paths: []", () => {
    const inactiveBridge: TypedGraphEdge = {
      ...BRIDGE_EDGE,
      active: false,
    };

    const result = traverse([START_EDGE, inactiveBridge]);

    expectWellFormed(result);
    expect(result.paths).toEqual([]);
    expect(result.rejectedInactiveEdges).toBeGreaterThanOrEqual(1);
  });

  test("expiring the bridge rejects it and returns paths: []", () => {
    const expiredBridge: TypedGraphEdge = {
      ...BRIDGE_EDGE,
      validFromMs: 0,
      validUntilMs: 4_000,
    };

    const result = traverse([START_EDGE, expiredBridge], 5_000);

    expectWellFormed(result);
    expect(result.paths).toEqual([]);
    expect(result.rejectedInactiveEdges).toBeGreaterThanOrEqual(1);
  });
});
