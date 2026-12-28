import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAnswerSession } from "../src/answer-session.ts";
import type { RecallItem, RecallResponse } from "../src/types.ts";
const QUOTE = "Refrigerated parcels go to Green.";
const HASH = "a".repeat(64);
const URI = `file://${join(tmpdir(), "dispatch-policy.md")}`;
const QUERY = "Where do refrigerated parcels go?";
const NOW = () => Date.parse("2026-12-28T18:15:00Z");
const LOC = { kind: "document" as const, revision: "r2", sourceUri: URI, contentHash: HASH };
const ITEM: RecallItem = {
  id: "e2", type: "evidence", scopeId: "dispatch", score: 1, content: QUOTE, instruction: false,
  contentHash: HASH, integrity: "verified_internal", recordedAt: Date.parse("2026-12-28T18:12:00Z"),
  validAt: Date.parse("2026-12-28T18:00:00Z"), sourceUri: URI, locator: LOC,
  citations: [{ evidenceId: "e2", contentHash: HASH, quote: QUOTE, quoteDigest: HASH,
    verifiedAt: "2026-12-28T18:12:00Z", quoteStatus: "verified", sourceUri: URI, locator: LOC }],
};
const response = (): RecallResponse => ({
  status: "ok", items: [ITEM], watchDeltas: [], fencedContext: "", instruction: false,
  stats: { scopeId: "dispatch", query: QUERY, k: 8, fts: { candidates: 1, bestScore: 1 },
    vector: { candidates: 0, bestScore: 0 }, ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: 1, returned: 1, abstained: false, elapsedMs: 1 },
});
const recall = (count: () => void) => async () => { count(); return response(); };
describe("p94 answer session positive", () => {
  test("offline extractive answer is cited and deterministic", async () => {
    let recallCalls = 0;
    const result = await runAnswerSession({ query: QUERY, now: NOW, recall: recall(() => { recallCalls += 1; }) });
    expect(recallCalls).toBe(1);
    expect(result).toMatchObject({ schema: "cortex/answer@1", instruction: false, outcome: "supported",
      stop: "covered", calls: { recall: 1, composition: 0 } });
    expect(result.claims.length).toBeGreaterThan(0);
    expect(result.sources.length).toBeGreaterThan(0);
    const source = result.sources[0];
    if (!source) throw new Error("missing source");
    const locator = source.locator;
    if (!locator) throw new Error("missing locator");
    expect(source.evidenceId).toBe("e2");
    expect(source.quote).toBe(QUOTE);
    expect(locator.unit).toBe("utf8_byte");
    expect(Buffer.from(QUOTE, "utf8").subarray(locator.start, locator.end).toString("utf8")).toBe(QUOTE);
    expect(result.claims.some((c) => c.text.toLowerCase().includes("green") && c.support.includes(source.ref))).toBe(true);
  });
  test("invalid reader generation falls back to verified packet", async () => {
    let recallCalls = 0;
    let readerCalls = 0;
    const result = await runAnswerSession({
      query: QUERY, now: NOW, recall: recall(() => { recallCalls += 1; }),
      reader: async (input) => {
        readerCalls += 1;
        expect(input.query).toBe(QUERY);
        expect(input.sources.length).toBeGreaterThan(0);
        return { outcome: "supported", claims: [{ text: "Refrigerated parcels go to Purple.", support: ["fabricated"] }] };
      },
    });
    expect(readerCalls).toBe(1);
    expect(recallCalls).toBeLessThanOrEqual(3);
    expect(result).toMatchObject({ schema: "cortex/answer@1", stop: "invalid_generation",
      calls: { recall: recallCalls, composition: 1 } });
    expect(result.claims.some((c) => c.text.includes("Purple"))).toBe(false);
    expect(result.sources.every((s) => s.ref !== "fabricated")).toBe(true);
    expect(result.claims.length).toBeGreaterThan(0);
    const refs = new Set(result.sources.map((s) => s.ref));
    for (const claim of result.claims) {
      expect(claim.support.length).toBeGreaterThan(0);
      for (const ref of claim.support) expect(refs.has(ref)).toBe(true);
    }
  });
});
