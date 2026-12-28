import { describe, expect, test } from "bun:test";
import { applyOptionalSufficiencyVerification, verifyPackedRecallSufficiency, type RecallItem, type RecallResponse } from "../src/index.ts";

const item = (id: string, content: string): RecallItem => ({ id, type: "evidence", scopeId: "scope:test", score: 0.9, content, instruction: false, contentHash: `h-${id}`, integrity: "trusted_human", recordedAt: 1_700_000_000_000 });
const ok = (it: RecallItem): RecallResponse => ({ status: "ok", items: [it], watchDeltas: [], fencedContext: `<item id="${it.id}">${it.content}</item>`, stats: {} as RecallResponse["stats"], instruction: false });
const FACTUAL = "What is the minimum price for the vintage diamond necklace?";
const LONG = "filler ".repeat(120);
const degradedCheck = (res: Awaited<ReturnType<typeof verifyPackedRecallSufficiency>>, reason: "cancelled" | "deadline") => {
  expect(res.diagnostic.degraded).toBe(true);
  expect(res.diagnostic.degradedReason).toBe(reason);
  expect(res.diagnostic.classification).toBe("degraded");
  expect(res.diagnostic.abstainOverride).toBe(false);
  expect(res.diagnostic.route).not.toBe("abstain");
};

describe("p94-28 sufficiency cancellation and classification negative controls", () => {
  test("pre-aborted signal stops before judge and degrades, never abstains", async () => {
    const c = new AbortController(); c.abort(); let calls = 0;
    const it = item("ev-1", "I rode my bike last summer.");
    const res = await verifyPackedRecallSufficiency({ query: FACTUAL, items: [it], signal: c.signal, verifier: { judge: () => { calls += 1; return { route: "abstain", confidence: 0.99 }; } } });
    expect(calls).toBe(0); degradedCheck(res, "cancelled");
    const applied = applyOptionalSufficiencyVerification(ok(it), res);
    expect(applied.status).toBe("ok"); expect(applied.items).toHaveLength(1);
  });

  test("abort between judgeWindow calls stops further calls and blocks absence override", async () => {
    const c = new AbortController(); let calls = 0;
    const res = await verifyPackedRecallSufficiency({ query: FACTUAL, items: [item("ev-2", LONG)], signal: c.signal, verifier: { windowChars: 200, overlapChars: 0, judgeWindow: async () => { calls += 1; c.abort(); return { route: "abstain", confidence: 0.99 }; } } });
    expect(calls).toBe(1); degradedCheck(res, "cancelled");
  });

  test("deadline stops between judgeWindow calls without hanging or abstaining", async () => {
    let calls = 0; const started = Date.now();
    const res = await verifyPackedRecallSufficiency({ query: FACTUAL, items: [item("ev-3", LONG)], deadlineMs: 20, verifier: { windowChars: 200, overlapChars: 0, judgeWindow: async () => { calls += 1; await new Promise((r) => setTimeout(r, 60)); return { route: "abstain", confidence: 0.99 }; } } });
    expect(Date.now() - started).toBeLessThan(1000); expect(calls).toBe(1); degradedCheck(res, "deadline");
  });

  test("classification separates unsupported absence, clarification and conflict", async () => {
    const it = item("ev-4", "I rode my bike last summer.");
    const absence = await verifyPackedRecallSufficiency({ query: FACTUAL, items: [it], verifier: { judge: () => ({ route: "abstain", confidence: 0.95 }) } });
    expect(absence.diagnostic.classification).toBe("unsupported_absence");
    expect(absence.diagnostic.route).toBe("abstain"); expect(absence.diagnostic.abstainOverride).toBe(true);
    const applied = applyOptionalSufficiencyVerification(ok(it), absence);
    expect(applied.status).toBe("nothing_known"); expect(applied.items).toEqual([]);
    expect(applied.abstentionReason).toBe("insufficient_premise_support");
    const clarify = await verifyPackedRecallSufficiency({ query: FACTUAL, items: [it], verifier: { judge: () => ({ route: "clarify", confidence: 0.9, clarificationQuestion: "Which necklace?" }) } });
    expect(clarify.diagnostic.classification).toBe("ambiguity_clarification");
    expect(clarify.diagnostic.route).toBe("clarify"); expect(clarify.clarificationQuestion).toBe("Which necklace?");
    const conflict = await verifyPackedRecallSufficiency({ query: FACTUAL, items: [item("ev-5", "Necklace price is $5,000."), item("ev-6", "Necklace price is $7,000.")], verifier: { judge: () => ({ route: "conflict", confidence: 0.9 }) } });
    expect(conflict.diagnostic.classification).toBe("conflict");
    expect(conflict.diagnostic.route).toBe("conflict"); expect(conflict.diagnostic.abstainOverride).toBe(false);
  });

  test("open-preference routing is preserved and skips judge", async () => {
    let calls = 0;
    const res = await verifyPackedRecallSufficiency({ query: "Any tips for rearranging my bedroom furniture?", items: [item("ev-7", "Prefers a minimalist bedroom layout.")], verifier: { judge: () => { calls += 1; return { route: "abstain", confidence: 0.99 }; } } });
    expect(calls).toBe(0); expect(res.diagnostic.intent).toBe("open_advice_or_preference");
    expect(res.diagnostic.route).toBe("answer"); expect(res.diagnostic.abstainOverride).toBe(false);
    expect(res.diagnostic.reason).toBe("open_preference_query_preserved");
  });
});
