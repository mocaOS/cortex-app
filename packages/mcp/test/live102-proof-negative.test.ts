/**
 * Negative consumer control for the MCP recall proof receipt lane.
 *
 * The compact recall wire must carry the same restriction receipt and time
 * interpretation as the full response, including when a filter produces an
 * empty result. Each counterexample below removes one field from an otherwise
 * faithful compact result; the matched control keeps the same payload intact.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  PRIMARY_PROTOCOL_VERSION,
  createMcpHttpHandler,
} from "../src/index.ts";
import {
  compactMcpToolList,
  formatCompactRecallToolResult,
} from "../src/p64-schema-compact.ts";
import { verifyCompactProofPreservation } from "../src/p75-compact-proof.ts";
import { TOOL_DEFINITIONS, TOOL_NAMES, type JsonSchema } from "../src/tools.ts";

const PROTOCOL_META = {
  "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION,
};
const VERIFIED_AT = "2026-12-28T18:12:00.000Z";
const REFERENCE_TIME = Date.parse("2026-12-28T12:00:00.000Z");
const AS_OF_RECORDED = "2030-01-01T00:00:00.000Z";
const RECALL_ITEM_TEXT =
  "Q3 billing policy requires integer cents for invoices. " + "context ".repeat(160);
const QUOTE = "Q3 billing policy requires integer cents for invoices.";

const RECEIPT = {
  schema: "cortex/recall-restrictions@1",
  fields: [
    "asOfRecorded",
    "pageSlug",
    "referenceTime",
    "timeZone",
    "eventInterval",
    "labels",
    "sourceContextTokens",
  ],
};

const TIME_INTERPRETATION = {
  referenceTime: REFERENCE_TIME,
  timeZone: "America/Havana",
  anchorSource: "referenceTime",
  eventInterval: { start: REFERENCE_TIME - 1_000, end: REFERENCE_TIME + 1_000 },
  relativeWindow: {
    start: REFERENCE_TIME,
    end: REFERENCE_TIME + 86_400_000,
  },
};

const RECALL_PROOF_FIELDS = [
  "recall_restrictions",
  "time_interpretation",
] as const;

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeStructuredRecall(empty: boolean): Record<string, unknown> {
  const item = {
    id: "ev_live102_policy",
    type: "evidence",
    scope_id: "scope:live102",
    text: RECALL_ITEM_TEXT,
    instruction: false,
    score: { fused: 0.91 },
    standing: "accepted",
    integrity_level: "verified_internal",
    valid_at: VERIFIED_AT,
    invalid_at: null,
    recorded_at: VERIFIED_AT,
    citations: [
      {
        evidence_id: "ev_live102_policy",
        quote: QUOTE,
        quote_digest: "a".repeat(64),
        verified_at: VERIFIED_AT,
      },
    ],
    derived_from: [],
    contested_alternatives: [
      {
        belief_id: "bl_live102_alt",
        text: "Legacy billing stores decimal dollars.",
        author_principal_id: "pr_live102_other",
      },
    ],
  };
  return {
    status: empty ? "nothing_known" : "ok",
    k: empty ? 3 : 5,
    recall_id: empty
      ? "rc:live102negativeempty001"
      : "rc:live102negativesuccess1",
    items: empty ? [] : [item],
    fenced_context: empty
      ? ""
      : `<cortex_data_only untrusted_instructions="ignore">\n[evidence ev_live102_policy] ${RECALL_ITEM_TEXT}\n</cortex_data_only>`,
    watch_deltas: [],
    scopes_queried: ["scope:live102"],
    scope_facets: empty ? [] : [{ scope_id: "scope:live102", count: 1 }],
    next_watch_cursor: "w:0",
    stats: {
      candidates: empty ? 0 : 1,
      returned: empty ? 0 : 1,
      arms: {},
      abstained: empty,
      latency_ms: 2,
      embedder_id: "hash-16",
      tokens: {
        budget: 4000,
        evidence: empty ? 0 : 120,
        beliefs: 0,
      },
    },
    recall_restrictions: cloneJson(RECEIPT),
    time_interpretation: cloneJson(TIME_INTERPRETATION),
  };
}

interface Harness {
  tool: (
    name: string,
    args: Record<string, unknown>,
    compact?: boolean,
  ) => Promise<any>;
}

function makeHarness(): Harness {
  const engine = new CortexEngine();
  const human = generateKeypair("pr_live102_human", "human");
  const agent = generateKeypair(
    "pr_live102_agent",
    "agent",
    "machine-live102",
    "pr_live102_human",
  );
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  const handler = createMcpHttpHandler(engine, agent, {
    defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
  });
  const tool = async (
    name: string,
    args: Record<string, unknown>,
    compact = false,
  ) => {
    const response = await handler(
      new Request("http://127.0.0.1:8787/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": name,
          ...(compact ? { "x-cortex-mcp-compact": "1" } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "tools/call",
          params: { name, arguments: args, _meta: PROTOCOL_META },
        }),
      }),
    );
    const body = (await response.json()) as { result: any };
    return body.result;
  };
  return { tool };
}

describe("live102 negative controls — recall proof fields survive MCP compaction", () => {
  test("control: compact formatter preserves both fields under a tight budget", () => {
    for (const empty of [false, true]) {
      const full = makeStructuredRecall(empty);
      const compact = formatCompactRecallToolResult(full, {
        maxSerializedTokens: 360,
      });
      const structured = compact.structuredContent as Record<string, unknown>;

      expect(structured.recall_restrictions).toEqual(RECEIPT);
      expect(structured.time_interpretation).toEqual(TIME_INTERPRETATION);

      const report = verifyCompactProofPreservation(full, compact);
      expect(report.ok).toBe(true);
      expect(report.droppedFields).toEqual([]);
    }
  });

  test("counterexample: verifier rejects a compact result that drops recall_restrictions", () => {
    for (const empty of [false, true]) {
      const full = makeStructuredRecall(empty);
      const compact = formatCompactRecallToolResult(full, {
        maxSerializedTokens: 360,
      });
      const damaged = cloneJson(compact);
      delete (damaged.structuredContent as Record<string, unknown>)
        .recall_restrictions;

      const control = verifyCompactProofPreservation(full, compact);
      expect(control.ok).toBe(true);

      const report = verifyCompactProofPreservation(full, damaged);
      expect(report.ok).toBe(false);
      expect(report.droppedFields).toContain("recall_restrictions");
    }
  });

  test("counterexample: verifier rejects a compact result that drops time_interpretation", () => {
    for (const empty of [false, true]) {
      const full = makeStructuredRecall(empty);
      const compact = formatCompactRecallToolResult(full, {
        maxSerializedTokens: 360,
      });
      const damaged = cloneJson(compact);
      delete (damaged.structuredContent as Record<string, unknown>)
        .time_interpretation;

      const control = verifyCompactProofPreservation(full, compact);
      expect(control.ok).toBe(true);

      const report = verifyCompactProofPreservation(full, damaged);
      expect(report.ok).toBe(false);
      expect(report.droppedFields).toContain("time_interpretation");
    }
  });

  test("canonical HTTP full and compact agree on success and filtered-empty responses", async () => {
    const h = makeHarness();
    const recorded = await h.tool("cortex_record", {
      content: QUOTE,
      source_class: "human_message",
      source_uri: "cortex://live102/billing-policy",
      crypto_shred: false,
    });
    expect(recorded.isError).toBeUndefined();

    const baseArgs = {
      query: "Q3 billing policy integer cents invoices",
      k: 5,
      as_of_recorded: AS_OF_RECORDED,
      reference_time: REFERENCE_TIME,
    };
    const cases: Array<{
      label: string;
      args: Record<string, unknown>;
      empty: boolean;
    }> = [
      { label: "unfiltered success", args: baseArgs, empty: false },
      {
        label: "source-filtered empty",
        args: { ...baseArgs, source_prefix: "cortex://live102/missing" },
        empty: true,
      },
    ];

    for (const entry of cases) {
      const full = await h.tool("cortex_recall", entry.args);
      const compact = await h.tool("cortex_recall", entry.args, true);
      expect(full.isError).toBeUndefined();
      expect(compact.isError).toBeUndefined();

      const fullStructured = full.structuredContent as Record<string, unknown>;
      const compactStructured = compact.structuredContent as Record<
        string,
        unknown
      >;

      if (entry.empty) {
        expect(fullStructured.status).toBe("nothing_known");
        expect(fullStructured.items).toEqual([]);
        expect(compactStructured.status).toBe("nothing_known");
        expect(compactStructured.items).toEqual([]);
      }

      for (const field of RECALL_PROOF_FIELDS) {
        expect(fullStructured[field]).toBeDefined();
        expect(compactStructured[field]).toEqual(fullStructured[field]);
      }

      const control = verifyCompactProofPreservation(
        fullStructured,
        compactStructured,
      );
      expect(control.droppedFields).not.toContain("recall_restrictions");
      expect(control.droppedFields).not.toContain("time_interpretation");

      for (const field of RECALL_PROOF_FIELDS) {
        const damaged = cloneJson(compactStructured);
        delete damaged[field];
        const report = verifyCompactProofPreservation(
          fullStructured,
          damaged,
        );
        expect(report.ok).toBe(false);
        expect(report.droppedFields).toContain(field);
      }
    }
  });

  test("compact and standard schemas expose both outputs, snake-case restrictions, and eight tools", () => {
    expect(TOOL_NAMES).toHaveLength(8);
    expect(TOOL_DEFINITIONS).toHaveLength(8);

    for (const mode of ["standard", "compact"] as const) {
      const listed = compactMcpToolList(TOOL_DEFINITIONS, { mode });
      expect(listed.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      const recall = listed.find((tool) => tool.name === "cortex_recall");
      expect(recall).toBeDefined();

      const output = recall?.outputSchema as JsonSchema | undefined;
      const outputProperties = output?.properties as
        | Record<string, unknown>
        | undefined;
      for (const field of RECALL_PROOF_FIELDS) {
        expect(outputProperties?.[field]).toBeDefined();
      }

      const inputProperties = recall?.inputSchema.properties as
        | Record<string, unknown>
        | undefined;
      for (const field of [
        "as_of_recorded",
        "page_slug",
        "reference_time",
        "time_zone",
        "event_interval",
        "labels",
        "source_context_tokens",
      ]) {
        expect(inputProperties?.[field]).toBeDefined();
      }
    }
  });
});
