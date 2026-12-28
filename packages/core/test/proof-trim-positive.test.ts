/** Positive control: finalizer proof trimming keeps a decisive verified quote verbatim, never synthesizes one, and abstains whole when short. */
import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/crypto.ts";
import { estimateTokensCount } from "../src/excerpt.ts";
import { renderFencedRecallContext } from "../src/p63-recall-finalizer.ts";
import { finalizeAnyRecallResponse, verifyFinalizedResponseConsistency } from "../src/p74-unified-finalizer.ts";
import type { RecallCitation, RecallItem, RecallResponse } from "../src/types.ts";
const ROUTE = "single_scope" as const, SCOPE = "scope:proof-trim", NOW = 1_770_000_000_000;
const SOURCE_URI = "memory://dispatch/operating-note.md", VERIFIED_AT = "2026-12-28T18:12:00.000Z";
const QUERY = "Where do refrigerated parcels route after 18:00?", QUOTE = "Refrigerated parcels route to Green after 18:00.";
const CONTENT = ["Dispatch operating note — winter routing.", "Ordinary parcels route to Blue.",
  "Exceptions require curator approval.", QUOTE, "Trailing context is expendable under a short budget."].join("\n");
const PARENT_HASH = sha256Hex(CONTENT);
const CITATION: RecallCitation = {
  evidenceId: "ev-routing-parent", contentHash: PARENT_HASH, quote: QUOTE, quoteDigest: sha256Hex(QUOTE),
  verifiedAt: VERIFIED_AT, quoteStatus: "verified", sourceUri: SOURCE_URI,
  locator: { kind: "lines", sourceUri: SOURCE_URI, contentHash: PARENT_HASH, startLine: 4, endLine: 4 },
};
const ITEM: RecallItem = {
  id: "belief-routing", type: "belief", scopeId: SCOPE, score: 1, content: CONTENT, instruction: false, contentHash: PARENT_HASH, integrity: "verified_internal", recordedAt: NOW, kind: "fact",
  claimKey: "dispatch.routing", standing: "accepted", citations: [CITATION], derivedFrom: ["ev-routing-parent"],
};
const fenceFor = (content: string): string => renderFencedRecallContext([{ ...ITEM, content }]);
const inputResponse = (): RecallResponse => ({
  status: "ok", items: [ITEM], watchDeltas: [], fencedContext: fenceFor(CONTENT), instruction: false, stats: { scopeId: SCOPE, query: QUERY, k: 8, fts: { candidates: 1, bestScore: 1 },
    vector: { candidates: 0, bestScore: 0 }, ppr: { candidates: 0, bestScore: 0 },
    fusedCandidates: 1, returned: 1, abstained: false, elapsedMs: 4 },
});
const finalize = (maxTokens: number) =>
  finalizeAnyRecallResponse(inputResponse(), { route: ROUTE, maxTokens, trimItemContentToBudget: true });
describe("finalizer proof trimming positive control", () => {
  test("fitting budget keeps full item and verified citation", () => {
    const maxTokens = estimateTokensCount(fenceFor(CONTENT));
    const { response, audit } = finalize(maxTokens);
    expect(audit.ok).toBe(true); expect(audit.issues).toEqual([]); expect(response.status).toBe("ok"); expect(response.items).toHaveLength(1);
    expect(response.items[0]).toMatchObject({ content: CONTENT, citations: [CITATION] });
    expect(response.fencedContext).toContain(QUOTE); const used = response.stats.usedTokens;
    expect(used).toBe(estimateTokensCount(response.fencedContext)); expect(used ?? Infinity).toBeLessThanOrEqual(maxTokens);
    expect(verifyFinalizedResponseConsistency(response, { route: ROUTE, maxTokens }).ok).toBe(true);
  });
  test("tight budget keeps exact verified quote and no synthetic quote", () => {
    const maxTokens = estimateTokensCount(fenceFor(QUOTE)) + 2;
    const { response, audit } = finalize(maxTokens);
    expect(audit.ok).toBe(true); expect(audit.issues).toEqual([]); expect(response.status).toBe("ok"); expect(response.items).toHaveLength(1);
    const kept = response.items[0]; const content = kept?.content ?? "";
    expect(kept?.id).toBe(ITEM.id); expect(content).toContain(QUOTE);
    expect(CONTENT.includes(content)).toBe(true); expect(content.length).toBeLessThan(CONTENT.length);
    expect(content).not.toContain("Trailing context"); expect(kept?.citations).toEqual([CITATION]);
    expect(kept?.citations?.[0]?.quote).toBe(QUOTE); expect(kept?.citations?.[0]?.quoteDigest).toBe(sha256Hex(QUOTE));
    expect(response.fencedContext).toContain(QUOTE);
    const used = response.stats.usedTokens;
    expect(used).toBe(estimateTokensCount(response.fencedContext)); expect(used ?? Infinity).toBeLessThanOrEqual(maxTokens);
    expect(verifyFinalizedResponseConsistency(response, { route: ROUTE, maxTokens }).ok).toBe(true);
  });
  test("one token short withholds decisive unit and abstains", () => {
    const maxTokens = estimateTokensCount(fenceFor(QUOTE)) - 1;
    const { response, audit } = finalize(maxTokens);
    expect(audit.ok).toBe(true); expect(audit.issues).toEqual([]); expect(audit.itemCount).toBe(0);
    expect(response.status).toBe("nothing_known"); expect(response.items).toEqual([]);
    expect(response.fencedContext).toBe(""); expect(response.stats.returned).toBe(0);
    expect(response.stats.abstained).toBe(true); expect(response.stats.usedTokens).toBe(0);
    expect(response.fencedContext).not.toContain(QUOTE); expect(typeof response.abstentionReason).toBe("string");
    expect(verifyFinalizedResponseConsistency(response, { route: ROUTE, maxTokens }).ok).toBe(true);
  });
  test("finalizer preserves the request time interpretation field", () => {
    const input = inputResponse();
    input.timeInterpretation = {
      referenceTime: NOW,
      timeZone: "America/New_York",
      anchorSource: "referenceTime",
      eventInterval: { start: NOW - 1000, end: NOW + 1000 },
      relativeWindow: { start: NOW - 86_400_000, end: NOW - 1 },
    };
    const maxTokens = estimateTokensCount(fenceFor(CONTENT));
    const { response, audit } = finalizeAnyRecallResponse(input, { route: ROUTE, maxTokens, trimItemContentToBudget: true });
    expect(audit.ok).toBe(true);
    expect(response.timeInterpretation).toEqual(input.timeInterpretation);
  });
});
