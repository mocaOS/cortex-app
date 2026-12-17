/**
 * Wave 41 C2 — standalone 8-tool MCP: recall perf + source-prefix filters.
 *
 * Red proofs:
 *   1. `cortex_recall` (and the scope count helper) must compute store sizes
 *      with indexed `COUNT(*)` via `scopeStats()`, never by hydrating every
 *      evidence/belief row with `listEvidence` / `listBeliefs`.
 *   2. `cortex_recall` accepts `source_prefix`, `include_source_prefixes` and
 *      `exclude_source_prefixes` with path-boundary matching, exclude-wins
 *      semantics, `source_filter.conflict` mapped to `invalid_argument`, and
 *      honest `filtered_by_source` abstention — without adding a ninth tool.
 */

import { describe, expect, spyOn, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { TOOL_NAMES, createMcpHttpHandler } from "../src/index.ts";

const PROTOCOL_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };

const FILTER_SCOPE = "scope:filter";
const PERF_SCOPE = "scope:perf";
const QUERY = "pelican sourcefilter sentinel";

const REPO_A_DOC = "gitlab://org/repo-a/README.md";
const REPO_AB_DOC = "gitlab://org/repo-ab/README.md";
const REPO_B_DOC = "gitlab://org/repo-b/README.md";

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  call: (method: string, params: Record<string, unknown>, id?: string) => Promise<any>;
  tool: (name: string, args: Record<string, unknown>) => Promise<any>;
}

function makeHarness(defaultScopeId: string): Harness {
  const engine = new CortexEngine();
  const human = generateKeypair("pr_human", "human");
  const agent = generateKeypair("pr_agent", "agent", "machine-1", "pr_human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  const handler = createMcpHttpHandler(engine, agent, { defaultScopeId });

  const call = async (
    method: string,
    params: Record<string, unknown>,
    id = "1",
  ): Promise<any> => {
    const response = await handler(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-method": method,
          ...(method === "tools/call" ? { "mcp-name": String(params.name) } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params: { ...params, _meta: PROTOCOL_META },
        }),
      }),
    );
    return (await response.json()) as any;
  };

  const tool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const body = await call("tools/call", { name, arguments: args });
    return body.result;
  };

  return { engine, human, call, tool };
}

async function recordEvidence(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  content: string,
  sourceUri: string,
): Promise<string> {
  const record = await engine.recordEvidence(
    {
      scopeId,
      content,
      sourceUri,
      sourceClass: "repo_file",
      assertedBy: signer.principalId,
    },
    signer,
  );
  return record.id;
}

async function assertBelief(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  claimKey: string,
  content: string,
  evidenceId: string,
): Promise<string> {
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidenceId],
    },
    signer,
  );
  return belief.id;
}

interface FilterFixture {
  harness: Harness;
  evidenceA: string;
  evidenceAB: string;
  evidenceB: string;
  beliefA: string;
  beliefAB: string;
  beliefB: string;
  beliefMixed: string;
}

/** One scope, three repos (repo-a, repo-ab, repo-b) with evidence + citing beliefs. */
async function seedFilterFixture(): Promise<FilterFixture> {
  const harness = makeHarness(FILTER_SCOPE);
  const { engine, human } = harness;
  engine.createScope({ id: FILTER_SCOPE, name: FILTER_SCOPE, kind: "team" }, human);

  const evidenceA = await recordEvidence(
    engine,
    human,
    FILTER_SCOPE,
    `${QUERY} alpha from repo a.`,
    REPO_A_DOC,
  );
  const evidenceAB = await recordEvidence(
    engine,
    human,
    FILTER_SCOPE,
    `${QUERY} alpha from repo ab.`,
    REPO_AB_DOC,
  );
  const evidenceB = await recordEvidence(
    engine,
    human,
    FILTER_SCOPE,
    `${QUERY} bravo forbidden-repo-b-token.`,
    REPO_B_DOC,
  );

  const beliefA = await assertBelief(
    engine,
    human,
    FILTER_SCOPE,
    "filter#repo-a",
    `${QUERY} belief alpha cited from repo a.`,
    evidenceA,
  );
  const beliefAB = await assertBelief(
    engine,
    human,
    FILTER_SCOPE,
    "filter#repo-ab",
    `${QUERY} belief alpha cited from repo ab.`,
    evidenceAB,
  );
  const beliefB = await assertBelief(
    engine,
    human,
    FILTER_SCOPE,
    "filter#repo-b",
    `${QUERY} belief bravo forbidden-repo-b-token cited from repo b.`,
    evidenceB,
  );
  const beliefMixed = (
    await engine.assertBelief(
      {
        scopeId: FILTER_SCOPE,
        kind: "fact",
        claimKey: "filter#mixed",
        content: `${QUERY} belief mixed cited from two repos mixed-citation-secret-token.`,
        derivedFrom: [evidenceA, evidenceB],
      },
      human,
    )
  ).id;

  return {
    harness,
    evidenceA,
    evidenceAB,
    evidenceB,
    beliefA,
    beliefAB,
    beliefB,
    beliefMixed,
  };
}

