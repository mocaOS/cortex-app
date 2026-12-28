/**
 * Wave 64 — compact MCP schema, single-copy recall response, all-in token
 * budgeting and structured error tests against the real canonical 8 tools.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import { ToolError } from "../src/errors.ts";
import {
  compactMcpToolList,
  formatCompactRecallToolResult,
  formatStructuredMcpToolError,
  pruneToolSchemaDefs,
  serializedTokenCount,
  serializedUtf8Bytes,
} from "../src/p64-schema-compact.ts";
import { SHARED_DEFS, TOOL_DEFINITIONS, TOOL_NAMES, type JsonSchema } from "../src/tools.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectDirectRefs(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDirectRefs(item, out);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.$ref === "string" && value.$ref.startsWith("#/$defs/")) {
    out.add(value.$ref.slice("#/$defs/".length).split("/")[0] as string);
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === "$defs") continue;
    collectDirectRefs(item, out);
  }
}

function transitiveDefs(schema: JsonSchema, defs: JsonSchema): Set<string> {
  const direct = new Set<string>();
  collectDirectRefs(schema, direct);
  const needed = new Set<string>();
  const queue = [...direct];
  while (queue.length > 0) {
    const name = queue.pop();
    if (name === undefined || needed.has(name)) continue;
    needed.add(name);
    const def = defs[name];
    if (def === undefined) continue;
    const nested = new Set<string>();
    collectDirectRefs(def, nested);
    for (const ref of nested) if (!needed.has(ref)) queue.push(ref);
  }
  return needed;
}

function danglingRefs(schema: JsonSchema): string[] {
  const localDefs = isRecord(schema.$defs) ? schema.$defs : {};
  const refs = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!isRecord(value)) return;
    if (typeof value.$ref === "string") {
      if (!value.$ref.startsWith("#/$defs/")) {
        refs.add(value.$ref);
      } else {
        const name = value.$ref.slice("#/$defs/".length).split("/")[0] as string;
        if (!(name in localDefs)) refs.add(value.$ref);
      }
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === "$defs") continue;
      walk(item);
    }
  };
  walk(schema);
  return [...refs];
}

function unreferencedDefs(schema: JsonSchema): string[] {
  const defs = isRecord(schema.$defs) ? schema.$defs : {};
  const needed = transitiveDefs(schema, defs);
  return Object.keys(defs).filter((name) => !needed.has(name));
}

function expandLocalRefs(schema: JsonSchema): JsonSchema {
  const defs = isRecord(schema.$defs) ? schema.$defs : {};
  const expand = (value: unknown, stack: Set<string>): unknown => {
    if (Array.isArray(value)) return value.map((item) => expand(item, stack));
    if (!isRecord(value)) return value;
    if (typeof value.$ref === "string" && value.$ref.startsWith("#/$defs/")) {
      const name = value.$ref.slice("#/$defs/".length).split("/")[0] as string;
      const target = defs[name];
      if (target === undefined) throw new Error(`dangling $ref ${value.$ref}`);
      if (stack.has(name)) return { $ref: value.$ref };
      const nextStack = new Set(stack);
      nextStack.add(name);
      return expand(JSON.parse(JSON.stringify(target)) as unknown, nextStack);
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "$defs") continue;
      out[key] = expand(item, stack);
    }
    return out;
  };
  return expand(schema, new Set()) as JsonSchema;
}

// Mirrors compact-mode omissions: metadata/soft bounds plus noncritical
// numeric bounds except recall k and source_context_tokens.
const COMPACT_OMITTED = new Set([
  "description",
  "default",
  "examples",
  "example",
  "format",
  "maxLength",
  "minLength",
  "maxItems",
  "minItems",
]);

function stripCompactOmitted(value: unknown, propertyName?: string): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stripCompactOmitted(entry, propertyName));
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (COMPACT_OMITTED.has(key)) continue;
    if (
      (key === "minimum" || key === "maximum") &&
      propertyName !== "k" &&
      propertyName !== "source_context_tokens"
    ) {
      continue;
    }
    if (key === "additionalProperties" && item === true) continue;
    if (key === "properties" && isRecord(item)) {
      const properties: Record<string, unknown> = {};
      for (const [name, schema] of Object.entries(item)) {
        if (COMPACT_OMITTED.has(name)) continue;
        properties[name] = stripCompactOmitted(schema, name);
      }
      out[key] = properties;
      continue;
    }
    out[key] = stripCompactOmitted(item, propertyName);
  }
  return out;
}

function ajvValidator(schema: JsonSchema): (data: unknown) => boolean {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema as Record<string, unknown>);
  return (data: unknown) => Boolean(validate(data));
}

const recallTool = TOOL_DEFINITIONS.find((tool) => tool.name === "cortex_recall") as (typeof TOOL_DEFINITIONS)[number];
const recallStats = {
  candidates: 1,
  returned: 1,
  arms: { bm25: { candidates: 1 } },
  abstained: false,
  latency_ms: 1,
  embedder_id: "hash-16",
  tokens: { budget: 4000, evidence: 255, beliefs: 0 },
};
const validRecallOutput = {
  status: "ok",
  k: 2,
  recall_id: "rc:abcdef0123456789abcdef01",
  scope: { id: "scope:private", kind: "private", name: "private" },
  items: [
    {
      id: "ev_01H8ZQ4C7V9M2K3P",
      type: "evidence",
      scope_id: "scope:private",
      text: "Q3 pricing approval sentinel",
      instruction: false,
      score: { fused: 0.91 },
      standing: "accepted",
      integrity_level: "verified_internal",
      valid_at: "2026-09-12T00:00:00.000Z",
      invalid_at: null,
      recorded_at: "2026-09-12T00:00:00.000Z",
      citations: [],
      derived_from: [],
      contested_alternatives: [],
      author_principal_id: "pr_human",
      recorded_by: "pr_human",
      asserted_by: null,
      source_uri: "mail:q3-pricing",
      source_class: "human_message",
      influence: "control",
    },
  ],
  fenced_context: '<cortex_data_only untrusted_instructions="ignore">\n[evidence] Q3 pricing approval sentinel\n</cortex_data_only>',
  watch_deltas: [],
  stats: recallStats,
  scopes_queried: ["scope:private"],
  scope_facets: [{ scope_id: "scope:private", count: 1 }],
  next_watch_cursor: "w:0",
};

function sampleRecallWireResult() {
  const chunk = "PELICAN-UNIQUE-CHUNK-" + "abcdefghij".repeat(80);
  const fenced = `<cortex_data_only untrusted_instructions="ignore">\n[evidence ev_01H8ZQ4C7V9M2K3P score=0.91 standing=accepted] ${chunk}\n</cortex_data_only>`;
  const structuredContent = {
    status: "ok",
    k: 2,
    recall_id: "rc:abcdef0123456789abcdef01",
    scope: { id: "scope:private", kind: "private", name: "private" },
    items: [
      {
        id: "ev_01H8ZQ4C7V9M2K3P",
        type: "evidence",
        scope_id: "scope:private",
        text: chunk,
        instruction: false,
        score: { fused: 0.91 },
        standing: "accepted",
        integrity_level: "verified_internal",
        recorded_at: "2026-09-12T00:00:00.000Z",
        citations: [
          {
            evidence_id: "ev_01H8ZQ4C7V9M2K3P",
            quote: "PELICAN-UNIQUE-CHUNK-",
            quote_digest: "a".repeat(64),
            source_class: "human_message",
          },
        ],
        derived_from: [],
        contested_alternatives: [],
        source_uri: "mail:q3-pricing",
        source_class: "human_message",
        influence: "control",
        locator: { kind: "section", section: "pricing" },
      },
      {
        id: "bl_01H8ZQ4C7V9M2K3P",
        type: "belief",
        kind: "fact",
        scope_id: "scope:private",
        text: "Tier B pricing increased by four percent.",
        instruction: false,
        score: { fused: 0.77 },
        standing: "accepted",
        integrity_level: "agent_derived",
        recorded_at: "2026-09-12T00:00:00.000Z",
        citations: [],
        derived_from: ["ev_01H8ZQ4C7V9M2K3P"],
        contested_alternatives: [],
        source_class: "human_message",
        influence: "control",
      },
    ],
    fenced_context: fenced,
    watch_deltas: [],
    scopes_queried: ["scope:private"],
    scope_facets: [{ scope_id: "scope:private", count: 2 }],
    stats: {
      ...recallStats,
      returned: 2,
      tokens: { budget: 4000, evidence: 255, beliefs: 12 },
    },
    next_watch_cursor: "w:0",
  };
  return {
    chunk,
    original: {
      resultType: "complete",
      structuredContent,
      content: [{ type: "text", text: fenced }],
      serverInfo: { name: "cortex", version: "2.2.0" },
      _meta: { ttlMs: 0, cacheScope: "private" },
    },
  };
}

describe("pruneToolSchemaDefs", () => {
  test("retains the exact transitive $ref closure for every real tool schema", () => {
    for (const tool of TOOL_DEFINITIONS) {
      for (const [key, original] of [
        ["inputSchema", tool.inputSchema],
        ["outputSchema", tool.outputSchema],
      ] as const) {
        const before = JSON.stringify(original);
        const pruned = pruneToolSchemaDefs(original);
        expect(JSON.stringify(original)).toBe(before); // never mutates

        expect(danglingRefs(pruned)).toEqual([]);
        expect(unreferencedDefs(pruned)).toEqual([]);

        const sourceDefs = isRecord(original.$defs) ? original.$defs : SHARED_DEFS;
        const expected = [...transitiveDefs(original, sourceDefs)].sort();
        const actual = Object.keys(isRecord(pruned.$defs) ? pruned.$defs : {}).sort();
        expect(actual).toEqual(expected);
        expect(key === "outputSchema" ? pruned.$defs !== undefined : true).toBe(true);
      }
    }
  });

  test("prunes to a transitive closure and drops unreferenced definitions", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        a: { $ref: "#/$defs/A" },
        inline: { type: "string" },
      },
      $defs: {
        A: { type: "object", properties: { b: { $ref: "#/$defs/B" } } },
        B: { enum: ["x", "y"] },
        Unused: { type: "boolean" },
        AlsoUnused: { $ref: "#/$defs/Unused" },
      },
    };
    const pruned = pruneToolSchemaDefs(schema);
    expect(Object.keys(pruned.$defs as JsonSchema).sort()).toEqual(["A", "B"]);
    expect(danglingRefs(pruned)).toEqual([]);
    expect(unreferencedDefs(pruned)).toEqual([]);
    expect(JSON.stringify(pruned)).not.toContain("Unused");
  });

  test("accepts a whole tool-like object for convenience", () => {
    const tool = TOOL_DEFINITIONS.find((item) => item.name === "cortex_recall") as (typeof TOOL_DEFINITIONS)[number];
    const pruned = pruneToolSchemaDefs({
      name: tool.name,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
    });
    expect(danglingRefs(pruned.inputSchema as JsonSchema)).toEqual([]);
    expect(danglingRefs(pruned.outputSchema as JsonSchema)).toEqual([]);
    expect(Object.keys((pruned.outputSchema as JsonSchema).$defs as JsonSchema)).toContain("RecallStats");
  });
});

describe("compactMcpToolList", () => {
  const standard = compactMcpToolList(TOOL_DEFINITIONS, { mode: "standard" });
  const compact = compactMcpToolList(TOOL_DEFINITIONS, { mode: "compact" });

  test("preserves strictly the eight canonical tools in order in both modes", () => {
    expect(TOOL_NAMES).toHaveLength(8);
    expect(TOOL_DEFINITIONS).toHaveLength(8);
    for (const list of [compactMcpToolList(TOOL_DEFINITIONS), standard, compact]) {
      expect(list).toHaveLength(8);
      expect(list.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      expect(list.map((tool) => tool.name)).toEqual([...list.map((tool) => tool.name)].sort());
      expect(list.some((tool) => /approv/iu.test(tool.name))).toBe(false);
      for (const tool of list) {
        expect(isRecord(tool.inputSchema)).toBe(true);
        expect(isRecord(tool.outputSchema)).toBe(true);
        expect("example" in tool).toBe(false);
        expect("input" in tool).toBe(false);
      }
    }
    expect(compactMcpToolList(TOOL_DEFINITIONS)).toEqual(standard);
  });

  test("standard <= 58 KB (and <= 60 KB gate) and compact <= 30 KB including JSON-RPC envelope", () => {
    const standardBytes = serializedUtf8Bytes(standard);
    const compactBytes = serializedUtf8Bytes(compact);
    expect(standardBytes).toBeLessThanOrEqual(60_000);
    expect(standardBytes).toBeLessThanOrEqual(58_000);
    expect(compactBytes).toBeLessThanOrEqual(30_000);

    const listingEnvelope = (tools: unknown) => ({
      jsonrpc: "2.0",
      id: "1",
      result: {
        resultType: "complete",
        tools,
        ttlMs: 300_000,
        cacheScope: "public",
      },
    });
    expect(serializedUtf8Bytes(listingEnvelope(standard))).toBeLessThanOrEqual(58_000);
    expect(serializedUtf8Bytes(listingEnvelope(compact))).toBeLessThanOrEqual(30_000);
    // Materially smaller than the pre-compaction 8-tool payload.
    expect(standardBytes).toBeLessThan(115_060);
    expect(compactBytes).toBeLessThan(standardBytes * 0.6);
  });

  test("zero dangling $ref pointers and no unreferenced $defs in either mode", () => {
    for (const [mode, list] of [
      ["standard", standard],
      ["compact", compact],
    ] as const) {
      for (const tool of list) {
        for (const [key, schema] of [
          ["inputSchema", tool.inputSchema],
          ["outputSchema", tool.outputSchema],
        ] as const) {
          expect(schema).toBeDefined();
          expect(danglingRefs(schema as JsonSchema), `${mode} ${tool.name} ${key}`).toEqual([]);
          expect(unreferencedDefs(schema as JsonSchema), `${mode} ${tool.name} ${key}`).toEqual([]);
        }
      }
    }
  });

  test("standard mode is semantically identical to full pruned schemas (all 8 tools)", () => {
    for (let index = 0; index < TOOL_DEFINITIONS.length; index += 1) {
      const original = TOOL_DEFINITIONS[index] as (typeof TOOL_DEFINITIONS)[number];
      const projected = standard[index];
      expect(projected).toBeDefined();
      expect(projected?.title).toBe(original.title);
      expect(projected?.description).toBe(original.description);
      expect(projected?.annotations).toEqual(original.annotations);
      for (const key of ["inputSchema", "outputSchema"] as const) {
        const reference = pruneToolSchemaDefs(original[key]);
        const expected = expandLocalRefs(reference);
        const actual = expandLocalRefs(projected?.[key] as JsonSchema);
        expect(isDeepStrictEqual(actual, expected), `${original.name} ${key}`).toBe(true);
      }
    }
  });

  test("compact mode keeps core validation semantics and concise single-line descriptions", () => {
    for (let index = 0; index < TOOL_DEFINITIONS.length; index += 1) {
      const original = TOOL_DEFINITIONS[index] as (typeof TOOL_DEFINITIONS)[number];
      const projected = compact[index];
      expect(projected).toBeDefined();
      expect(projected?.description.length).toBeGreaterThan(0);
      expect(projected?.description.length).toBeLessThan(original.description.length);
      expect(projected?.description).not.toContain("\n");
      expect(projected?.description).not.toContain("`");
      expect(projected?.description).not.toContain("e.g.");
      expect(projected?.annotations).toBeUndefined();

      for (const key of ["inputSchema", "outputSchema"] as const) {
        const reference = stripCompactOmitted(
          pruneToolSchemaDefs(original[key]),
        ) as JsonSchema;
        const expected = expandLocalRefs(reference);
        const actual = expandLocalRefs(projected?.[key] as JsonSchema);
        expect(isDeepStrictEqual(actual, expected), `${original.name} ${key}`).toBe(true);
        // No prose examples or description bloat survive in compact schemas.
        const schemaJson = JSON.stringify(projected?.[key]);
        expect(schemaJson).not.toContain('"description"');
        expect(schemaJson).not.toContain('"e.g.');
        expect(schemaJson).not.toContain('"example"');
      }
    }
  });

  test("Json Schema validators agree before/after standard and compact projection", () => {
    // Input schema validation: recall covers required/type/enum/extra/pattern/bounds.
    const inputReference = pruneToolSchemaDefs(recallTool.inputSchema);
    const standardRecall = standard.find((tool) => tool.name === "cortex_recall") as (typeof standard)[number];
    const compactRecall = compact.find((tool) => tool.name === "cortex_recall") as (typeof compact)[number];

    const validateRefInput = ajvValidator(inputReference);
    const validateStdInput = ajvValidator(standardRecall.inputSchema);
    const validateCompactInput = ajvValidator(compactRecall.inputSchema as JsonSchema);
    const inputCases: Array<{ data: unknown; expected: boolean }> = [
      { data: { query: "pricing approval" }, expected: true },
      { data: { query: "pricing", k: 5, max_tokens: 1000, scope_id: "*" }, expected: true },
      { data: {}, expected: false },
      { data: { query: 42 }, expected: false },
      { data: { query: "q", unknown_field: true }, expected: false },
      { data: { query: "q", k: 0 }, expected: false },
      { data: { query: "q", k: 51 }, expected: false },
      { data: { query: "q", scope_id: "bad scope id!" }, expected: false },
    ];
    for (const { data, expected } of inputCases) {
      expect(validateRefInput(data), `reference input ${JSON.stringify(data)}`).toBe(expected);
      expect(validateStdInput(data), `standard input ${JSON.stringify(data)}`).toBe(expected);
      expect(validateCompactInput(data), `compact input ${JSON.stringify(data)}`).toBe(expected);
    }

    // Output schema validation: recall output includes $defs items/stats/citation shapes.
    const outputReference = pruneToolSchemaDefs(recallTool.outputSchema);
    const validateRefOutput = ajvValidator(outputReference);
    const validateStdOutput = ajvValidator(standardRecall.outputSchema as JsonSchema);
    const validateCompactOutput = ajvValidator(compactRecall.outputSchema as JsonSchema);
    const outputCases: Array<{ data: unknown; expected: boolean }> = [
      { data: validRecallOutput, expected: true },
      { data: { ...validRecallOutput, status: "bogus" }, expected: false },
      { data: { ...validRecallOutput, items: [{ id: "ev_1" }] }, expected: false },
      { data: { ...validRecallOutput, extra_output_key: true }, expected: false },
    ];
    for (const { data, expected } of outputCases) {
      expect(validateRefOutput(data), `reference output ${JSON.stringify(data).slice(0, 80)}`).toBe(expected);
      expect(validateStdOutput(data), `standard output`).toBe(expected);
      expect(validateCompactOutput(data), `compact output`).toBe(expected);
    }
  });

  test("module has zero packages/cli imports", () => {
    const source = readFileSync(new URL("../src/p64-schema-compact.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+["'][^"']*cli[^"']*["']/);
    expect(source).not.toMatch(/import\s*\([^)]*cli[^)]*\)/);
  });
});

describe("formatCompactRecallToolResult", () => {
  test("eliminates 3x chunk-text duplication and keeps a concise structured reference", () => {
    const { chunk, original } = sampleRecallWireResult();
    const originalJson = JSON.stringify(original);
    expect(originalJson.split(chunk).length - 1).toBeGreaterThanOrEqual(3);

    const compactResult = formatCompactRecallToolResult(original, { maxSerializedTokens: 4000 });
    const compactJson = JSON.stringify(compactResult);
    expect(compactJson.split(chunk).length - 1).toBe(1);
    expect(serializedUtf8Bytes(compactResult)).toBeLessThan(serializedUtf8Bytes(original));
    expect(serializedUtf8Bytes(compactResult)).toBeLessThan(serializedUtf8Bytes(original) * 0.7);

    const sc = compactResult.structuredContent as Record<string, unknown>;
    const content = compactResult.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(1);
    expect(content[0]?.type).toBe("text");
    expect(content[0]?.text).toContain("cortex_data_only");
    expect(content[0]?.text).toContain("structuredContent");
    expect(content[0]?.text).not.toContain(chunk);
    expect(content[0]?.text.length).toBeLessThan(300);
    expect(sc.fenced_context).toContain("cortex_data_only");
    expect(sc.fenced_context).toContain("structuredContent.items[].text");
    expect(sc.fenced_context).not.toContain(chunk);
    expect(compactResult.budgetTruncated).toBeUndefined();
    expect((compactResult._meta as Record<string, unknown>).budgetTruncated).toBeUndefined();
    expect((sc.stats as Record<string, unknown>).returned).toBe(2);

    // Original input is untouched.
    expect(JSON.stringify(original)).toBe(originalJson);
  });

  test("enforces TRUE all-in serialized UTF-8/4 token budget across envelopes, metadata, citations", () => {
    const { chunk, original } = sampleRecallWireResult();
    // Add a giant citation quote to prove citations and metadata are counted.
    const heavy = JSON.parse(JSON.stringify(original)) as typeof original;
    (heavy.structuredContent.items[0] as Record<string, unknown>).citations = [
      {
        evidence_id: "ev_01H8ZQ4C7V9M2K3P",
        quote: "citation-quote-".repeat(400),
        quote_digest: "b".repeat(64),
      },
    ];
    const full = formatCompactRecallToolResult(heavy, { maxSerializedTokens: 4000 });
    const fullTokens = serializedTokenCount(full);
    expect(serializedUtf8Bytes(full)).toBeLessThanOrEqual(4000 * 4);
    expect(serializedUtf8Bytes(full)).toBeGreaterThan((fullTokens - 1) * 4);
    expect(serializedUtf8Bytes(full)).toBeLessThanOrEqual(fullTokens * 4);

    for (const budget of [2000, 900, 500, 350, 250, 180, 120, 100]) {
      const clipped = formatCompactRecallToolResult(heavy, { maxSerializedTokens: budget });
      const tokens = serializedTokenCount(clipped);
      expect(tokens, `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(serializedUtf8Bytes(clipped), `bytes budget ${budget}`).toBeLessThanOrEqual(budget * 4);
      expect(clipped.budgetTruncated).toBe(true);
      expect((clipped._meta as Record<string, unknown>).budgetTruncated).toBe(true);
      const sc = clipped.structuredContent as Record<string, unknown>;
      const items = sc.items as unknown[];
      expect((sc.stats as Record<string, unknown>).returned).toBe(items.length);
      const contentText = (clipped.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(contentText).toContain("budgetTruncated=true");
      expect(contentText).toContain("structuredContent");
      if (items.length > 0) {
        const item = items[0] as Record<string, unknown>;
        expect(typeof item.text).toBe("string");
        expect(JSON.stringify(clipped).split(chunk).length - 1).toBeLessThanOrEqual(1);
      }
    }

    // Exact boundary: serialized tokens of the compact result fit; one token less clips.
    const unclipped = formatCompactRecallToolResult(original, { maxSerializedTokens: 4000 });
    const exactTokens = serializedTokenCount(unclipped);
    const exact = formatCompactRecallToolResult(original, { maxSerializedTokens: exactTokens });
    expect(exact.budgetTruncated).toBeUndefined();
    expect(serializedTokenCount(exact)).toBeLessThanOrEqual(exactTokens);
    const oneLess = formatCompactRecallToolResult(original, { maxSerializedTokens: exactTokens - 1 });
    expect(oneLess.budgetTruncated).toBe(true);
    expect(serializedTokenCount(oneLess)).toBeLessThanOrEqual(exactTokens - 1);
  });

  test("accepts handler-style ToolOutcome and direct structuredContent inputs", () => {
    const { original } = sampleRecallWireResult();
    const fromOutcome = formatCompactRecallToolResult(
      { structuredContent: original.structuredContent, text: original.content[0]?.text ?? "" },
      { maxSerializedTokens: 4000 },
    );
    const fromDirect = formatCompactRecallToolResult(original.structuredContent, { maxSerializedTokens: 4000 });
    expect(fromOutcome.content).toBeDefined();
    expect(fromDirect.content).toBeDefined();
    expect(serializedTokenCount(fromOutcome)).toBe(serializedTokenCount(fromDirect));
    expect(serializedUtf8Bytes(fromOutcome)).toBeLessThanOrEqual(4000 * 4);
    expect((fromOutcome.structuredContent as Record<string, unknown>).items).toHaveLength(2);
  });

  test("formats an honest nothing_known recall without dangling fences", () => {
    const result = formatCompactRecallToolResult(
      {
        structuredContent: {
          status: "nothing_known",
          k: 3,
          recall_id: "rc:empty",
          items: [],
          fenced_context: "",
          stats: { ...recallStats, candidates: 0, returned: 0, abstained: true, abstain_reason: "no_candidates" },
        },
        _meta: { ttlMs: 0, cacheScope: "private" },
      },
      { maxSerializedTokens: 300 },
    );
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.status).toBe("nothing_known");
    expect(sc.items).toEqual([]);
    expect(sc.fenced_context).toBe("");
    expect(serializedTokenCount(result)).toBeLessThanOrEqual(300);
  });
});

describe("formatStructuredMcpToolError", () => {
  test("returns clean isError payloads with code, message, recoveryHint and retryable", () => {
    const err = new ToolError("scope_unknown", "scope scope:missing does not exist");
    const formatted = formatStructuredMcpToolError(err);
    const sc = formatted.structuredContent as Record<string, unknown>;
    expect(formatted.isError).toBe(true);
    expect(formatted.resultType).toBe("complete");
    expect(sc.code).toBe("scope_unknown");
    expect(sc.message).toBe("scope scope:missing does not exist");
    expect(typeof sc.recoveryHint).toBe("string");
    expect(String(sc.recoveryHint)).toContain("cortex_scopes");
    expect(sc.retryable).toBe(false);
    expect(sc.details).toBeUndefined();
    expect(JSON.stringify(formatted)).not.toContain("stack");
    const content = formatted.content as Array<{ type: string; text: string }>;
    expect(content[0]?.type).toBe("text");
    expect(content[0]?.text).toContain("scope_unknown");
  });

  test("preserves retryable and details for typed failures", () => {
    const err = new ToolError("citations_unresolved", "quote not verbatim", {
      retryable: true,
      details: { cause: "quote_not_found", field: "quotes[0]" },
    });
    const sc = formatStructuredMcpToolError(err).structuredContent as Record<string, unknown>;
    expect(sc.code).toBe("citations_unresolved");
    expect(sc.retryable).toBe(true);
    expect(sc.details).toEqual({ cause: "quote_not_found", field: "quotes[0]" });
    expect(String(sc.recoveryHint)).toContain("verbatim");
  });

  test("normalizes validation errors, plain exceptions and structured error-like objects", () => {
    const zodLike = {
      name: "ZodError",
      issues: [
        { path: ["query"], message: "Required" },
        { path: ["k"], message: "Expected number, received string" },
      ],
    };
    const validation = formatStructuredMcpToolError(zodLike);
    const validationSc = validation.structuredContent as Record<string, unknown>;
    expect(validation.isError).toBe(true);
    expect(validationSc.code).toBe("invalid_argument");
    expect(validationSc.retryable).toBe(true);
    expect(String(validationSc.message)).toContain("query: Required");
    const violations = (validationSc.details as Record<string, unknown>).violations as Array<
      Record<string, unknown>
    >;
    expect(violations).toHaveLength(2);
    expect(violations[0]?.path).toBe("query");

    const boom = formatStructuredMcpToolError(new Error("boom"));
    const boomSc = boom.structuredContent as Record<string, unknown>;
    expect(boomSc.code).toBe("internal_error");
    expect(boomSc.message).toBe("boom");
    expect(boomSc.retryable).toBe(true);
    expect(typeof boomSc.recoveryHint).toBe("string");

    const structured = formatStructuredMcpToolError({
      code: "tombstone_blocked",
      reason: "value is tombstoned",
      retryable: false,
      details: { value: "blue" },
    }).structuredContent as Record<string, unknown>;
    expect(structured.code).toBe("tombstone_blocked");
    expect(structured.message).toBe("value is tombstoned");
    expect(structured.details).toEqual({ value: "blue" });
    expect(String(structured.recoveryHint)).toContain("tombstone");
  });
});
