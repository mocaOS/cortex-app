/** Positive p96 controls: tight-budget compact proof preservation and canonical schema parity. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { compactMcpToolList, formatCompactRecallToolResult } from "../src/p64-schema-compact.ts";
import { verifyCompactProofPreservation } from "../src/p75-compact-proof.ts";
import { TOOL_DEFINITIONS, TOOL_NAMES, type JsonSchema } from "../src/tools.ts";

const AT = "2026-12-26T00:00:00.000Z", QUOTE = "finance totals must use integer cents";
const ITEM = {
  id: "ev_p96_compact", type: "evidence", scope_id: "scope:p96", text: "x".repeat(1600), instruction: false,
  score: { fused: 0.9 }, standing: "accepted", integrity_level: "verified_internal", valid_at: AT, invalid_at: null, recorded_at: AT, derived_from: [],
  citations: [{ evidence_id: "ev_p96_compact", quote: QUOTE, quote_digest: "a".repeat(64), verified_at: AT }], contested_alternatives: [{ belief_id: "bl_alt_p96", text: "Legacy tax uses decimal dollars", author_principal_id: "pr_other" }],
};
const FULL = {
  status: "ok", k: 1, recall_id: "rc:p96compactproof000001", items: [ITEM], fenced_context: "", watch_deltas: [],
  scopes_queried: ["scope:p96"], scope_facets: [{ scope_id: "scope:p96", count: 1 }], next_watch_cursor: "w:0",
  stats: { candidates: 1, returned: 1, arms: {}, abstained: false, latency_ms: 1, embedder_id: "hash-16", tokens: { budget: 4000, evidence: 400, beliefs: 0 } },
  resolution: { state: "contested", basis: [], alternatives: [], missing: [], instruction: "verify" }, clarification_needed: { ambiguousTerms: ["EX-17"], candidateInterpretations: [] },
};
type MutableWire = { structuredContent: { resolution?: unknown; items: Array<Record<string, unknown>> } };

describe("p96 compact proof positive", () => {
  test("tight-budget compact recall preserves resolution, clarification, conflict and verified quote", () => {
    const compact = formatCompactRecallToolResult(FULL, { maxSerializedTokens: 260 });
    const sc = compact.structuredContent as Record<string, unknown>, item = (sc.items as Array<Record<string, unknown>>)[0];
    expect(sc.resolution).toEqual(FULL.resolution); expect(sc.clarification_needed).toEqual(FULL.clarification_needed);
    expect(item?.contested_alternatives).toEqual(ITEM.contested_alternatives);
    expect(JSON.stringify(item?.citations)).toContain(QUOTE); expect(JSON.stringify(item?.citations)).toContain(AT);
    expect(verifyCompactProofPreservation(FULL, compact)).toEqual({ ok: true, droppedFields: [] });
    const dir = mkdtempSync(join(tmpdir(), "p96-compact-"));
    try {
      const file = join(dir, "compact.json"); writeFileSync(file, JSON.stringify(compact));
      const wire: unknown = JSON.parse(readFileSync(file, "utf8"));
      expect(verifyCompactProofPreservation(FULL, wire).ok).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("rejects silent dropping of resolution, conflicts and quotes", () => {
    const compact = formatCompactRecallToolResult(FULL, { maxSerializedTokens: 260 });
    const silent = JSON.parse(JSON.stringify(compact)) as MutableWire;
    delete silent.structuredContent.resolution; silent.structuredContent.items[0]!.contested_alternatives = [];
    const dropped = verifyCompactProofPreservation(FULL, silent);
    expect(dropped.ok).toBe(false); expect(dropped.droppedFields).toEqual(expect.arrayContaining(["resolution", "contested_alternatives"]));
    const unquoted = JSON.parse(JSON.stringify(compact)) as MutableWire;
    unquoted.structuredContent.items[0]!.citations = [];
    const noQuote = verifyCompactProofPreservation(FULL, unquoted);
    expect(noQuote.ok).toBe(false); expect(noQuote.droppedFields.length).toBeGreaterThan(0);
  });
  test("all 8 canonical tools keep required outputSchema fields in both modes with zero CLI imports", () => {
    expect(TOOL_NAMES).toHaveLength(8);
    for (const mode of ["standard", "compact"] as const) {
      const listed = compactMcpToolList(TOOL_DEFINITIONS, { mode });
      expect(listed.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
      for (const tool of listed) {
        const canonical = TOOL_DEFINITIONS.find((entry) => entry.name === tool.name);
        const required = canonical?.outputSchema.required as string[] | undefined;
        expect(Array.isArray(required)).toBe(true);
        const output = tool.outputSchema as JsonSchema; expect(output.required).toEqual(required);
        const properties = output.properties as Record<string, unknown>; for (const key of required ?? []) expect(properties[key]).toBeDefined();
      }
    }
    for (const file of ["p64-schema-compact.ts", "p75-compact-proof.ts"]) {
      expect(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")).not.toMatch(/from\s+["'][^"']*cli[^"']*["']|import\s*\([^)]*cli/);
    }
  });
});
