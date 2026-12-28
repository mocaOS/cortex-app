import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateShadowNotice, type ShadowNoticeCandidate } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "p95-17-"));
const scopeId = join(dir, "scope");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function candidate(over: Partial<ShadowNoticeCandidate> = {}): ShadowNoticeCandidate {
  return {
    scopeId,
    taskKey: "deploy:1",
    claimKey: "route:green",
    revision: "rev-2",
    summary: "Route changed: refrigerated parcels now go to Green.",
    sourceIds: ["src-1", "src-2"],
    selfAuthored: false,
    materialDelta: true,
    ...over,
  };
}

const fresh = { seenKeys: new Set<string>(), dismissedKeys: new Set<string>(), noticesForTaskRevision: 0 };

describe("p95-17 shadow notice positive", () => {
  test("emits a sourced material notice within the token ceiling", () => {
    const decision = evaluateShadowNotice(candidate(), fresh);
    expect(decision.emit).toBe(true);
    expect(decision.mode).toBe("shadow");
    expect(decision.tokensUsed).toBeGreaterThan(0);
    expect(decision.tokensUsed).toBeLessThanOrEqual(160);
    expect(decision.dedupKey.length).toBeGreaterThan(0);
    expect(decision.reason.length).toBeGreaterThan(0);
    expect(evaluateShadowNotice(candidate(), { ...fresh, mode: "active" })).toMatchObject({ mode: "active", emit: true });
    const capped = evaluateShadowNotice(candidate({ summary: "word ".repeat(600) }), { ...fresh, maxTokens: 40 });
    expect(capped.tokensUsed).toBeLessThanOrEqual(160);
    if (capped.emit) expect(capped.tokensUsed).toBeLessThanOrEqual(40);
  });
  test("deduplicates by scope, task, claim and revision", () => {
    const base = evaluateShadowNotice(candidate(), fresh).dedupKey;
    for (const patch of [{ scopeId: `${scopeId}-b` }, { taskKey: "deploy:2" }, { claimKey: "route:red" }, { revision: "rev-3" }]) {
      expect(evaluateShadowNotice(candidate(patch), fresh).dedupKey).not.toBe(base);
    }
    expect(evaluateShadowNotice(candidate(), fresh).dedupKey).toBe(base);
  });
  test("suppresses self-echo, non-material, seen, dismissed and already-noticed candidates", () => {
    for (const over of [{ selfAuthored: true }, { materialDelta: false }]) {
      expect(evaluateShadowNotice(candidate(over), fresh).emit).toBe(false);
    }
    const key = evaluateShadowNotice(candidate(), fresh).dedupKey;
    expect(evaluateShadowNotice(candidate(), { ...fresh, seenKeys: new Set([key]) }).emit).toBe(false);
    expect(evaluateShadowNotice(candidate(), { ...fresh, dismissedKeys: new Set([key]) }).emit).toBe(false);
    expect(evaluateShadowNotice(candidate(), { ...fresh, noticesForTaskRevision: 1 }).emit).toBe(false);
  });
  test("safety block overrides dismissal", () => {
    const key = evaluateShadowNotice(candidate({ safetyBlock: true }), fresh).dedupKey;
    const decision = evaluateShadowNotice(candidate({ safetyBlock: true }), { ...fresh, dismissedKeys: new Set([key]) });
    expect(decision.emit).toBe(true);
  });
});
