/**
 * Spec 28 p102-21 positive consumer — MCP response:
 * round-trip filtered success and empty result.
 *
 * The same independent fixture is consumed through the canonical MCP HTTP
 * transport in both full and compact modes. A restricted recall must apply
 * the selector to the returned rows and preserve the complete applied
 * restriction receipt plus clock interpretation in `structuredContent`;
 * filtered-empty and authorized-empty responses must carry the same proof,
 * while an unfiltered read omits both additive fields. The canonical eight
 * tools stay unchanged, and both the standard and compact tool listings
 * publish the snake_case restriction inputs and the additive output fields.
 */
import { afterEach, describe, expect, test } from "bun:test";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type ResolutionAuthorityPolicy,
  type ResolutionRegisterConfig,
} from "@mocaos/cortex-core";

import { PRIMARY_PROTOCOL_VERSION, createMcpHttpHandler } from "../src/index.ts";

const PROTOCOL_META = {
  "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION,
};

const T = Date.UTC(2026, 11, 28, 2, 0, 0);
const SCOPE_ID = "scope:live102-mcp-positive";
const QUERY = "amber quartz policy route";
const CANONICAL_TOOLS = [
  "cortex_assert",
  "cortex_forget",
  "cortex_graph",
  "cortex_recall",
  "cortex_record",
  "cortex_scopes",
  "cortex_watch",
  "cortex_work",
] as const;

const EXPECTED_RECEIPT = {
  schema: "cortex/recall-restrictions@1",
  fields: ["timeZone", "labels", "sourceContextTokens"],
} as const;

const EXPECTED_TIME_INTERPRETATION = {
  referenceTime: T,
  timeZone: "America/New_York",
  anchorSource: "requestNow",
  relativeWindow: {
    start: Date.UTC(2026, 11, 27, 5, 0, 0),
    end: Date.UTC(2026, 11, 28, 4, 59, 59, 999),
  },
} as const;

const RESOLUTION_SETTING = "workshop-reservation";
const RESOLUTION_POLICY: ResolutionAuthorityPolicy = {
  schema: "cortex/resolution-authority-policy@1",
  revision: "policy:live102-mcp-schema@1",
  effectiveFrom: 0,
  issuedAt: 0,
  settings: [
    {
      setting: RESOLUTION_SETTING,
      defaultSourceScopes: [SCOPE_ID],
      registerSourceScopes: [SCOPE_ID],
      decisionScopes: [SCOPE_ID],
      decisionMakerPrincipalIds: ["human:live102-positive"],
      generalDefaultSubjects: ["workshop"],
    },
  ],
};
const RESOLUTION_REGISTER: ResolutionRegisterConfig = {
  sourceId: "register-live102-mcp-schema",
  settings: [RESOLUTION_SETTING],
  subjects: ["workshop"],
  method: "register",
  revision: "register:live102-mcp-schema@1",
  authorized: true,
  configured: true,
  exhaustive: true,
  consistent: true,
};

type JsonRecord = Record<string, any>;

interface CallOptions {
  compact?: boolean;
}

interface Harness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  call: (
    method: string,
    params: JsonRecord,
    options?: CallOptions,
  ) => Promise<JsonRecord>;
  tool: (
    name: string,
    args: JsonRecord,
    options?: CallOptions,
  ) => Promise<JsonRecord>;
}

const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaProperties(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema) || !isRecord(schema.properties)) return {};
  return schema.properties;
}

function ajvValidator(schema: unknown): (data: unknown) => boolean {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema as Record<string, unknown>);
  return (data: unknown) => Boolean(validate(data));
}

