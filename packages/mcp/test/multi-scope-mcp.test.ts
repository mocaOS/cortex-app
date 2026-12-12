/**
 * Standalone 8-tool MCP — multi-scope reads (`cortex/multi-scope@1` §5).
 *
 * Covers the read surface added on top of the unchanged eight verbs:
 * `cortex_recall` and `cortex_graph` (`entity`/`stats`) accept `scope_id: "*"`
 * and `scope_ids`, default to every authorized scope, clip to the caller's
 * allowlist and keep writes strictly single-scope. `OB-15` (exactly eight
 * tools, alphabetical) is pinned as well.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import { TOOL_NAMES, createMcpHttpHandler } from "../src/index.ts";

const PROTOCOL_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };

const REPO_A = "scope:repo-a";
const REPO_B = "scope:repo-b";
const REPO_C = "scope:repo-c";

const EVIDENCE: Record<string, string> = {
  [REPO_A]: "Billing ledger rows are stored in PostgreSQL.",
  [REPO_B]: "Billing retries failed invoices every five minutes.",
  [REPO_C]: "Billing archives invoices in cold object storage.",
};

interface Harness {
  engine: CortexEngine;
  allowedScopes?: readonly string[];
  call: (method: string, params: Record<string, unknown>, id?: string) => Promise<any>;
  tool: (name: string, args: Record<string, unknown>) => Promise<any>;
  rawTool: (name: string, args: Record<string, unknown>) => Promise<any>;
  /** Unrestricted writer on the same engine, used only to seed fixtures. */
  seedTool: (name: string, args: Record<string, unknown>) => Promise<any>;
}

function makeHarness(
  options: { allowedScopes?: readonly string[]; defaultScopeId?: string } = {},
): Harness {
  const engine = new CortexEngine();
  const human = generateKeypair("pr_human", "human");
  const agent = generateKeypair("pr_agent", "agent", "machine-1", "pr_human");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  for (const scopeId of [REPO_A, REPO_B, REPO_C]) {
    engine.createScope({ id: scopeId, name: scopeId, kind: "team" }, human);
  }
  const handler = createMcpHttpHandler(engine, agent, {
    defaultScopeId: options.defaultScopeId ?? DEFAULT_PRIVATE_SCOPE_ID,
    ...(options.allowedScopes ? { allowedScopes: options.allowedScopes } : {}),
  });
  const openHandler = createMcpHttpHandler(engine, agent, {
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
  });

  const invoke = async (
    target: (req: Request) => Promise<Response>,
    method: string,
    params: Record<string, unknown>,
    id = "1",
  ): Promise<any> => {
    const response = await target(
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

  const call = (method: string, params: Record<string, unknown>, id = "1"): Promise<any> =>
    invoke(handler, method, params, id);

  const rawTool = (name: string, args: Record<string, unknown>): Promise<any> =>
    call("tools/call", { name, arguments: args });

  const tool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const body = await rawTool(name, args);
    return body.result;
  };

  const seedTool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const body = await invoke(openHandler, "tools/call", { name, arguments: args }, "seed");
    return body.result;
  };

  return { engine, allowedScopes: options.allowedScopes, call, tool, rawTool, seedTool };
}

/** A tool failure may arrive as `result.isError` or a JSON-RPC argument error. */
function errorCode(body: any): string | undefined {
  return body?.error?.data?.code ?? body?.result?.structuredContent?.code;
}

async function record(
  h: Harness,
  scopeId: string,
  content: string,
  sourceUri: string,
): Promise<{ evidence_id: string }> {
  const result = await h.seedTool("cortex_record", {
    content,
    source_class: "human_message",
    scope_id: scopeId,
    source_uri: sourceUri,
    crypto_shred: false,
  });
  expect(result.isError).toBeUndefined();
  return result.structuredContent as { evidence_id: string };
}

