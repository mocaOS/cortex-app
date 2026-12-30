import { describe, expect, test } from "bun:test";
import { validateCortexAnswer } from "../src/answer-contract.ts";
import { runAnswerSession } from "../src/answer-session.ts";
import type { RecallItem, RecallResponse } from "../src/types.ts";

const SCOPE = "handbook";
const NOW = () => Date.parse("2026-12-29T12:00:00Z");
const HASH = "a".repeat(64);
const REV = "rev-1";

function makeItem(id: string, content: string): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId: SCOPE,
    score: 1,
    content,
    instruction: false,
    contentHash: HASH,
    integrity: "verified_internal",
    recordedAt: NOW(),
    validAt: NOW(),
    locator: { kind: "document", revision: REV, contentHash: HASH },
    citations: [{
      evidenceId: id,
      contentHash: HASH,
      quote: content,
      quoteDigest: HASH,
      verifiedAt: "2026-12-29T11:00:00Z",
      quoteStatus: "verified",
      locator: { kind: "document", revision: REV, contentHash: HASH },
    }],
  } as unknown as RecallItem;
}

function makeResponse(query: string, items: RecallItem[]): RecallResponse {
  return {
    status: items.length > 0 ? "ok" : "nothing_known",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: SCOPE,
      query,
      k: 8,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: items.length === 0,
      elapsedMs: 0,
    },
  } as unknown as RecallResponse;
}

describe("wave105 p105-21 grounded composition positive control", () => {
  test("partial composition keeps verified date claim and names only the missing approver", async () => {
    const QUOTE = "The policy took effect on 2026-03-01.";
    const QUERY = "Who is the approver?";
    const readerClaim = "The effective date is 2026-03-01.";
    const item = makeItem("e1", QUOTE);
    let readerCalls = 0;
    let recallCalls = 0;
    const result = await runAnswerSession({
      query: QUERY,
      now: NOW,
      recall: async () => {
        recallCalls += 1;
        return makeResponse(QUERY, [item]);
      },
      reader: async (input) => {
        readerCalls += 1;
        expect(input.sources).toHaveLength(1);
        expect(input.sources[0]?.quote).toBe(QUOTE);
        expect(input.missing).toEqual(["approver"]);
        return {
          outcome: "partial",
          claims: [{ text: readerClaim, support: [input.sources[0]!.ref] }],
          missing: ["approver"],
        };
      },
    });
    expect(readerCalls).toBe(1);
    expect(recallCalls).toBeGreaterThanOrEqual(1);
    expect(recallCalls).toBeLessThanOrEqual(3);
    expect(result.outcome).toBe("partial");
    expect(result.stop).not.toBe("covered");
    expect(result.stop).not.toBe("invalid_generation");
    expect(result.missing).toEqual(["approver"]);
    expect(result.missing).toHaveLength(1);
    expect(result.calls).toEqual({ recall: recallCalls, composition: 1 });
    expect(result.claims).toEqual([{ text: readerClaim, support: ["s1"] }]);
    const source = result.sources[0];
    if (source === undefined) throw new Error("missing source");
    expect(source.ref).toBe("s1");
    expect(source.quote).toBe(QUOTE);
    expect(source.locator.unit).toBe("utf8_byte");
    const slice = Buffer.from(QUOTE, "utf8").subarray(source.locator.start, source.locator.end).toString("utf8");
    expect(slice).toBe(QUOTE);
    expect(validateCortexAnswer(result)).toEqual({ ok: true, errors: [] });
  });

  test("well-grounded reader composition with exact refs and faithful quantities validates cleanly", async () => {
    const QUOTE = "Main Hall seat capacity is 120 seats.";
    const QUERY = "What is the Main Hall seat capacity?";
    const readerClaim = "The Main Hall has 120 seats.";
    const item = makeItem("e2", QUOTE);
    let readerCalls = 0;
    let recallCalls = 0;
    const result = await runAnswerSession({
      query: QUERY,
      now: NOW,
      recall: async () => {
        recallCalls += 1;
        return makeResponse(QUERY, [item]);
      },
      reader: async (input) => {
        readerCalls += 1;
        expect(input.missing).toEqual([]);
        expect(input.sources.map((source) => source.ref)).toEqual(["s1"]);
        expect(input.sources[0]?.quote).toBe(QUOTE);
        return {
          outcome: "supported",
          claims: [{ text: readerClaim, support: [input.sources[0]!.ref] }],
        };
      },
    });
    expect(readerCalls).toBe(1);
    expect(recallCalls).toBe(1);
    expect(result.outcome).toBe("supported");
    expect(result.stop).toBe("covered");
    expect(result.missing).toEqual([]);
    expect(result.calls).toEqual({ recall: 1, composition: 1 });
    expect(result.claims).toEqual([{ text: readerClaim, support: ["s1"] }]);
    expect(result.claims[0]?.text).toContain("120");
    const source = result.sources[0];
    if (source === undefined) throw new Error("missing source");
    expect(source.ref).toBe("s1");
    expect(source.scopeId).toBe(SCOPE);
    expect(source.revision).toBe(REV);
    expect(source.quote).toBe(QUOTE);
    const slice = Buffer.from(QUOTE, "utf8").subarray(source.locator.start, source.locator.end).toString("utf8");
    expect(slice).toBe(QUOTE);
    expect(result.alternatives ?? []).toHaveLength(0);
    expect(validateCortexAnswer(result)).toEqual({ ok: true, errors: [] });
  });
});