function makeHarness(
  options: { allowedScopes?: readonly string[] } = {},
): Harness {
  const engine = new CortexEngine({ now: () => T });
  engines.push(engine);
  const human = generateKeypair("human:live102-positive", "human");
  const agent = generateKeypair(
    "agent:live102-positive",
    "agent",
    "machine-live102",
    "human:live102-positive",
  );
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  engine.createScope(
    { id: SCOPE_ID, name: "live102 MCP positive", kind: "team" },
    human,
  );
  const handler = createMcpHttpHandler(engine, agent, {
    defaultScopeId: SCOPE_ID,
    ...(options.allowedScopes !== undefined
      ? { allowedScopes: options.allowedScopes }
      : {}),
  });

  const call = async (
    method: string,
    params: JsonRecord,
    callOptions: CallOptions = {},
  ): Promise<JsonRecord> => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "mcp-method": method,
    };
    if (method === "tools/call") headers["mcp-name"] = String(params.name);
    if (callOptions.compact === true) {
      headers["x-cortex-mcp-compact"] = "1";
    }
    const response = await handler(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method,
          params: { ...params, _meta: PROTOCOL_META },
        }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as JsonRecord;
    expect(body.error).toBeUndefined();
    return body.result as JsonRecord;
  };

  const tool = async (
    name: string,
    args: JsonRecord,
    callOptions: CallOptions = {},
  ): Promise<JsonRecord> =>
    call("tools/call", { name, arguments: args }, callOptions);

  return { engine, human, agent, call, tool };
}

async function seedEvidence(h: Harness): Promise<{
  opsId: string;
  salesId: string;
}> {
  const ops = await h.engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      content: `${QUERY} for operations`,
      sourceUri: "cortex://live102/operations",
      sourceClass: "human_document",
      validAt: T,
      metadata: { labels: { team: "ops" } },
    },
    h.human,
  );
  const sales = await h.engine.recordEvidence(
    {
      scopeId: SCOPE_ID,
      content: `${QUERY} for sales`,
      sourceUri: "cortex://live102/sales",
      sourceClass: "human_document",
      validAt: T,
      metadata: { labels: { team: "sales" } },
    },
    h.human,
  );
  return { opsId: ops.id, salesId: sales.id };
}

function restrictedRecallArgs(team: string): JsonRecord {
  return {
    query: `${QUERY} today`,
    scope_id: SCOPE_ID,
    k: 5,
    max_tokens: 2000,
    labels: { all: { team } },
    time_zone: "America/New_York",
    source_context_tokens: 64,
  };
}

function expectStructuredProof(
  structured: JsonRecord,
  expectedIds: readonly string[],
  label: string,
): void {
  expect(structured.recall_restrictions, `${label} recall_restrictions`).toEqual(
    EXPECTED_RECEIPT,
  );
  expect(structured.time_interpretation, `${label} time_interpretation`).toEqual(
    EXPECTED_TIME_INTERPRETATION,
  );
  expect(
    (structured.items as JsonRecord[]).map((item) => item.id),
    `${label} item ids`,
  ).toEqual([...expectedIds]);
}

