/**
 * P79 rerank routing — truthful mode labels and bounded eligibility gates.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_RERANK_ROUTING_SCHEMA,
  decideBoundedRerankRoute,
  resolveTruthfulRerankerMode,
  type EffectiveRerankerMode,
} from "../src/p79-rerank-routing.ts";

describe("p79-rerank-routing", () => {
  describe("resolveTruthfulRerankerMode", () => {
    test("reports none whenever no reranker is present, regardless of advertised mode", () => {
      const advertisedModes: Array<string | null | undefined> = [
        "gpu",
        "onnx",
        "http",
        "http_remote",
        "cpu",
        null,
        undefined,
      ];
      for (const advertisedMode of advertisedModes) {
        const mode = resolveTruthfulRerankerMode({
          rerankerPresent: false,
          advertisedMode,
        });
        expect(mode).toBe("none");
        expect(mode).not.toBe("gpu");
      }
      expect(
        resolveTruthfulRerankerMode({
          rerankerPresent: false,
          advertisedMode: "gpu",
          runtimeFellBack: true,
        }),
      ).toBe("none");
    });

    test("maps runtime fallback to cpu before inspecting the advertised mode", () => {
      expect(
        resolveTruthfulRerankerMode({
          rerankerPresent: true,
          advertisedMode: "onnx",
          runtimeFellBack: true,
        }),
      ).toBe("cpu");
      expect(
        resolveTruthfulRerankerMode({
          rerankerPresent: true,
          advertisedMode: "gpu",
          runtimeFellBack: true,
        }),
      ).toBe("cpu");
    });

    test("maps onnx to onnx and http/remote/gpu labels to http_remote", () => {
      const cases: Array<[string | null | undefined, EffectiveRerankerMode]> = [
        ["onnx", "onnx"],
        ["http", "http_remote"],
        ["http_remote", "http_remote"],
        ["gpu", "http_remote"],
        ["cpu", "cpu"],
        [null, "cpu"],
        [undefined, "cpu"],
        ["unknown", "cpu"],
      ];
      for (const [advertisedMode, expected] of cases) {
        expect(
          resolveTruthfulRerankerMode({
            rerankerPresent: true,
            advertisedMode,
          }),
        ).toBe(expected);
      }
    });
  });

  describe("decideBoundedRerankRoute", () => {
    const eligibleInput = {
      remainingBudgetMs: 400,
      candidateCount: 40,
      scorerAvailable: true,
      advertisedMode: "onnx",
    };

    test("runs an eligible caller and reports the effective budget", () => {
      const decision = decideBoundedRerankRoute({
        ...eligibleInput,
        coldStartMs: 100,
      });
      expect(decision).toEqual({
        schema: P79_RERANK_ROUTING_SCHEMA,
        runReranker: true,
        effectiveMode: "onnx",
        fallbackUsed: false,
        effectiveBudgetMs: 300,
        reason: "eligible_ran",
      });
    });

    test("cancellation wins over every other gate", () => {
      const decision = decideBoundedRerankRoute({
        ...eligibleInput,
        cancelled: true,
        remainingBudgetMs: 1,
        candidateCount: 0,
        scorerAvailable: false,
        expectedValueGain: 0,
      });
      expect(decision).toEqual({
        schema: P79_RERANK_ROUTING_SCHEMA,
        runReranker: false,
        effectiveMode: "none",
        fallbackUsed: true,
        effectiveBudgetMs: 0,
        reason: "cancelled",
      });
    });

    test("falls back when the scorer is unavailable or the pool is too small", () => {
      const unavailable = decideBoundedRerankRoute({
        ...eligibleInput,
        advertisedMode: "gpu",
        scorerAvailable: false,
      });
      expect(unavailable.runReranker).toBe(false);
      expect(unavailable.fallbackUsed).toBe(true);
      expect(unavailable.reason).toBe("scorer_unavailable");
      expect(unavailable.effectiveMode).toBe("none");

      const singleCandidate = decideBoundedRerankRoute({
        ...eligibleInput,
        candidateCount: 1,
      });
      expect(singleCandidate.runReranker).toBe(false);
      expect(singleCandidate.fallbackUsed).toBe(true);
      expect(singleCandidate.reason).toBe("scorer_unavailable");
      expect(singleCandidate.effectiveMode).toBe("onnx");
    });

    test("falls back when remaining budget is below the minimum", () => {
      const decision = decideBoundedRerankRoute({
        ...eligibleInput,
        remainingBudgetMs: 24,
      });
      expect(decision.runReranker).toBe(false);
      expect(decision.fallbackUsed).toBe(true);
      expect(decision.reason).toBe("budget_exhausted");
      expect(decision.effectiveBudgetMs).toBe(0);
    });

    test("respects custom minimum budgets and exact boundary", () => {
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          remainingBudgetMs: 25,
        }).reason,
      ).toBe("eligible_ran");
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          remainingBudgetMs: 50,
          minBudgetMs: 60,
        }).reason,
      ).toBe("budget_exhausted");
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          remainingBudgetMs: 100,
          coldStartMs: 50,
          minBudgetMs: 50,
        }).reason,
      ).toBe("eligible_ran");
    });

    test("falls back when cold start leaves too little budget", () => {
      const decision = decideBoundedRerankRoute({
        ...eligibleInput,
        remainingBudgetMs: 120,
        coldStartMs: 100,
        minBudgetMs: 25,
      });
      expect(decision.runReranker).toBe(false);
      expect(decision.fallbackUsed).toBe(true);
      expect(decision.reason).toBe("cold_start_exceeds_budget");
      expect(decision.effectiveMode).toBe("onnx");
    });

    test("falls back when expected value gain is below threshold", () => {
      const decision = decideBoundedRerankRoute({
        ...eligibleInput,
        expectedValueGain: 0.005,
      });
      expect(decision.runReranker).toBe(false);
      expect(decision.fallbackUsed).toBe(true);
      expect(decision.reason).toBe("low_expected_value");

      const custom = decideBoundedRerankRoute({
        ...eligibleInput,
        expectedValueGain: 0.2,
        minValueGain: 0.3,
      });
      expect(custom.reason).toBe("low_expected_value");
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          expectedValueGain: 0.01,
        }).reason,
      ).toBe("eligible_ran");
    });

    test("does not label cpu, remote http or fallback runs as gpu", () => {
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          advertisedMode: "gpu",
        }).effectiveMode,
      ).toBe("http_remote");
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          advertisedMode: "http",
        }).effectiveMode,
      ).toBe("http_remote");
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          advertisedMode: "cpu",
        }).effectiveMode,
      ).toBe("cpu");
      expect(
        decideBoundedRerankRoute({
          ...eligibleInput,
          advertisedMode: null,
        }).effectiveMode,
      ).toBe("cpu");
    });
  });
});
