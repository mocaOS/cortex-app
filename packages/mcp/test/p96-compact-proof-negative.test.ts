import { describe, expect, test } from "bun:test";
import { compactMcpToolList } from "../src/p64-schema-compact.ts";
import { verifyCompactProofPreservation } from "../src/p75-compact-proof.ts";
import { TOOL_DEFINITIONS, TOOL_NAMES } from "../src/tools.ts";
const VERIFIED_AT = "2026-12-28T18:12:00.000Z";
function recallResult(): Record<string, unknown> {
  const structured: Record<string, unknown> = { status: "ok",
    items: [{ id: "bl_route", type: "belief", text: "Blue routes ordinary parcels.", instruction: false,
      citations: [{ evidence_id: "ev_blue", quote: "Blue routes ordinary parcels.", verified_at: VERIFIED_AT }],
      contested_alternatives: [{ belief_id: "bl_alt", text: "Green routes ordinary parcels.", author_principal_id: "pr_alt" }] }],
    resolution: { schema: "cortex/resolution@1", instruction: false, outcome: "contested", claims: [{ text: "Blue routes ordinary parcels.", standing: "contested" }, { text: "Green routes ordinary parcels.", standing: "contested" }] },
    clarification_needed: { ambiguousTerms: ["route"], candidateInterpretations: [{ id: "interp_1", label: "ordinary parcels", evidenceIds: ["ev_blue"] }] },
    stats: { tokens: { budget: 256 } } };
  return { resultType: "complete", structuredContent: structured, content: [{ type: "text", text: "recall ok: 1 item(s) in structuredContent.items" }], _meta: { ttlMs: 0, cacheScope: "private" } };
}
type Mutation = (structured: Record<string, unknown>, items: Array<Record<string, unknown>>) => void;
function compactWith(mutation: Mutation): Record<string, unknown> {
  const result = recallResult();
  const structured = result.structuredContent as Record<string, unknown>;
  mutation(structured, structured.items as Array<Record<string, unknown>>);
  return result;
}
describe("p96 compact proof preservation negative controls", () => {
  test("accepts faithful compact proof", () => {
    const report = verifyCompactProofPreservation(recallResult(), recallResult());
    expect(report.ok).toBe(true); expect(report.droppedFields).toEqual([]); });
  const cases: Array<[string, Mutation, string]> = [
    ["resolution", (s) => { delete s.resolution; }, "resolution"],
    ["conflict", (_s, items) => { delete items[0]!.contested_alternatives; }, "contested_alternatives"],
    ["clarification", (s) => { delete s.clarification_needed; }, "clarification_needed"],
  ];
  test.each(cases)("rejects silent %s loss", (_kind, mutation, field) => {
    const report = verifyCompactProofPreservation(recallResult(), compactWith(mutation));
    expect(report.ok).toBe(false); expect(report.droppedFields).toContain(field); });
  test("rejects unverified decisive quote loss", () => {
    const compact = compactWith((_s, items) => {
      const citation = (items[0]!.citations as Array<Record<string, unknown>>)[0]!;
      citation.quote = ""; citation.verified_at = null; });
    const report = verifyCompactProofPreservation(recallResult(), compact);
    expect(report.ok).toBe(false);
    expect(report.droppedFields.some((field) => /quote|citation/iu.test(field))).toBe(true);
  });
  test("budgetTruncated cannot excuse dropped decisive fields", () => {
    const compact = compactWith((s, items) => {
      (s.stats as Record<string, unknown>).tokens = { budget: 16 };
      delete items[0]!.contested_alternatives; delete s.resolution;
    });
    compact.budgetTruncated = true; (compact._meta as Record<string, unknown>).budgetTruncated = true;
    const report = verifyCompactProofPreservation(recallResult(), compact);
    expect(report.ok).toBe(false);
    expect(report.droppedFields).toEqual(expect.arrayContaining(["resolution", "contested_alternatives"])); });
  test("all eight canonical tools keep outputSchema fields in both modes", () => {
    expect(TOOL_NAMES).toHaveLength(8);
    const standard = compactMcpToolList(TOOL_DEFINITIONS, { mode: "standard" });
    const compact = compactMcpToolList(TOOL_DEFINITIONS, { mode: "compact" });
    for (const [i, name] of TOOL_NAMES.entries()) {
      expect([standard[i]?.name, compact[i]?.name]).toEqual([name, name]);
      const full = standard[i]?.outputSchema as Record<string, unknown>;
      const comp = compact[i]?.outputSchema as Record<string, unknown>;
      expect(comp.required).toEqual(full.required); expect(comp.properties).toBeDefined(); }
  });
});
