import { describe, expect, test } from "bun:test";

import {
  SOURCE_BOUND_TRAVERSAL_SCHEMA,
  verifyEngineGraphArmAuthentic,
  verifySourceBoundTraversalTrace,
  type EngineGraphTrace,
  type SourceBoundTraversalTrace,
} from "../src/p78-engine-ablation.ts";

const BRIDGE = "a->b:REL";
const trace: SourceBoundTraversalTrace = {
  schema: SOURCE_BOUND_TRAVERSAL_SCHEMA,
  engine: "cortex_bounded_traversal",
  queryId: "q1",
  arm: "current_graph",
  sourceDocumentIds: ["a", "b"],
  edges: [{ edgeId: BRIDGE, sourceId: "a", targetId: "b", predicate: "REL" }],
  paths: [{ nodes: ["a", "b"], edgeIds: [BRIDGE], predicates: ["REL"] }],
  decisiveBridgeEdgeIds: [BRIDGE],
  finalSupportIds: ["a", "b"],
};

describe("wave105 lane7 strict source-bound traversal trace", () => {
  test("validates a real non-empty trace crossing a decisive bridge with both endpoints", () => {
    const result = verifySourceBoundTraversalTrace(trace, {
      queryId: "q1",
      arm: "current_graph",
      requiresDecisiveBridge: true,
      sourceDocumentIds: new Set(["a", "b"]),
      decisiveBridgeEdgeIds: [BRIDGE],
      finalSupportIds: ["a", "b"],
    });
    expect(result.valid).toBe(true);
    expect(result.decisiveBridgeVerified).toBe(true);
    expect(result.sourceEndpointVerified).toBe(true);
    expect(result.targetEndpointVerified).toBe(true);
  });

  test("denies credit to empty traces and missing bridge endpoints", () => {
    const empty = verifySourceBoundTraversalTrace(
      { ...trace, paths: [] },
      { requiresDecisiveBridge: true },
    );
    expect(empty.valid).toBe(false);
    expect(empty.emptyTrace).toBe(true);
    expect(empty.reasons).toContain("empty_traversal_trace");

    const missingEndpoint = verifyEngineGraphArmAuthentic(
      {
        engineBacked: true,
        simulatorBypassed: false,
        traversedBridgeIds: [BRIDGE],
        finalSupportIds: ["a", "b"],
        traversal: trace,
      } as EngineGraphTrace,
      { requiresDecisiveBridge: true, finalSupportIds: ["a"] },
    );
    expect(missingEndpoint.authentic).toBe(false);
    expect(missingEndpoint.bridgeInFinalSupport).toBe(false);
    expect(missingEndpoint.reasons).toContain(
      "bridge_target_endpoint_missing_from_final_support",
    );
  });
});