function itemIds(body: any): string[] {
  return (body.items as Array<{ id: string }>).map((item) => item.id);
}

describe("W41 C2 — cortex_recall does not materialize the store", () => {
  test("recall and scope counts use COUNT(*) and never call listEvidence/listBeliefs", async () => {
    const harness = makeHarness(PERF_SCOPE);
    const { engine, human } = harness;
    engine.createScope({ id: PERF_SCOPE, name: PERF_SCOPE, kind: "team" }, human);

    const evidenceCount = 55;
    const beliefCount = 55;
    const evidence = await engine.recordEvidenceBatch(
      Array.from({ length: evidenceCount }, (_, index) => ({
        scopeId: PERF_SCOPE,
        content: `Billing perf evidence row ${index} for store size probe.`,
        sourceUri: `gitlab://org/perf/doc-${index}.md`,
        sourceClass: "repo_file" as const,
        assertedBy: human.principalId,
      })),
      human,
    );
    const evidenceIds = evidence.records.map((entry) => entry.id);
    const beliefs = await engine.assertBeliefBatch(
      Array.from({ length: beliefCount }, (_, index) => ({
        scopeId: PERF_SCOPE,
        kind: "fact" as const,
        claimKey: `perf#row-${index}`,
        content: `Billing perf belief row ${index} for store size probe.`,
        derivedFrom: [evidenceIds[index]!],
      })),
      human,
    );
    expect(beliefs.failed).toEqual([]);

    const expectedEvidence = engine.listEvidence(PERF_SCOPE, true).length;
    const expectedBeliefs = engine.listBeliefs(PERF_SCOPE, true).length;
    expect(expectedEvidence).toBe(evidenceCount);
    expect(expectedBeliefs).toBe(beliefCount);

    const listEvidenceSpy = spyOn(engine, "listEvidence");
    const listBeliefsSpy = spyOn(engine, "listBeliefs");
    try {
      const recalled = await harness.tool("cortex_recall", {
        query: "billing perf store size",
        scope_id: PERF_SCOPE,
        k: 10,
      });
      expect(recalled.isError).toBeUndefined();
      const body = recalled.structuredContent;
      expect(body.stats.arms.temporal.candidates).toBe(expectedEvidence + expectedBeliefs);
      expect(listEvidenceSpy).toHaveBeenCalledTimes(0);
      expect(listBeliefsSpy).toHaveBeenCalledTimes(0);

      const scope = await harness.tool("cortex_scopes", {
        action: "get",
        id: PERF_SCOPE,
      });
      expect(scope.isError).toBeUndefined();
      const counts = scope.structuredContent.scopes[0].counts;
      expect(counts.evidence).toBe(expectedEvidence);
      expect(counts.beliefs).toBe(expectedBeliefs);
      expect(listEvidenceSpy).toHaveBeenCalledTimes(0);
      expect(listBeliefsSpy).toHaveBeenCalledTimes(0);
    } finally {
      listEvidenceSpy.mockRestore();
      listBeliefsSpy.mockRestore();
    }
  });
});