/** One evidence row per repo with distinct, query-matching content. */
async function seedRepos(h: Harness): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const scopeId of [REPO_A, REPO_B, REPO_C]) {
    ids[scopeId] = (await record(h, scopeId, EVIDENCE[scopeId]!, `file://${scopeId}`)).evidence_id;
  }
  return ids;
}

async function assertEntity(
  h: Harness,
  scopeId: string,
  evidenceId: string,
  name: string,
): Promise<void> {
  const result = await h.seedTool("cortex_assert", {
    operation: "add",
    kind: "fact",
    content: `${name} owns the billing service.`,
    claim_key: `${name.toLowerCase()}#billing_owner`,
    derived_from: [evidenceId],
    entities: [{ name, type: "person" }],
    scope_id: scopeId,
  });
  expect(result.isError).toBeUndefined();
}

function itemScopes(items: Array<{ scope_id?: string }>): string[] {
  return [...new Set(items.map((item) => String(item.scope_id)))];
}

describe("OB-15 — the standalone surface stays exactly eight tools", () => {
  test("lists eight tools in exact alphabetical order", async () => {
    const h = makeHarness();
    const body = await h.call("tools/list", {});
    const names = body.result.tools.map((tool: { name: string }) => tool.name);

    expect(names).toHaveLength(8);
    expect(names).toEqual([...TOOL_NAMES]);
    expect(names).toEqual([
      "cortex_assert",
      "cortex_forget",
      "cortex_graph",
      "cortex_recall",
      "cortex_record",
      "cortex_scopes",
      "cortex_watch",
      "cortex_work",
    ]);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(8);

    const recall = body.result.tools.find((tool: { name: string }) => tool.name === "cortex_recall");
    expect(recall.inputSchema.properties.scope_id.pattern).toContain("\\*");
    expect(recall.inputSchema.properties.scope_ids).toBeDefined();
    expect(recall.outputSchema.properties.scopes_queried).toBeDefined();
    expect(recall.outputSchema.properties.scope_facets).toBeDefined();
    expect(recall.outputSchema.properties.scope_facets.items.additionalProperties).toBe(false);

    const graph = body.result.tools.find((tool: { name: string }) => tool.name === "cortex_graph");
    expect(graph.inputSchema.properties.scope_ids).toBeDefined();
    expect(graph.outputSchema.properties.scopes_queried).toBeDefined();
  });
});