describe("live102 MCP response positive — restrictions and clocks round-trip", () => {
  test("filtered success preserves receipt and clock evidence in full and compact output", async () => {
    const h = makeHarness();
    const { opsId, salesId } = await seedEvidence(h);

    const unfiltered = await h.tool("cortex_recall", {
      query: QUERY,
      scope_id: SCOPE_ID,
      k: 5,
      max_tokens: 2000,
    });
    expect(unfiltered.isError).toBeUndefined();
    const unfilteredStructured = unfiltered.structuredContent as JsonRecord;
    expect(unfilteredStructured.status).toBe("ok");
    expect(
      (unfilteredStructured.items as JsonRecord[])
        .map((item) => item.id)
        .sort(),
    ).toEqual([opsId, salesId].sort());
    expect(unfilteredStructured.recall_restrictions).toBeUndefined();
    expect(unfilteredStructured.time_interpretation).toBeUndefined();

    const args = restrictedRecallArgs("ops");
    const full = await h.tool("cortex_recall", args);
    expect(full.isError).toBeUndefined();
    const fullStructured = full.structuredContent as JsonRecord;
    expect(fullStructured.status).toBe("ok");
    expectStructuredProof(fullStructured, [opsId], "full filtered success");

    const compact = await h.tool("cortex_recall", args, { compact: true });
    expect(compact.isError).toBeUndefined();
    expect(compact.resultType).toBe("complete");
    const compactStructured = compact.structuredContent as JsonRecord;
    expect(compactStructured.status).toBe("ok");
    expectStructuredProof(compactStructured, [opsId], "compact filtered success");
  });

  test("filtered empty and authorized empty-scope responses keep receipt and clock evidence", async () => {
    const h = makeHarness();
    await seedEvidence(h);

    const emptyArgs = restrictedRecallArgs("legal");
    for (const compact of [false, true]) {
      const result = await h.tool(
        "cortex_recall",
        emptyArgs,
        compact ? { compact: true } : {},
      );
      const label = compact ? "compact filtered empty" : "full filtered empty";
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as JsonRecord;
      expect(structured.status, `${label} status`).toBe("nothing_known");
      expect(structured.items, `${label} items`).toEqual([]);
      expectStructuredProof(structured, [], label);
      expect(structured.stats.abstained, `${label} abstained`).toBe(true);
    }

    const emptyScope = makeHarness({ allowedScopes: [] });
    const emptyScopeArgs = restrictedRecallArgs("legal");
    delete emptyScopeArgs.scope_id;
    for (const compact of [false, true]) {
      const result = await emptyScope.tool(
        "cortex_recall",
        emptyScopeArgs,
        compact ? { compact: true } : {},
      );
      const label = compact
        ? "compact authorized-empty response"
        : "full authorized-empty response";
      expect(result.isError).toBeUndefined();
      const structured = result.structuredContent as JsonRecord;
      expect(structured.status, `${label} status`).toBe("nothing_known");
      expect(structured.items, `${label} items`).toEqual([]);
      expectStructuredProof(structured, [], label);
      expect(structured.stats.abstain_reason, `${label} abstain_reason`).toBe(
        "scope_empty",
      );
    }
  });

  test("canonical eight tools and compact schemas carry lane 4 inputs and output proof fields", async () => {
    const h = makeHarness();
    const { opsId } = await seedEvidence(h);

    const fullListing = await h.call("tools/list", {});
    const compactListing = await h.call("tools/list", {}, { compact: true });
    const fullTools = fullListing.tools as JsonRecord[];
    const compactTools = compactListing.tools as JsonRecord[];
    expect(fullTools.map((tool) => tool.name)).toEqual([...CANONICAL_TOOLS]);
    expect(compactTools.map((tool) => tool.name)).toEqual([...CANONICAL_TOOLS]);

    for (const [mode, tools] of [
      ["full", fullTools],
      ["compact", compactTools],
    ] as const) {
      const recallTool = tools.find((tool) => tool.name === "cortex_recall");
      expect(recallTool, `${mode} cortex_recall`).toBeDefined();
      const inputProperties = schemaProperties(recallTool?.inputSchema);
      for (const field of [
        "as_of_recorded",
        "page_slug",
        "reference_time",
        "time_zone",
        "event_interval",
        "labels",
        "source_context_tokens",
      ]) {
        expect(
          inputProperties[field],
          `${mode} cortex_recall input ${field}`,
        ).toBeDefined();
      }
      const outputProperties = schemaProperties(recallTool?.outputSchema);
      expect(
        outputProperties.recall_restrictions,
        `${mode} cortex_recall output recall_restrictions`,
      ).toBeDefined();
      expect(
        outputProperties.time_interpretation,
        `${mode} cortex_recall output time_interpretation`,
      ).toBeDefined();
    }

    const fullRecall = fullTools.find((tool) => tool.name === "cortex_recall");
    const compactRecall = compactTools.find(
      (tool) => tool.name === "cortex_recall",
    );
    const validateFullOutput = ajvValidator(fullRecall?.outputSchema);
    const validateCompactOutput = ajvValidator(compactRecall?.outputSchema);

    const restricted = await h.tool(
      "cortex_recall",
      restrictedRecallArgs("ops"),
      { compact: true },
    );
    const restrictedStructured = restricted.structuredContent as JsonRecord;
    expect(restrictedStructured.status).toBe("ok");
    expect((restrictedStructured.items as JsonRecord[]).map((i) => i.id)).toEqual([
      opsId,
    ]);
    expect(validateFullOutput(restrictedStructured)).toBe(true);
    expect(validateCompactOutput(restrictedStructured)).toBe(true);

    const empty = await h.tool("cortex_recall", restrictedRecallArgs("legal"));
    const emptyStructured = empty.structuredContent as JsonRecord;
    expect(emptyStructured.status).toBe("nothing_known");
    expect(validateFullOutput(emptyStructured)).toBe(true);
    expect(validateCompactOutput(emptyStructured)).toBe(true);
  });

  test("resolution recall output includes telemetry, diagnostics and simulation in full and compact schemas", async () => {
    const h = makeHarness();
    await seedEvidence(h);
    h.engine.updateScope(
      SCOPE_ID,
      {
        resolutionPolicies: [RESOLUTION_POLICY],
        resolutionRegisters: [RESOLUTION_REGISTER],
      },
      h.human,
    );

    const listing = await h.call("tools/list", {});
    const compactListing = await h.call("tools/list", {}, { compact: true });
    const fullRecall = (listing.tools as JsonRecord[]).find(
      (tool) => tool.name === "cortex_recall",
    );
    const compactRecall = (compactListing.tools as JsonRecord[]).find(
      (tool) => tool.name === "cortex_recall",
    );
    expect(fullRecall).toBeDefined();
    expect(compactRecall).toBeDefined();

    for (const [mode, tool] of [
      ["full", fullRecall],
      ["compact", compactRecall],
    ] as const) {
      const properties = schemaProperties(tool?.outputSchema);
      for (const field of [
        "resolutionTelemetry",
        "diagnostics",
        "simulation",
        "qfsr",
        "recall_restrictions",
        "time_interpretation",
      ]) {
        expect(
          properties[field],
          `${mode} cortex_recall output ${field}`,
        ).toBeDefined();
      }
    }

    const validateFullOutput = ajvValidator(fullRecall?.outputSchema);
    const validateCompactOutput = ajvValidator(compactRecall?.outputSchema);
    const args = {
      query: QUERY,
      scope_id: SCOPE_ID,
      k: 5,
      max_tokens: 2000,
      resolution: {
        subject: "workshop",
        setting: RESOLUTION_SETTING,
        simulation: true,
      },
    };
    const full = await h.tool("cortex_recall", args);
    expect(full.isError).toBeUndefined();
    const structured = full.structuredContent as JsonRecord;
    expect(structured.resolution).toBeDefined();
    expect(structured.resolutionTelemetry).toMatchObject({
      schema: "cortex/resolution-fetch-telemetry@1",
      contentFree: true,
    });
    expect(structured.diagnostics).toMatchObject({
      mode: "simulation",
      simulation: true,
      authoritative: false,
      provenance: "caller_simulation",
      strippedOverrides: [],
      simulationOverrides: [],
    });
    expect(structured.simulation).toEqual({
      nonAuthoritative: true,
      provenance: "caller_simulation",
      callerOverrides: [],
    });
    expect(validateFullOutput(structured)).toBe(true);
    expect(validateCompactOutput(structured)).toBe(true);

    for (const field of ["resolutionTelemetry", "diagnostics", "simulation"]) {
      const mutated = JSON.parse(
        JSON.stringify(fullRecall?.outputSchema),
      ) as JsonRecord;
      const properties = mutated.properties as JsonRecord;
      delete properties[field];
      expect(
        ajvValidator(mutated)(structured),
        `without output schema property ${field}`,
      ).toBe(false);
    }

    const compact = await h.tool("cortex_recall", args, { compact: true });
    expect(compact.isError).toBeUndefined();
    const compactStructured = compact.structuredContent as JsonRecord;
    expect(validateFullOutput(compactStructured)).toBe(true);
    expect(validateCompactOutput(compactStructured)).toBe(true);
  });
});