describe("W41 C2 — cortex_recall source-prefix filters", () => {
  test("source_prefix narrows to the matching repo and respects path boundaries", async () => {
    const fixture = await seedFilterFixture();
    const { harness } = fixture;

    // Positive control: without a filter all three repos are recalled.
    const unfiltered = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
    });
    expect(unfiltered.isError).toBeUndefined();
    expect(itemIds(unfiltered.structuredContent)).toEqual(
      expect.arrayContaining([
        fixture.evidenceA,
        fixture.evidenceAB,
        fixture.evidenceB,
        fixture.beliefA,
        fixture.beliefAB,
        fixture.beliefB,
      ]),
    );

    const narrowed = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
      source_prefix: "gitlab://org/repo-a",
    });
    expect(narrowed.isError).toBeUndefined();
    const body = narrowed.structuredContent;
    const ids = itemIds(body);
    expect(ids).toContain(fixture.evidenceA);
    expect(ids).toContain(fixture.beliefA);
    // `repo-a` must NEVER match its sibling `repo-ab/…`.
    expect(ids).not.toContain(fixture.evidenceAB);
    expect(ids).not.toContain(fixture.beliefAB);
    expect(ids).not.toContain(fixture.evidenceB);
    expect(ids).not.toContain(fixture.beliefB);
    expect(body.fenced_context).not.toContain("repo ab");
    expect(body.fenced_context).not.toContain("forbidden-repo-b-token");
  });

  test("exclude_source_prefixes drops matching evidence and beliefs cited from it", async () => {
    const fixture = await seedFilterFixture();
    const { harness } = fixture;

    const result = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
      exclude_source_prefixes: ["gitlab://org/repo-b"],
    });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;
    const ids = itemIds(body);

    // Positive controls: repo-a and repo-ab survive (repo-b is not a prefix of repo-ab).
    expect(ids).toContain(fixture.evidenceA);
    expect(ids).toContain(fixture.beliefA);
    expect(ids).toContain(fixture.evidenceAB);
    expect(ids).toContain(fixture.beliefAB);

    // Negative controls: the repo-b evidence AND the belief citing it are gone,
    // even though a belief item itself carries no `sourceUri`.
    expect(ids).not.toContain(fixture.evidenceB);
    expect(ids).not.toContain(fixture.beliefB);
    expect(body.fenced_context).not.toContain("forbidden-repo-b-token");
  });

  test("exclude wins for a belief cited from both an included and an excluded repo", async () => {
    const fixture = await seedFilterFixture();
    const { harness } = fixture;

    // Positive controls: the mixed-citation belief is recalled unfiltered and
    // when the include list matches one of its citations with no exclude.
    const unfiltered = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
    });
    expect(unfiltered.isError).toBeUndefined();
    expect(itemIds(unfiltered.structuredContent)).toContain(fixture.beliefMixed);
    expect(unfiltered.structuredContent.fenced_context).toContain(
      "mixed-citation-secret-token",
    );

    const included = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
      include_source_prefixes: ["gitlab://org/repo-a"],
    });
    expect(included.isError).toBeUndefined();
    expect(itemIds(included.structuredContent)).toContain(fixture.beliefMixed);
    expect(included.structuredContent.fenced_context).toContain("mixed-citation-secret-token");

    // Exclude wins: ANY excluded citation taints the whole belief, even though
    // its other citation comes from repo-a.
    const excluded = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
      exclude_source_prefixes: ["gitlab://org/repo-b"],
    });
    expect(excluded.isError).toBeUndefined();
    const body = excluded.structuredContent;
    const ids = itemIds(body);
    expect(ids).toContain(fixture.beliefA);
    expect(ids).not.toContain(fixture.beliefMixed);
    expect(body.fenced_context).not.toContain("mixed-citation-secret-token");
  });

  test("a prefix on both sides is a clean invalid_argument error", async () => {
    const fixture = await seedFilterFixture();
    const { harness } = fixture;

    const result = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
      include_source_prefixes: ["gitlab://org/repo-a"],
      exclude_source_prefixes: ["gitlab://org/repo-a"],
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.code).toBe("invalid_argument");
    expect(result.structuredContent.details.cortex_code).toBe("source_filter.conflict");
    expect(result.structuredContent.reason).toContain("gitlab://org/repo-a");
  });

  test("filtering every hit abstains honestly with filtered_by_source", async () => {
    const fixture = await seedFilterFixture();
    const { harness } = fixture;

    // Positive control: the query does match pre-filter items.
    const present = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
    });
    expect(present.structuredContent.items.length).toBeGreaterThan(0);

    const result = await harness.tool("cortex_recall", {
      query: QUERY,
      scope_id: FILTER_SCOPE,
      k: 10,
      source_prefix: "gitlab://org/repo-z",
    });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;
    expect(body.status).toBe("nothing_known");
    expect(body.items).toEqual([]);
    expect(body.fenced_context).toBe("");
    expect(body.stats.abstain_reason).toBe("filtered_by_source");
    expect(body.stats.abstained).toBe(true);
  });

  test("OB-15 stays intact: the standalone surface is still exactly eight tools", async () => {
    const fixture = await seedFilterFixture();
    const { harness } = fixture;

    const listed = await harness.call("tools/list", {});
    const names = listed.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toHaveLength(8);
    expect(names).toEqual([...TOOL_NAMES]);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(8);

    const recallTool = listed.result.tools.find(
      (tool: { name: string }) => tool.name === "cortex_recall",
    );
    for (const field of [
      "source_prefix",
      "include_source_prefixes",
      "exclude_source_prefixes",
    ]) {
      expect(recallTool.inputSchema.properties[field]).toBeDefined();
    }
    expect(
      recallTool.outputSchema.$defs.RecallStats.properties.abstain_reason.enum,
    ).toContain("filtered_by_source");
  });
});