describe("cortex_recall — default full authorized scope", () => {
  test("omitted scope searches every scope and reports scopes/facets/scope lines", async () => {
    const h = makeHarness();
    await seedRepos(h);

    const result = await h.tool("cortex_recall", { query: "billing", k: 10 });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;

    expect(body.status).toBe("ok");
    expect(body.scope).toEqual({ id: "*", name: "All scopes" });
    expect(body.scopes_queried).toEqual(
      expect.arrayContaining([REPO_A, REPO_B, REPO_C]),
    );
    expect(body.stats.scopes_queried).toEqual(body.scopes_queried);
    expect(itemScopes(body.items)).toEqual(
      expect.arrayContaining([REPO_A, REPO_B, REPO_C]),
    );
    for (const item of body.items) expect(item.instruction).toBe(false);

    const facetScopes = body.scope_facets.map((facet: { scope_id: string }) => facet.scope_id);
    expect(facetScopes).toEqual(expect.arrayContaining([REPO_A, REPO_B, REPO_C]));
    for (const facet of body.scope_facets) expect(facet.count).toBeGreaterThan(0);

    expect(body.fenced_context).toContain(`scope=${REPO_A}`);
    expect(body.fenced_context).toContain(`scope=${REPO_B}`);
    expect(body.fenced_context).toContain(`scope=${REPO_C}`);
  });

  test("explicit concrete scope_id stays strictly single-scope and byte-compatible", async () => {
    const h = makeHarness();
    await seedRepos(h);

    const result = await h.tool("cortex_recall", { query: "billing", scope_id: REPO_A, k: 10 });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;

    expect(body.status).toBe("ok");
    expect(body.scope).toEqual(expect.objectContaining({ id: REPO_A }));
    expect(body.scopes_queried).toEqual([REPO_A]);
    expect(itemScopes(body.items)).toEqual([REPO_A]);
    expect(body.items.some((item: { text: string }) => item.text === EVIDENCE[REPO_B])).toBe(false);
    expect(body.items.some((item: { text: string }) => item.text === EVIDENCE[REPO_C])).toBe(false);
    // The pre-multi-scope single-scope fence carries no `scope=` attribute.
    expect(body.fenced_context).not.toContain("scope=");
  });

  test("scope_ids returns the requested subset and never another scope", async () => {
    const h = makeHarness();
    await seedRepos(h);

    const result = await h.tool("cortex_recall", {
      query: "billing",
      scope_ids: [REPO_A, REPO_B],
      k: 10,
    });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;

    expect(body.scopes_queried).toEqual([REPO_A, REPO_B]);
    expect(itemScopes(body.items).sort()).toEqual([REPO_A, REPO_B]);
    expect(body.items.some((item: { scope_id: string }) => item.scope_id === REPO_C)).toBe(false);
    expect(body.fenced_context).toContain(`scope=${REPO_A}`);
    expect(body.fenced_context).toContain(`scope=${REPO_B}`);
    expect(body.fenced_context).not.toContain(`scope=${REPO_C}`);
  });

  test("scope_id: \"*\" is the same full authorized read", async () => {
    const h = makeHarness();
    await seedRepos(h);

    const result = await h.tool("cortex_recall", { query: "billing", scope_id: "*", k: 10 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.scope).toEqual({ id: "*", name: "All scopes" });
    expect(itemScopes(result.structuredContent.items)).toEqual(
      expect.arrayContaining([REPO_A, REPO_B, REPO_C]),
    );
  });
});

describe("cortex_recall — caller allowlist (R2/R3)", () => {
  test("default and \"*\" clip to allowedScopes", async () => {
    const h = makeHarness({ allowedScopes: [REPO_A, REPO_B] });
    await seedRepos(h);

    const result = await h.tool("cortex_recall", { query: "billing", k: 10 });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;

    expect(body.scopes_queried).toEqual([REPO_A, REPO_B]);
    expect(itemScopes(body.items).sort()).toEqual([REPO_A, REPO_B]);
    expect(body.items.some((item: { scope_id: string }) => item.scope_id === REPO_C)).toBe(false);

    const wildcard = await h.tool("cortex_recall", { query: "billing", scope_id: "*", k: 10 });
    expect(wildcard.structuredContent.scopes_queried).toEqual([REPO_A, REPO_B]);
    expect(
      wildcard.structuredContent.items.some(
        (item: { scope_id: string }) => item.scope_id === REPO_C,
      ),
    ).toBe(false);
  });

  test("explicit scopes outside the allowlist fail closed with scope_violation", async () => {
    const h = makeHarness({ allowedScopes: [REPO_A, REPO_B] });
    await seedRepos(h);

    const single = await h.rawTool("cortex_recall", { query: "billing", scope_id: REPO_C });
    expect(single.result.isError).toBe(true);
    expect(errorCode(single)).toBe("scope_violation");

    const subset = await h.rawTool("cortex_recall", {
      query: "billing",
      scope_ids: [REPO_A, REPO_C],
    });
    expect(subset.result.isError).toBe(true);
    expect(errorCode(subset)).toBe("scope_violation");
  });

  test("an allowlist whose scopes do not exist answers honest scope_empty", async () => {
    const h = makeHarness({ allowedScopes: ["scope:ghost"] });
    await seedRepos(h);

    const result = await h.tool("cortex_recall", { query: "billing" });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;
    expect(body.status).toBe("nothing_known");
    expect(body.items).toEqual([]);
    expect(body.scopes_queried).toEqual([]);
    expect(body.scope_facets).toEqual([]);
    expect(body.stats.abstain_reason).toBe("scope_empty");
    expect(body.scope).toEqual({ id: "*", name: "All scopes" });
  });
});

describe("cortex_recall — R1 argument validation", () => {
  test("rejects scope_id together with scope_ids", async () => {
    const h = makeHarness();
    const body = await h.rawTool("cortex_recall", {
      query: "billing",
      scope_id: REPO_A,
      scope_ids: [REPO_B],
    });
    expect(body.result.isError).toBe(true);
    expect(errorCode(body)).toBe("invalid_argument");
  });

  test("rejects an explicit empty scope_ids array", async () => {
    const h = makeHarness();
    const body = await h.rawTool("cortex_recall", { query: "billing", scope_ids: [] });
    expect(errorCode(body)).toBe("invalid_argument");
  });

  test("rejects a mixed wildcard scope_ids array", async () => {
    const h = makeHarness();
    const body = await h.rawTool("cortex_recall", {
      query: "billing",
      scope_ids: [REPO_A, "*"],
    });
    expect(body.result.isError).toBe(true);
    expect(errorCode(body)).toBe("invalid_argument");
  });

  test("unknown explicit scopes fail with scope_unknown", async () => {
    const h = makeHarness();
    const body = await h.rawTool("cortex_recall", { query: "billing", scope_id: "scope:missing" });
    expect(body.result.isError).toBe(true);
    expect(errorCode(body)).toBe("scope_unknown");
  });
});

describe("cortex_graph — multi-scope entity and stats", () => {
  test("stats aggregates every authorized scope by default", async () => {
    const h = makeHarness();
    await seedRepos(h);

    const result = await h.tool("cortex_graph", { mode: "stats" });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;

    expect(body.scope).toEqual({ id: "*", name: "All scopes" });
    expect(body.scopes_queried).toEqual(expect.arrayContaining([REPO_A, REPO_B, REPO_C]));
    expect(body.stats.evidence).toBe(3);
  });

  test("stats can be scoped to a subset and carries scopes_queried", async () => {
    const h = makeHarness();
    await seedRepos(h);

    const result = await h.tool("cortex_graph", { mode: "stats", scope_ids: [REPO_A] });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;
    expect(body.scope).toEqual({ id: REPO_A, kind: "team", name: REPO_A });
    expect(body.scopes_queried).toEqual([REPO_A]);
    expect(body.stats.evidence).toBe(1);

    const wildcard = await h.tool("cortex_graph", { mode: "stats", scope_id: "*" });
    expect(wildcard.structuredContent.scopes_queried).toEqual(
      expect.arrayContaining([REPO_A, REPO_B, REPO_C]),
    );
    expect(wildcard.structuredContent.stats.evidence).toBe(3);
  });

  test("entity merges matching entities across scopes with scope_id stamped", async () => {
    const h = makeHarness();
    const evidence = await seedRepos(h);
    await assertEntity(h, REPO_A, evidence[REPO_A]!, "A. Weber");
    await assertEntity(h, REPO_B, evidence[REPO_B]!, "A. Weber");

    const result = await h.tool("cortex_graph", { mode: "entity", entity: "weber" });
    expect(result.isError).toBeUndefined();
    const body = result.structuredContent;

    expect(body.scope).toEqual({ id: "*", name: "All scopes" });
    expect(body.scopes_queried).toEqual(expect.arrayContaining([REPO_A, REPO_B]));
    expect(body.entity).not.toBeNull();
    expect([REPO_A, REPO_B]).toContain(body.entity.scope_id);
    const nodeScopes = itemScopes(body.nodes);
    expect(nodeScopes).toEqual(expect.arrayContaining([REPO_A, REPO_B]));
    for (const node of body.nodes) expect(node.scope_id).toBeDefined();

    const subset = await h.tool("cortex_graph", {
      mode: "entity",
      entity: "weber",
      scope_ids: [REPO_A],
    });
    expect(subset.structuredContent.scopes_queried).toEqual([REPO_A]);
    expect(itemScopes(subset.structuredContent.nodes)).toEqual([REPO_A]);
  });

  test("strictly single-scope modes reject \"*\" and scope_ids", async () => {
    const h = makeHarness();
    const evidence = await seedRepos(h);
    await assertEntity(h, REPO_A, evidence[REPO_A]!, "A. Weber");

    for (const args of [
      { mode: "why", scope_id: "*", belief_id: "bl_missing" },
      { mode: "neighborhood", scope_id: "*", entity: "weber" },
      { mode: "contested", scope_id: "*" },
      { mode: "audit", scope_id: "*" },
      { mode: "why", scope_ids: [REPO_A], belief_id: "bl_missing" },
      { mode: "neighborhood", scope_ids: [REPO_A], entity: "weber" },
      { mode: "contested", scope_ids: [REPO_A] },
      { mode: "audit", scope_ids: [REPO_A] },
    ]) {
      const body = await h.rawTool("cortex_graph", args);
      expect(body.result.isError).toBe(true);
      expect(errorCode(body)).toBe("invalid_argument");
    }
  });
});

describe("writes stay strictly single-scope (R5)", () => {
  test("cortex_record, cortex_assert and cortex_forget reject scope_id \"*\"", async () => {
    const h = makeHarness();

    const recordBody = await h.rawTool("cortex_record", {
      content: "Billing wildcard record.",
      source_class: "human_message",
      scope_id: "*",
    });
    expect(errorCode(recordBody)).toBe("invalid_argument");

    const assertBody = await h.rawTool("cortex_assert", {
      operation: "add",
      kind: "fact",
      content: "Billing wildcard belief.",
      derived_from: ["ev_missing"],
      scope_id: "*",
    });
    expect(errorCode(assertBody)).toBe("invalid_argument");

    const forgetBody = await h.rawTool("cortex_forget", {
      evidence_id: "ev_missing",
      reason: "wildcard cleanup",
      scope_id: "*",
    });
    expect(errorCode(forgetBody)).toBe("invalid_argument");
  });
});

describe("cortex_work — by-id actions stay inside the resolved scope", () => {
  async function seedWorkOrder(h: Harness, scopeId: string): Promise<string> {
    const created = await h.seedTool("cortex_work", {
      action: "create",
      kind: "repair",
      title: `Repair ${scopeId}`,
      scope_id: scopeId,
      operation: { added: [{ claim_key: `repair:${scopeId}` }] },
    });
    expect(created.isError).toBeUndefined();
    return created.structuredContent.work_orders[0].id as string;
  }

  test("a decoy scope_id on get is rejected while the matching scope succeeds", async () => {
    const h = makeHarness();
    const orderId = await seedWorkOrder(h, REPO_B);

    const decoyGet = await h.rawTool("cortex_work", {
      action: "get",
      id: orderId,
      scope_id: REPO_A,
    });
    expect(decoyGet.result.isError).toBe(true);
    expect(errorCode(decoyGet)).toBe("scope_violation");

    // omitting scope_id keeps the historical default-scope read for an
    // unrestricted caller; nothing about the decoy can widen it
    const defaultGet = await h.rawTool("cortex_work", { action: "get", id: orderId });
    expect(defaultGet.result.isError).toBeUndefined();
    expect(defaultGet.result.structuredContent.work_orders[0].scope_id).toBe(REPO_B);

    const matched = await h.tool("cortex_work", {
      action: "get",
      id: orderId,
      scope_id: REPO_B,
    });
    expect(matched.isError).toBeUndefined();
    expect(matched.structuredContent.work_orders[0].id).toBe(orderId);
    expect(matched.structuredContent.work_orders[0].scope_id).toBe(REPO_B);
  });

  test("a decoy scope_id on claim is rejected before the lease is taken", async () => {
    const h = makeHarness();
    const orderId = await seedWorkOrder(h, REPO_B);

    const decoyClaim = await h.rawTool("cortex_work", {
      action: "claim",
      id: orderId,
      scope_id: REPO_A,
    });
    expect(decoyClaim.result.isError).toBe(true);
    expect(errorCode(decoyClaim)).toBe("scope_violation");

    // the order stayed open: the rejected claim did not mutate it
    const untouched = h.engine.getWorkOrder(orderId);
    expect(untouched?.status).toBe("open");
    expect(untouched?.leaseOwner).toBeUndefined();

    const matched = await h.tool("cortex_work", {
      action: "claim",
      id: orderId,
      scope_id: REPO_B,
      lease_seconds: 120,
    });
    expect(matched.isError).toBeUndefined();
    expect(matched.structuredContent.claimed.id).toBe(orderId);
  });

  test("release and submit are scope-checked by id too", async () => {
    const h = makeHarness();
    const orderId = await seedWorkOrder(h, REPO_B);
    await h.tool("cortex_work", { action: "claim", id: orderId, scope_id: REPO_B });

    const decoyRelease = await h.rawTool("cortex_work", {
      action: "release",
      id: orderId,
      scope_id: REPO_A,
    });
    expect(decoyRelease.result.isError).toBe(true);
    expect(errorCode(decoyRelease)).toBe("scope_violation");

    const decoySubmit = await h.rawTool("cortex_work", {
      action: "submit",
      id: orderId,
      scope_id: REPO_A,
      result: { belief_ids: [] },
    });
    expect(decoySubmit.result.isError).toBe(true);
    expect(errorCode(decoySubmit)).toBe("scope_violation");

    const submitted = await h.tool("cortex_work", {
      action: "submit",
      id: orderId,
      scope_id: REPO_B,
      result: { belief_ids: [] },
    });
    expect(submitted.isError).toBeUndefined();
    expect(submitted.structuredContent.submission.accepted).toBe(true);
  });

  test("an allowlisted caller cannot reach an out-of-allowlist order by id", async () => {
    const h = makeHarness({ allowedScopes: [REPO_A], defaultScopeId: REPO_A });
    const orderId = await seedWorkOrder(h, REPO_B);

    const denied = await h.rawTool("cortex_work", { action: "get", id: orderId });
    expect(denied.result.isError).toBe(true);
    expect(errorCode(denied)).toBe("scope_violation");
    // the refusal must not disclose the order's scope through message or details
    expect(JSON.stringify(denied)).not.toContain(REPO_B);

    // naming an allowed-but-wrong scope is still rejected: the order's scope
    // decides, not the caller's decoy
    const decoy = await h.rawTool("cortex_work", {
      action: "get",
      id: orderId,
      scope_id: REPO_A,
    });
    expect(decoy.result.isError).toBe(true);
    expect(errorCode(decoy)).toBe("scope_violation");
    expect(JSON.stringify(decoy)).not.toContain(REPO_B);
  });
});

describe("cortex_scopes — discovery respects the allowlist (R4)", () => {
  test("list only shows allowed scopes and whoami reports the same set", async () => {
    const h = makeHarness({ allowedScopes: [REPO_A] });

    const listed = await h.tool("cortex_scopes", { action: "list" });
    expect(listed.isError).toBeUndefined();
    expect(listed.structuredContent.scopes.map((scope: { id: string }) => scope.id)).toEqual([
      REPO_A,
    ]);

    const whoami = await h.tool("cortex_scopes", { action: "whoami" });
    expect(whoami.structuredContent.whoami.allowed_scopes).toEqual([REPO_A]);

    const denied = await h.rawTool("cortex_scopes", { action: "get", id: REPO_B });
    expect(denied.result.isError).toBe(true);
    expect(errorCode(denied)).toBe("scope_violation");
  });

  test("unrestricted callers keep every discovered scope", async () => {
    const h = makeHarness();
    const listed = await h.tool("cortex_scopes", { action: "list" });
    const ids = listed.structuredContent.scopes.map((scope: { id: string }) => scope.id);
    expect(ids).toEqual(expect.arrayContaining([DEFAULT_PRIVATE_SCOPE_ID, REPO_A, REPO_B, REPO_C]));
  });
});
