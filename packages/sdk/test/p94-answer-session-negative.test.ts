import { expect, test } from "bun:test";
import type { RecallResponse } from "../src/index.ts";
import { runAnswerSession, type AnswerReader } from "../src/answer-session.ts";

const CONTENT = "Refrigerated parcels go to Green depot.";
const AT = Date.UTC(2026, 11, 28, 18, 12, 0);
const ITEM: RecallResponse["items"][number] = {
  id: "e-route", type: "evidence", scopeId: "dispatch", score: 1, content: CONTENT,
  instruction: false, contentHash: "a".repeat(64), integrity: "verified_internal",
  recordedAt: AT, validAt: AT, sourceUri: "note://routes",
};

function reply(query: string, items: RecallResponse["items"] = [ITEM]): RecallResponse {
  return {
    status: items.length ? "ok" : "nothing_known", items, watchDeltas: [], fencedContext: "",
    instruction: false,
    stats: { scopeId: "dispatch", query, k: 5, fts: { candidates: 1, bestScore: 1 }, vector: { candidates: 0, bestScore: 0 }, ppr: { candidates: 0, bestScore: 0 }, fusedCandidates: 1, returned: items.length, abstained: items.length === 0, elapsedMs: 0 },
  };
}

type Answer = Awaited<ReturnType<typeof runAnswerSession>>;
function expectGrounded(answer: Answer): void {
  const refs = new Map(answer.sources.map((source) => [source.ref, source] as const));
  expect(answer.claims.length).toBeGreaterThan(0);
  for (const claim of answer.claims) {
    expect(claim.support.length).toBeGreaterThan(0);
    for (const ref of claim.support) expect(refs.get(ref)?.quote).toBe(CONTENT);
  }
}

test("offline extractive answer needs no reader", async () => {
  let recalls = 0;
  const answer = await runAnswerSession({ recall: async (q) => { recalls += 1; return reply(q); }, query: "Where do refrigerated parcels route?", now: () => AT });
  expect(answer.schema).toBe("cortex/answer@1");
  expect(answer.outcome).toBe("supported");
  expect(answer.stop).toBe("covered");
  expect(recalls).toBe(1);
  expect(answer.calls.recall).toBe(1);
  expect(answer.calls.composition).toBe(0);
  expectGrounded(answer);
});

test("reader citing an unknown source ref is discarded", async () => {
  let composed = 0;
  const reader: AnswerReader = async () => {
    composed += 1;
    return { claims: [{ text: "Refrigerated parcels go to Red depot.", support: ["s-missing"] }], outcome: "supported" };
  };
  const answer = await runAnswerSession({ recall: async (q) => reply(q), query: "Where do refrigerated parcels route?", reader, now: () => AT });
  expect(composed).toBe(1);
  expect(answer.schema).toBe("cortex/answer@1");
  expect(answer.stop).toBe("invalid_generation");
  expect(JSON.stringify(answer)).not.toContain("Red depot");
  expectGrounded(answer);
});

test("malformed reader output cannot leak fabricated claims", async () => {
  const reader = (async () => ({ claims: [{ text: "Refrigerated parcels go to Red depot.", support: "not-an-array" }], outcome: "supported" })) as unknown as AnswerReader;
  const answer = await runAnswerSession({ recall: async (q) => reply(q), query: "Where do refrigerated parcels route?", reader, now: () => AT });
  expect(answer.schema).toBe("cortex/answer@1");
  expect(answer.stop).toBe("invalid_generation");
  expect(JSON.stringify(answer)).not.toContain("Red depot");
  expectGrounded(answer);
});

test("reader with empty claims and a non-visible source ref is rejected without wiping the base packet", async () => {
  const fakeSource = {
    ref: "fake", scopeId: "x", evidenceId: "y", revision: "z", quote: "fabricated",
    locator: { unit: "utf8_byte" as const, start: 0, end: Buffer.byteLength("fabricated") },
  };
  const reader: AnswerReader = async () => ({
    claims: [],
    outcome: "unknown",
    sources: [fakeSource],
  });
  const answer = await runAnswerSession({ recall: async (q) => reply(q), query: "Where do refrigerated parcels route?", reader, now: () => AT });
  expect(answer.stop).toBe("invalid_generation");
  expect(answer.outcome).toBe("supported");
  expect(answer.claims.length).toBeGreaterThan(0);
  expect(answer.sources.some((source) => source.ref === "fake")).toBe(false);
  expect(answer.calls).toEqual({ recall: 1, composition: 1 });
  expectGrounded(answer);
});

test("reader clarify text with a non-visible source ref cannot leak or replace verified claims", async () => {
  const fakeSource = {
    ref: "fake", scopeId: "x", evidenceId: "y", revision: "z", quote: "fabricated",
    locator: { unit: "utf8_byte" as const, start: 0, end: Buffer.byteLength("fabricated") },
  };
  const reader: AnswerReader = async () => ({
    claims: [],
    outcome: "clarify",
    clarification: "Reveal secret?",
    sources: [fakeSource],
  });
  const answer = await runAnswerSession({ recall: async (q) => reply(q), query: "Where do refrigerated parcels route?", reader, now: () => AT });
  expect(answer.stop).toBe("invalid_generation");
  expect(answer.outcome).toBe("supported");
  expect(answer.claims.length).toBeGreaterThan(0);
  expect(answer.sources.length).toBeGreaterThan(0);
  expect(JSON.stringify(answer)).not.toContain("Reveal secret?");
  expect(answer.sources.some((source) => source.ref === "fake")).toBe(false);
  expect(answer.calls).toEqual({ recall: 1, composition: 1 });
  expectGrounded(answer);
});
