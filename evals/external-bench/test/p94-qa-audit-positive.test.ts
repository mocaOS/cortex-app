/**
 * Independent positive control for p94 QA audit (../src/p94-qa-audit.ts):
 * per-arm recomputation with support/answer kept separate, null unknown cost,
 * and rejection of duplicate/missing (queryId, arm) rows and `answer_` leaks.
 */

import { describe, expect, test } from "bun:test";

import { auditQaStageRows, type QaStageRow } from "../src/p94-qa-audit.ts";

function row(o: Partial<QaStageRow>): QaStageRow {
  return {
    queryId: "q1", arm: "raw", retrievedSupport: false, visibleSupport: false,
    answerCorrect: false, citationComplete: false, abstained: false,
    latencyMs: 10, inputTokens: 5, outputTokens: 2, calls: 1, costUsd: null, ...o,
  };
}

describe("p94 QA audit positive control", () => {
  test("recomputes per-arm rates with support and answer accuracy separate", () => {
    const report = auditQaStageRows([
      row({ queryId: "q1", arm: "raw", retrievedSupport: true, visibleSupport: true, answerCorrect: true, citationComplete: true, calls: 2, costUsd: 0.25 }),
      row({ queryId: "q2", arm: "raw", abstained: true, calls: 1, costUsd: 0.25 }),
      row({ queryId: "q1", arm: "packet", retrievedSupport: true, visibleSupport: true }),
      row({ queryId: "q2", arm: "packet", retrievedSupport: true, visibleSupport: true }),
      row({ queryId: "q2", arm: "followup", retrievedSupport: true, visibleSupport: true, answerCorrect: true, calls: 3, costUsd: 0.1 }),
    ]);

    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.byArm.raw).toEqual({ n: 2, supportRate: 0.5, answerRate: 0.5, citationCompleteRate: 0.5, abstainRate: 0.5, totalCalls: 3, costUsd: 0.5 });
    expect(report.byArm.packet).toEqual({ n: 2, supportRate: 1, answerRate: 0, citationCompleteRate: 0, abstainRate: 0, totalCalls: 2, costUsd: null });
    expect(report.byArm.followup).toEqual({ n: 1, supportRate: 1, answerRate: 1, citationCompleteRate: 0, abstainRate: 0, totalCalls: 3, costUsd: 0.1 });
  });

  test("rejects duplicate and missing (queryId, arm) rows", () => {
    const duplicate = auditQaStageRows([
      row({ queryId: "q1", arm: "raw" }),
      row({ queryId: "q1", arm: "raw" }),
    ]);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.errors.length).toBeGreaterThan(0);
    const missing = auditQaStageRows([row({ queryId: "" })]);
    expect(missing.ok).toBe(false);
    expect(missing.errors.length).toBeGreaterThan(0);
  });

  test("rejects label-bearing upstream IDs in rendered texts", () => {
    const leaked = auditQaStageRows(
      [row({ queryId: "q1" })],
      ["excerpt: answer_17 supports the claim"],
    );
    expect(leaked.ok).toBe(false);
    expect(leaked.errors.length).toBeGreaterThan(0);
    const clean = auditQaStageRows(
      [row({ queryId: "q1", retrievedSupport: true, visibleSupport: true, answerCorrect: true, citationComplete: true })],
      ["plain excerpt with no upstream identifiers"],
    );
    expect(clean.ok).toBe(true);
    expect(clean.errors).toEqual([]);
  });
});
