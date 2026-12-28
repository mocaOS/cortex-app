import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateShadowNotice } from "../src/index.ts";
type Candidate = Parameters<typeof evaluateShadowNotice>[0];
const base = (over: Partial<Candidate> = {}): Candidate => ({
  scopeId: "scope-a", taskKey: "deploy:1", claimKey: "claim:route", revision: "r1",
  summary: "Refrigerated parcels now route to Green.", sourceIds: ["s1"],
  selfAuthored: false, materialDelta: true, ...over,
});
const state = { seenKeys: new Set<string>(), dismissedKeys: new Set<string>(), noticesForTaskRevision: 0 };
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
describe("p95-25 shadow notice negative and safety checks", () => {
  test("material notice emits once in shadow mode within the 160-token ceiling", () => {
    const first = evaluateShadowNotice(base(), state);
    expect(first.emit).toBe(true);
    expect(first.mode).toBe("shadow");
    expect(first.tokensUsed).toBeGreaterThan(0);
    expect(first.tokensUsed).toBeLessThanOrEqual(160);
    expect(first.dedupKey.length).toBeGreaterThan(0);
    expect(first.reason.length).toBeGreaterThan(0);
    const repeat = evaluateShadowNotice(base(), { ...state, noticesForTaskRevision: 1 });
    expect(repeat.emit).toBe(false); expect(repeat.reason.length).toBeGreaterThan(0);
    const long = evaluateShadowNotice(base({ summary: "detail ".repeat(500) }), { ...state, maxTokens: 32 });
    expect(long.tokensUsed).toBeLessThanOrEqual(32);
    const capped = evaluateShadowNotice(base(), { ...state, maxTokens: 160 });
    expect(capped.tokensUsed).toBeLessThanOrEqual(160);
  });
  test("self-echo and non-material activity are suppressed", () => {
    const echo = evaluateShadowNotice(base({ selfAuthored: true }), state);
    expect(echo.emit).toBe(false); expect(echo.reason.length).toBeGreaterThan(0);
    const unchanged = evaluateShadowNotice(base({ materialDelta: false }), state);
    expect(unchanged.emit).toBe(false); expect(unchanged.reason.length).toBeGreaterThan(0);
    expect(evaluateShadowNotice(base(), state).emit).toBe(true);
  });
  test("seen and dismissed keys suppress only their own tuple", () => {
    const first = evaluateShadowNotice(base(), state);
    expect(evaluateShadowNotice(base(), { ...state, seenKeys: new Set([first.dedupKey]) }).emit).toBe(false);
    expect(evaluateShadowNotice(base(), { ...state, dismissedKeys: new Set([first.dedupKey]) }).emit).toBe(false);
    const variants = [base({ scopeId: "scope-b" }), base({ taskKey: "deploy:2" }), base({ claimKey: "claim:other" }), base({ revision: "r2" })];
    for (const candidate of variants) {
      const decision = evaluateShadowNotice(candidate, { ...state, seenKeys: new Set([first.dedupKey]) });
      expect(decision.emit).toBe(true); expect(decision.dedupKey).not.toBe(first.dedupKey);
    }
  });
  test("safety block is never muted by dismissal or the per-revision cap", () => {
    const prior = evaluateShadowNotice(base(), state);
    const muted = { ...state, dismissedKeys: new Set([prior.dedupKey]), noticesForTaskRevision: 1 };
    expect(evaluateShadowNotice(base(), muted).emit).toBe(false);
    const safety = evaluateShadowNotice(base({ safetyBlock: true }), muted);
    expect(safety.emit).toBe(true); expect(safety.tokensUsed).toBeLessThanOrEqual(160);
  });
  test("safety block survives huge summaries and a zero token budget", () => {
    const huge = evaluateShadowNotice(
      base({ safetyBlock: true, summary: "x ".repeat(700) }),
      state,
    );
    expect(huge.emit).toBe(true);
    expect(huge.reason).toBe("safety_block");
    expect(huge.tokensUsed).toBeLessThanOrEqual(160);
    const zeroBudget = evaluateShadowNotice(
      base({ safetyBlock: true }),
      { ...state, maxTokens: 0 },
    );
    expect(zeroBudget.emit).toBe(true);
    expect(zeroBudget.reason).toBe("safety_block");
    expect(zeroBudget.tokensUsed).toBe(0);
  });
  test("evaluation performs zero writes on a disposable store", () => {
    const dir = mkdtempSync(join(tmpdir(), "p95-25-"));
    dirs.push(dir);
    const file = join(dir, "notice.json");
    writeFileSync(file, JSON.stringify(base()));
    const before = { entries: readdirSync(dir), content: readFileSync(file, "utf8") };
    evaluateShadowNotice(base(), state);
    expect(readdirSync(dir)).toEqual(before.entries);
    expect(readFileSync(file, "utf8")).toBe(before.content);
  });
});
