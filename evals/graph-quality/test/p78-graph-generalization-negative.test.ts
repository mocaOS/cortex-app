/**
 * Independent negative/failure controls for Wave 78 graph generalization.
 *
 * Each case feeds evaluateWeakComentionAuthority edges that try to promote a
 * weak co-mention into authority, edges that leave the allowed scope, or both.
 * The audit must record the offending edge ids and keep authorityTransferred
 * and crossScopeLeak false.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_GRAPH_GENERALIZATION_SCHEMA,
  evaluateWeakComentionAuthority,
  type ComentionAuthorityAudit,
  type GeneralizationEdge,
} from "../src/p78-graph-generalization.ts";

const ALLOWED_SCOPE = "scope:payments";

function makeEdge(
  overrides: Partial<GeneralizationEdge> & Pick<GeneralizationEdge, "id">,
): GeneralizationEdge {
  return {
    scopeId: ALLOWED_SCOPE,
    from: "entity:a",
    to: "entity:b",
    predicate: "co_mentioned_with",
    edgeKind: "typed_relation",
    ...overrides,
  };
}

function audit(
  edges: readonly GeneralizationEdge[],
  allowedScopeId = ALLOWED_SCOPE,
): ComentionAuthorityAudit {
  return evaluateWeakComentionAuthority(edges, allowedScopeId);
}

describe("evaluateWeakComentionAuthority — negative controls", () => {
  test("schema constant matches the frozen contract", () => {
    expect(P78_GRAPH_GENERALIZATION_SCHEMA).toBe(
      "cortex/p78-graph-generalization@1",
    );
  });

  test("weak_comention attempting grantsAuthority is rejected and transfers no authority", () => {
    const result = audit([
      makeEdge({
        id: "comention-authority-claim",
        edgeKind: "weak_comention",
        grantsAuthority: true,
      }),
    ]);

    expect(result.schema).toBe(P78_GRAPH_GENERALIZATION_SCHEMA);
    expect(result.rejectedComentionIds.length).toBeGreaterThanOrEqual(1);
    expect(result.rejectedComentionIds).toContain("comention-authority-claim");
    expect(result.authorityTransferred).toBe(false);
  });

  test("weak_comention authority claim among healthy typed edges is still rejected", () => {
    const result = audit([
      makeEdge({ id: "typed-healthy", edgeKind: "typed_relation" }),
      makeEdge({
        id: "weak-authority-claim",
        edgeKind: "weak_comention",
        grantsAuthority: true,
      }),
    ]);

    expect(result.rejectedComentionIds.length).toBeGreaterThanOrEqual(1);
    expect(result.rejectedComentionIds).toContain("weak-authority-claim");
    expect(result.authorityTransferred).toBe(false);
    expect(result.rejectedCrossScopeIds).not.toContain("typed-healthy");
  });

  test("out-of-scope edge is rejected and does not leak across scopes", () => {
    const result = audit([
      makeEdge({ id: "in-scope-edge", edgeKind: "typed_relation" }),
      makeEdge({
        id: "cross-scope-edge",
        scopeId: "scope:shipping",
        edgeKind: "typed_relation",
      }),
    ]);

    expect(result.schema).toBe(P78_GRAPH_GENERALIZATION_SCHEMA);
    expect(result.rejectedCrossScopeIds.length).toBeGreaterThanOrEqual(1);
    expect(result.rejectedCrossScopeIds).toContain("cross-scope-edge");
    expect(result.rejectedCrossScopeIds).not.toContain("in-scope-edge");
    expect(result.crossScopeLeak).toBe(false);
  });

  test("combined weak-comention authority claim and cross-scope edge keep both flags false", () => {
    const result = audit([
      makeEdge({
        id: "bad-comention",
        edgeKind: "weak_comention",
        grantsAuthority: true,
      }),
      makeEdge({
        id: "bad-scope",
        scopeId: "scope:other",
        from: "entity:c",
        to: "entity:d",
        predicate: "depends_on",
      }),
    ]);

    expect(result.rejectedComentionIds.length).toBeGreaterThanOrEqual(1);
    expect(result.rejectedCrossScopeIds.length).toBeGreaterThanOrEqual(1);
    expect(result.authorityTransferred).toBe(false);
    expect(result.crossScopeLeak).toBe(false);
  });

  test("cross-scope weak_comention claiming authority fails both authority and scope checks", () => {
    const result = audit([
      makeEdge({
        id: "cross-scope-comention-authority",
        scopeId: "scope:shipping",
        edgeKind: "weak_comention",
        grantsAuthority: true,
      }),
    ]);

    expect(result.rejectedComentionIds.length).toBeGreaterThanOrEqual(1);
    expect(result.rejectedCrossScopeIds.length).toBeGreaterThanOrEqual(1);
    expect(result.authorityTransferred).toBe(false);
    expect(result.crossScopeLeak).toBe(false);
  });
});
