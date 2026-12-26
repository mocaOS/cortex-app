/**
 * Wave 79 — rerank routing independent positive control.
 *
 * Frozen-contract assertions:
 *  - eligible calls with sufficient remaining budget and an available ONNX or
 *    CPU scorer run the reranker without fallback (`runReranker: true`,
 *    `fallbackUsed: false`, `reason: "eligible_ran"`);
 *  - `effectiveMode` truthfully reports the requested local scorer (`"onnx"` or
 *    `"cpu"`), agrees with `resolveTruthfulRerankerMode`, and reports `"cpu"`
 *    when an ONNX scorer fell back at runtime;
 *  - `effectiveBudgetMs` is a positive finite budget bounded by the remaining
 *    budget supplied to the route decision.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_RERANK_ROUTING_SCHEMA,
  decideBoundedRerankRoute,
  resolveTruthfulRerankerMode,
} from "../src/p79-rerank-routing.ts";

function assertEligibleRun(
  decision: ReturnType<typeof decideBoundedRerankRoute>,
  expectedMode: "onnx" | "cpu",
  remainingBudgetMs: number,
): void {
  expect(decision.schema).toBe(P79_RERANK_ROUTING_SCHEMA);
  expect(decision.runReranker).toBe(true);
  expect(decision.effectiveMode).toBe(expectedMode);
  expect(decision.fallbackUsed).toBe(false);
  expect(decision.reason).toBe("eligible_ran");
  expect(Number.isFinite(decision.effectiveBudgetMs)).toBe(true);
  expect(decision.effectiveBudgetMs).toBeGreaterThan(0);
  expect(decision.effectiveBudgetMs).toBeLessThanOrEqual(remainingBudgetMs);
}

describe("p79-rerank-routing independent positive control", () => {
  test("schema constant identifies the rerank routing contract", () => {
    expect(P79_RERANK_ROUTING_SCHEMA).toBe("cortex/p79-rerank-routing@1");
  });

  test("resolveTruthfulRerankerMode reports onnx and cpu truthfully", () => {
    expect(
      resolveTruthfulRerankerMode({
        rerankerPresent: true,
        advertisedMode: "onnx",
        runtimeFellBack: false,
      }),
    ).toBe("onnx");
    expect(
      resolveTruthfulRerankerMode({
        rerankerPresent: true,
        advertisedMode: "cpu",
        runtimeFellBack: false,
      }),
    ).toBe("cpu");
    expect(
      resolveTruthfulRerankerMode({
        rerankerPresent: true,
        advertisedMode: "onnx",
        runtimeFellBack: true,
      }),
    ).toBe("cpu");
  });

  test("resolveTruthfulRerankerMode reports none when no reranker is present", () => {
    expect(
      resolveTruthfulRerankerMode({
        rerankerPresent: false,
        advertisedMode: "onnx",
        runtimeFellBack: false,
      }),
    ).toBe("none");
  });

  test("eligible ONNX call runs the requested scorer without fallback", () => {
    const input = {
      remainingBudgetMs: 600,
      minBudgetMs: 50,
      candidateCount: 40,
      scorerAvailable: true,
      advertisedMode: "onnx",
      cancelled: false,
      coldStartMs: 20,
      expectedValueGain: 0.8,
      minValueGain: 0.1,
    } as const;

    const decision = decideBoundedRerankRoute(input);

    assertEligibleRun(decision, "onnx", input.remainingBudgetMs);
    expect(decision.effectiveMode).toBe(
      resolveTruthfulRerankerMode({
        rerankerPresent: input.scorerAvailable,
        advertisedMode: input.advertisedMode,
      }),
    );
  });

  test("eligible CPU call runs the requested scorer without fallback", () => {
    const input = {
      remainingBudgetMs: 1200,
      minBudgetMs: 100,
      candidateCount: 100,
      scorerAvailable: true,
      advertisedMode: "cpu",
      cancelled: false,
      coldStartMs: 40,
      expectedValueGain: 0.75,
      minValueGain: 0.1,
    } as const;

    const decision = decideBoundedRerankRoute(input);

    assertEligibleRun(decision, "cpu", input.remainingBudgetMs);
    expect(decision.effectiveMode).toBe(
      resolveTruthfulRerankerMode({
        rerankerPresent: input.scorerAvailable,
        advertisedMode: input.advertisedMode,
      }),
    );
  });

  test.each([
    {
      label: "small pool on CPU with tight but sufficient budget",
      remainingBudgetMs: 320,
      minBudgetMs: 25,
      coldStartMs: 10,
      candidateCount: 20,
      advertisedMode: "cpu" as const,
    },
    {
      label: "large pool on ONNX",
      remainingBudgetMs: 900,
      minBudgetMs: 10,
      coldStartMs: 30,
      candidateCount: 100,
      advertisedMode: "onnx" as const,
    },
    {
      label: "generous budget on ONNX with explicit minimum",
      remainingBudgetMs: 2000,
      minBudgetMs: 100,
      coldStartMs: 75,
      candidateCount: 8,
      advertisedMode: "onnx" as const,
    },
  ])(
    "eligible call runs without fallback: $label",
    ({
      remainingBudgetMs,
      minBudgetMs,
      coldStartMs,
      candidateCount,
      advertisedMode,
    }) => {
      const decision = decideBoundedRerankRoute({
        remainingBudgetMs,
        minBudgetMs,
        candidateCount,
        scorerAvailable: true,
        advertisedMode,
        cancelled: false,
        coldStartMs,
        expectedValueGain: 0.9,
        minValueGain: 0.05,
      });

      assertEligibleRun(decision, advertisedMode, remainingBudgetMs);
      expect(decision.effectiveMode).toBe(
        resolveTruthfulRerankerMode({
          rerankerPresent: true,
          advertisedMode,
          runtimeFellBack: false,
        }),
      );
    },
  );

  test("eligible route decision is deterministic for the same requested scorer", () => {
    const input = {
      remainingBudgetMs: 750,
      minBudgetMs: 75,
      candidateCount: 64,
      scorerAvailable: true,
      advertisedMode: "onnx",
      cancelled: false,
      coldStartMs: 30,
      expectedValueGain: 0.85,
      minValueGain: 0.1,
    } as const;

    const first = decideBoundedRerankRoute(input);
    const second = decideBoundedRerankRoute(input);

    expect(second).toEqual(first);
    assertEligibleRun(first, "onnx", input.remainingBudgetMs);
  });
});
