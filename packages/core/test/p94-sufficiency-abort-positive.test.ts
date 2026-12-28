import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, applyOptionalSufficiencyVerification, generateKeypair,
  verifyPackedRecallSufficiency, type RecallItem } from "../src/index.ts";
const item = (id: string, content: string): RecallItem => ({ id, type: "evidence", scopeId: "scope:test", score: 0.9,
  content, instruction: false, contentHash: `hash-${id}`, integrity: "trusted_human", recordedAt: 1_700_000_000_000 });
const d = (r: unknown): Record<string, any> => ((r as any)?.diagnostic ?? {});
const isDegraded = (r: unknown): boolean => {
  const x = r as any, g = d(r);
  return Boolean(x?.degraded || x?.aborted || g.degraded || g.aborted || g.incompleteReason ||
    ["deadline", "cancelled"].includes(String(g.stopReason ?? g.stop ?? "")) || /abort|deadline|timeout|cancel/i.test(String(g.reason ?? x?.reason ?? "")));
};
const label = (r: unknown): string | undefined => d(r).classification ?? d(r).outcome ?? (r as any)?.classification ?? (r as any)?.outcome;
const office = (): RecallItem[] => [item("e1", "The office is in Denver.")];
const run = (query: string, verifier: any, extra: any = {}) =>
  verifyPackedRecallSufficiency({ query, items: office(), verifier, ...extra });
describe("p94-20 sufficiency abort and clarify positive", () => {
  test("cancellation stops before and between judge calls with explicit degradation", async () => {
    const ac = new AbortController(); ac.abort(); let calls = 0;
    const pre = await run("What is the office address?", { judge: () => { calls += 1; return { route: "answer" as const, confidence: 0.99 }; } }, { signal: ac.signal });
    expect(calls).toBe(0); expect(isDegraded(pre)).toBe(true);
    expect(d(pre).abstainOverride ?? false).toBe(false);
    const live = new AbortController();
    const long = item("long", `${"filler ".repeat(400)}The decision is Green.`);
    const mid = await run("What is the route decision?", { windowChars: 2000, overlapChars: 100,
      judgeWindow: () => { calls += 1; live.abort(); return { route: "abstain" as const, confidence: 0.95 }; } }, { signal: live.signal, items: [long] });
    expect(calls).toBe(1); expect(isDegraded(mid)).toBe(true);
    expect(d(mid).reason ?? "").not.toBe("verified_absence");
  });
  test("expired deadline stops before judge and open preference stays answer", async () => {
    let calls = 0;
    const expired = await run("What is the office address?", { judge: () => { calls += 1; return { route: "answer" as const, confidence: 0.9 }; } }, { deadlineMs: 0 });
    expect(calls).toBe(0); expect(isDegraded(expired)).toBe(true);
    expect(String(d(expired).incompleteReason ?? d(expired).stopReason ?? d(expired).stop ?? d(expired).reason ?? "")).toMatch(/deadline|timeout/i);
    const pref = await verifyPackedRecallSufficiency({ query: "Any tips for rearranging my bedroom?", items: office(),
      verifier: { judge: () => { calls += 1; return { route: "abstain" as const, confidence: 0.99 }; } } });
    expect(d(pref).intent).toBe("open_advice_or_preference"); expect(d(pref).route).toBe("answer"); expect(calls).toBe(0);
  });
  test("unsupported premise stays abstained; labels separate clarify and conflict", async () => {
    const absence = await run("What is the Paris office address?", { judge: () => ({ route: "abstain" as const, confidence: 0.96 }) });
    expect([d(absence).route, d(absence).abstainOverride]).toEqual(["abstain", true]);
    const applied = applyOptionalSufficiencyVerification({ status: "ok", items: office() } as any, absence);
    expect([applied.status, applied.items.length, applied.abstentionReason]).toEqual(["nothing_known", 0, "insufficient_premise_support"]);
    const clarify = await run("When is the Atlas launch?", { judge: () => ({ route: "clarify" as const, confidence: 0.9, clarificationQuestion: "Which Atlas launch did you mean?" }) });
    expect([d(clarify).route, clarify.clarificationQuestion]).toEqual(["clarify", "Which Atlas launch did you mean?"]);
    expect(label(absence)).toBeDefined(); expect(label(clarify)).toBeDefined(); expect(label(absence)).not.toBe(label(clarify));
    const conflicts = await Promise.all(["contested", "conflict", "abstain"].map((route) =>
      run("Where is the office?", { judge: () => ({ route, reason: "conflict", conflict: true } as any) })));
    const conflict = conflicts.find((r) => label(r) !== undefined && label(r) !== label(absence) && label(r) !== label(clarify));
    expect(label(conflict)).toBeDefined();
    expect([label(conflict) === label(absence), label(conflict) === label(clarify)]).toEqual([false, false]);
  });
  test("disposable Core recall returns one focused clarification", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p94-20-")); const engine = new CortexEngine({ dbPath: join(dir, "store.sqlite") });
    try {
      const signer = generateKeypair("human:p9420", "human"); engine.registerPrincipal(signer); engine.createScope({ id: "scope:p94", name: "p94", kind: "team" }, signer);
      await engine.recordEvidence({ scopeId: "scope:p94", content: "Atlas launch is TBD.", sourceUri: "sess://p94", sourceClass: "human_document", integrity: "trusted_human" }, signer);
      const res = await engine.recall({ scopeId: "scope:p94", query: "When is the Atlas launch?", k: 5,
        sufficiencyVerifier: { judge: () => ({ route: "clarify", confidence: 0.9, clarificationQuestion: "Which Atlas launch did you mean?" }) } });
      expect([res.status, res.abstentionReason, res.explanation?.optionalSufficiencyVerification?.route]).toEqual(["nothing_known", "ambiguous_query", "clarify"]);
      expect(res.clarificationNeeded?.ambiguousTerms).toEqual(["Which Atlas launch did you mean?"]);
    } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
