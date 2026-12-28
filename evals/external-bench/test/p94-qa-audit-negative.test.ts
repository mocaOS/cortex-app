import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { auditQaStageRows, type QaStageRow } from "../src/p94-qa-audit.ts";

function row(overrides: Partial<QaStageRow> = {}): QaStageRow {
  return {
    queryId: "q1", arm: "raw", retrievedSupport: true, visibleSupport: true,
    answerCorrect: true, citationComplete: true, abstained: false,
    latencyMs: 12, inputTokens: 100, outputTokens: 20, calls: 1, costUsd: null,
    ...overrides,
  };
}

describe("qa audit per-arm recomputation", () => {
  test("recomputes arms separately and keeps support apart from answer accuracy", () => {
    const result = auditQaStageRows([
      row({ queryId: "q1", visibleSupport: true, answerCorrect: false, citationComplete: false, calls: 2 }),
      row({ queryId: "q2", retrievedSupport: false, visibleSupport: false, answerCorrect: true, costUsd: null }),
      row({ queryId: "q1", arm: "packet", costUsd: 0.25 }),
      row({ queryId: "q2", arm: "packet", retrievedSupport: false, visibleSupport: false,
        answerCorrect: false, citationComplete: false, abstained: true, costUsd: 0.5 }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    const raw = result.byArm.raw, packet = result.byArm.packet;
    expect(raw).toEqual({ n: 2, supportRate: 0.5, answerRate: 0.5,
      citationCompleteRate: 0.5, abstainRate: 0, totalCalls: 3, costUsd: null });
    expect(packet).toEqual({ n: 2, supportRate: 0.5, answerRate: 0.5,
      citationCompleteRate: 0.5, abstainRate: 0.5, totalCalls: 2, costUsd: 0.75 });
  });

  test("unknown cost remains null for a follow-up arm", () => {
    const result = auditQaStageRows([row({ arm: "followup", costUsd: null })]);
    expect(result.ok).toBe(true);
    expect(result.byArm.followup?.n).toBe(1);
    expect(result.byArm.followup?.costUsd).toBeNull();
  });
});

describe("qa audit rejections", () => {
  test("rejects label-bearing upstream IDs in rendered texts", () => {
    const leaked = auditQaStageRows([row()], [`${tmpdir()}/answer_7/session.txt`]);
    expect(leaked.ok).toBe(false);
    expect(leaked.errors.some((error) => /answer_|label/i.test(error))).toBe(true);
    const clean = auditQaStageRows([row()], [`${tmpdir()}/session.txt`]);
    expect(clean.ok).toBe(true);
    expect(clean.errors).toEqual([]);
  });

  test("rejects duplicate and missing (queryId, arm)", () => {
    const duplicate = auditQaStageRows([row(), row()]);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.errors.length).toBeGreaterThan(0);
    const missingQuery = auditQaStageRows([row({ queryId: "" })]);
    expect(missingQuery.ok).toBe(false);
    expect(missingQuery.errors.length).toBeGreaterThan(0);
    const missingArm = auditQaStageRows([
      { ...row({ queryId: "q3" }), arm: undefined } as unknown as QaStageRow,
    ]);
    expect(missingArm.ok).toBe(false);
    expect(missingArm.errors.length).toBeGreaterThan(0);
  });
});
