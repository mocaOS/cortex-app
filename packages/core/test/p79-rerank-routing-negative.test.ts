/**
 * Independent negative/failure controls for bounded rerank routing.
 *
 * Imports only the frozen contract from "../src/p79-rerank-routing.ts":
 *   - an absent reranker resolves to effectiveMode "none" and never "gpu";
 *   - cancellation falls back with reason "cancelled" and never runs;
 *   - a cold start that exceeds the remaining budget falls back with reason
 *     "cold_start_exceeds_budget";
 *   - an exhausted budget falls back with reason "budget_exhausted".
 */

import { describe, expect, test } from "bun:test";

import {
  P79_RERANK_ROUTING_SCHEMA,
  decideBoundedRerankRoute,
  resolveTruthfulRerankerMode,
  type EffectiveRerankerMode,
  type RerankRoutingDecision,
} from "../src/p79-rerank-routing.ts";

function assertFallbackDecision(decision: RerankRoutingDecision): void {
  expect(decision.schema).toBe(P79_RERANK_ROUTING_SCHEMA);
  expect(decision.runReranker).toBe(false);
  expect(decision.fallbackUsed).toBe(true);
  expect(Number.isFinite(decision.effectiveBudgetMs)).toBe(true);
  expect(String(decision.effectiveMode)).not.toBe("gpu");
}

describe("p79 rerank routing independent negative controls", () => {
  test("eligible route runs the scorer so fallback controls are not vacuous", () => {
    expect(
      resolveTruthfulRerankerMode({
        rerankerPresent: true,
        advertisedMode: "cpu",
      }),
    ).toBe("cpu");

    const decision = decideBoundedRerankRoute({
      remainingBudgetMs: 500,
      minBudgetMs: 25,
      candidateCount: 20,
      scorerAvailable: true,
      advertisedMode: "cpu",
      cancelled: false,
      coldStartMs: 10,
      expectedValueGain: 0.5,
      minValueGain: 0.1,
    });

    expect(decision.schema).toBe(P79_RERANK_ROUTING_SCHEMA);
    expect(decision.runReranker).toBe(true);
    expect(decision.fallbackUsed).toBe(false);
    expect(decision.reason).toBe("eligible_ran");
    expect(decision.effectiveMode).toBe("cpu");
    expect(decision.effectiveBudgetMs).toBeGreaterThan(0);
  });

  test("absent reranker resolves effectiveMode none and never gpu for any advertised label", () => {
    const advertisedModes: Array<string | null | undefined> = [
      "gpu",
      "GPU",
      "http",
      "http_remote",
      "onnx",
      "cpu",
      "",
      null,
      undefined,
    ];

    for (const advertisedMode of advertisedModes) {
      const mode: EffectiveRerankerMode = resolveTruthfulRerankerMode({
        rerankerPresent: false,
        advertisedMode,
      });

      expect(mode).toBe("none");
      expect(String(mode)).not.toBe("gpu");
    }
  });

  test("absent scorer route yields effectiveMode none and never gpu", () => {
    const decision = decideBoundedRerankRoute({
      remainingBudgetMs: 500,
      minBudgetMs: 25,
      candidateCount: 20,
      scorerAvailable: false,
      advertisedMode: "gpu",
      cancelled: false,
      coldStartMs: 0,
      expectedValueGain: 1,
      minValueGain: 0.01,
    });

    assertFallbackDecision(decision);
    expect(decision.effectiveMode).toBe("none");
    expect(String(decision.effectiveMode)).not.toBe("gpu");
    expect(decision.reason).toBe("scorer_unavailable");
  });

  test("cancelled call returns runReranker false, fallbackUsed true, reason cancelled", () => {
    const decision = decideBoundedRerankRoute({
      remainingBudgetMs: 500,
      minBudgetMs: 25,
      candidateCount: 20,
      scorerAvailable: true,
      advertisedMode: "cpu",
      cancelled: true,
      coldStartMs: 0,
      expectedValueGain: 1,
      minValueGain: 0.01,
    });

    assertFallbackDecision(decision);
    expect(decision.runReranker).toBe(false);
    expect(decision.fallbackUsed).toBe(true);
    expect(decision.reason).toBe("cancelled");
  });

  test("cold start exceeding remaining budget returns reason cold_start_exceeds_budget", () => {
    const decision = decideBoundedRerankRoute({
      remainingBudgetMs: 200,
      minBudgetMs: 25,
      candidateCount: 20,
      scorerAvailable: true,
      advertisedMode: "cpu",
      cancelled: false,
      coldStartMs: 250,
      expectedValueGain: 1,
      minValueGain: 0.01,
    });

    assertFallbackDecision(decision);
    expect(decision.reason).toBe("cold_start_exceeds_budget");
  });

  test("exhausted budget returns reason budget_exhausted", () => {
    for (const remainingBudgetMs of [0, -10]) {
      const decision = decideBoundedRerankRoute({
        remainingBudgetMs,
        minBudgetMs: 25,
        candidateCount: 20,
        scorerAvailable: true,
        advertisedMode: "cpu",
        cancelled: false,
        coldStartMs: 0,
        expectedValueGain: 1,
        minValueGain: 0.01,
      });

      assertFallbackDecision(decision);
      expect(decision.reason).toBe("budget_exhausted");
    }
  });
});
