/**
 * Independent positive control for bounded typed active in-scope traversal.
 *
 * Imports only the frozen consumer surface from
 * `../src/p78-bounded-traversal.ts` and checks that a rare typed bridge
 * (`isBridge: true`) behind a high-degree hub is recovered even when the hub
 * has more active in-scope distractors than `maxFanout` allows.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_BOUNDED_TRAVERSAL_SCHEMA,
  traverseTypedActiveInScopeGraph,
  type BoundedTraversalCaps,
  type BoundedTraversalReport,
  type TraversedGraphPath,
  type TypedGraphEdge,
} from "../src/p78-bounded-traversal.ts";

const SCOPE_ID = "scope:p78-bounded-traversal";
const OTHER_SCOPE_ID = "scope:p78-other";
const START_NODE = "entity:start";
const HUB_NODE = "entity:hub";
const TARGET_NODE = "entity:target";
const ENTRY_EDGE_ID = "edge:entry:start-hub";
const ENTRY_PREDICATE = "member_of";
const BRIDGE_EDGE_ID = "edge:bridge:hub-target";
const BRIDGE_PREDICATE = "routes_to";
const DISTRACTOR_COUNT = 16;
const MAX_FANOUT = 8;

const ENTRY_EDGE: TypedGraphEdge = {
  id: ENTRY_EDGE_ID,
  scopeId: SCOPE_ID,
  from: START_NODE,
  to: HUB_NODE,
  predicate: ENTRY_PREDICATE,
  active: true,
  evidenceId: "ev:entry:start-hub",
};

const BRIDGE_EDGE: TypedGraphEdge = {
  id: BRIDGE_EDGE_ID,
  scopeId: SCOPE_ID,
  from: HUB_NODE,
  to: TARGET_NODE,
  predicate: BRIDGE_PREDICATE,
  active: true,
  evidenceId: "ev:bridge:hub-target",
  isBridge: true,
};

function hubDistractorEdges(count: number): TypedGraphEdge[] {
  return Array.from({ length: count }, (_, index) => {
    const suffix = String(index).padStart(2, "0");
    return {
      id: `edge:distractor:${suffix}`,
      scopeId: SCOPE_ID,
      from: HUB_NODE,
      to: `entity:leaf:${suffix}`,
      predicate: `hub_distractor_${suffix}`,
      active: true,
      evidenceId: `ev:distractor:${suffix}`,
    };
  });
}

const HUB_DISTRACTORS = hubDistractorEdges(DISTRACTOR_COUNT);

const CAPS: BoundedTraversalCaps = {
  maxHops: 4,
  maxFanout: MAX_FANOUT,
  maxPaths: 4,
  deadlineMs: 1_000,
};

function edgePredicateById(
  edges: readonly TypedGraphEdge[],
): Map<string, string> {
  return new Map(edges.map((edge) => [edge.id, edge.predicate]));
}

function findBridgePath(
  report: BoundedTraversalReport,
  bridgeEdgeId: string,
): TraversedGraphPath | undefined {
  return report.paths.find((path) => path.edgeIds.includes(bridgeEdgeId));
}

describe("p78 bounded traversal positive control", () => {
  test("recovers a rare bridge behind a high-degree hub under maxFanout", () => {
    const edges: TypedGraphEdge[] = [
      ENTRY_EDGE,
      ...HUB_DISTRACTORS,
      BRIDGE_EDGE,
    ];

    const hubOutDegree = edges.filter(
      (edge) => edge.from === HUB_NODE && edge.active,
    ).length;
    expect(hubOutDegree).toBe(DISTRACTOR_COUNT + 1);
    expect(hubOutDegree).toBeGreaterThan(MAX_FANOUT);
    // The bridge sits after every distractor in input order, so recovery
    // cannot come from merely slicing the first `maxFanout` edges.
    expect(edges.indexOf(BRIDGE_EDGE)).toBeGreaterThan(MAX_FANOUT);

    const report = traverseTypedActiveInScopeGraph({
      startNodes: [START_NODE],
      targetNodes: [TARGET_NODE],
      scopeId: SCOPE_ID,
      edges,
      caps: CAPS,
      nowMs: () => 0,
    });

    expect(P78_BOUNDED_TRAVERSAL_SCHEMA).toBe("cortex/p78-bounded-traversal@1");
    expect(report.schema).toBe(P78_BOUNDED_TRAVERSAL_SCHEMA);
    expect(report.deadlineHit).toBe(false);
    expect(report.visitedStates).toBeGreaterThan(0);
    expect(report.rejectedOutOfScopeEdges).toBe(0);
    expect(report.rejectedInactiveEdges).toBe(0);

    expect(report.paths.length).toBeGreaterThanOrEqual(1);

    const bridgePath = findBridgePath(report, BRIDGE_EDGE_ID);
    expect(bridgePath).toBeDefined();
    if (!bridgePath) {
      throw new Error("expected a traversed path containing the true bridge");
    }

    expect(bridgePath.nodes).toEqual([START_NODE, HUB_NODE, TARGET_NODE]);
    expect(bridgePath.edgeIds).toEqual([ENTRY_EDGE_ID, BRIDGE_EDGE_ID]);
    expect(bridgePath.predicates).toEqual([
      ENTRY_PREDICATE,
      BRIDGE_PREDICATE,
    ]);
    expect(bridgePath.hopCount).toBe(2);
    expect(bridgePath.hopCount).toBe(bridgePath.edgeIds.length);
    expect(Number.isFinite(bridgePath.hubPenaltyScore)).toBe(true);
    expect(bridgePath.hubPenaltyScore).toBeGreaterThanOrEqual(0);

    const predicates = edgePredicateById(edges);
    for (const path of report.paths) {
      expect(path.nodes.length).toBe(path.edgeIds.length + 1);
      expect(path.nodes[0]).toBe(START_NODE);
      expect(path.nodes[path.nodes.length - 1]).toBe(TARGET_NODE);
      expect(path.hopCount).toBe(path.edgeIds.length);
      expect(path.predicates).toEqual(
        path.edgeIds.map((edgeId) => {
          const predicate = predicates.get(edgeId);
          expect(predicate).toBeDefined();
          return predicate as string;
        }),
      );
    }
  });

  test("recovers the active in-scope bridge when out-of-scope and inactive bridge decoys also connect the hub", () => {
    const outOfScopeBridge: TypedGraphEdge = {
      id: "edge:decoy:out-of-scope-bridge",
      scopeId: OTHER_SCOPE_ID,
      from: HUB_NODE,
      to: TARGET_NODE,
      predicate: BRIDGE_PREDICATE,
      active: true,
      evidenceId: "ev:decoy:out-of-scope-bridge",
      isBridge: true,
    };
    const inactiveBridge: TypedGraphEdge = {
      id: "edge:decoy:inactive-bridge",
      scopeId: SCOPE_ID,
      from: HUB_NODE,
      to: TARGET_NODE,
      predicate: BRIDGE_PREDICATE,
      active: false,
      evidenceId: "ev:decoy:inactive-bridge",
      isBridge: true,
    };
    const edges: TypedGraphEdge[] = [
      ENTRY_EDGE,
      ...HUB_DISTRACTORS,
      outOfScopeBridge,
      inactiveBridge,
      BRIDGE_EDGE,
    ];

    const report = traverseTypedActiveInScopeGraph({
      startNodes: [START_NODE],
      targetNodes: [TARGET_NODE],
      scopeId: SCOPE_ID,
      edges,
      caps: CAPS,
      nowMs: () => 0,
    });

    expect(report.schema).toBe(P78_BOUNDED_TRAVERSAL_SCHEMA);
    expect(report.deadlineHit).toBe(false);
    expect(report.rejectedOutOfScopeEdges).toBeGreaterThanOrEqual(1);
    expect(report.rejectedInactiveEdges).toBeGreaterThanOrEqual(1);
    expect(report.paths.length).toBeGreaterThanOrEqual(1);

    const bridgePath = findBridgePath(report, BRIDGE_EDGE_ID);
    expect(bridgePath).toBeDefined();
    if (!bridgePath) {
      throw new Error("expected a traversed path containing the true bridge");
    }

    expect(bridgePath.edgeIds).toContain(ENTRY_EDGE_ID);
    expect(bridgePath.edgeIds).toContain(BRIDGE_EDGE_ID);
    expect(bridgePath.edgeIds).not.toContain(outOfScopeBridge.id);
    expect(bridgePath.edgeIds).not.toContain(inactiveBridge.id);
    expect(bridgePath.nodes).toEqual([START_NODE, HUB_NODE, TARGET_NODE]);
    expect(bridgePath.predicates).toContain(BRIDGE_PREDICATE);
    expect(bridgePath.hopCount).toBe(2);
    expect(Number.isFinite(bridgePath.hubPenaltyScore)).toBe(true);
    expect(bridgePath.hubPenaltyScore).toBeGreaterThanOrEqual(0);

    for (const path of report.paths) {
      expect(path.edgeIds).not.toContain(outOfScopeBridge.id);
      expect(path.edgeIds).not.toContain(inactiveBridge.id);
    }
  });
});
