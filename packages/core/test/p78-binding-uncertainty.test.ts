import { describe, expect, test } from "bun:test";

import {
  P78_BINDING_UNCERTAINTY_SCHEMA,
  evaluateBindingUncertainty,
  type CandidateBindingSupport,
} from "../src/p78-binding-uncertainty.ts";

function candidate(
  candidateId: string,
  graphSupport: number,
  textCorroboration: number,
): CandidateBindingSupport {
  return { candidateId, graphSupport, textCorroboration };
}

describe("evaluateBindingUncertainty", () => {
  test("resolves a unique candidate with corroborating text", () => {
    const decision = evaluateBindingUncertainty([
      candidate("candidate-a", 0.8, 0.2),
      candidate("candidate-b", 0.2, 0.0),
    ]);

    expect(decision.schema).toBe(P78_BINDING_UNCERTAINTY_SCHEMA);
    expect(decision.resolved).toBe(true);
    expect(decision.selectedId).toBe("candidate-a");
    expect(decision.reason).toBe("unique_corroborated_binding");
    expect(decision.probabilities["candidate-a"]).toBeCloseTo(0.8333333333, 6);
    expect(decision.probabilities["candidate-b"]).toBeCloseTo(0.1666666667, 6);
    expect(decision.effectiveCandidates).toBeCloseTo(1.385, 3);
    expect(decision.topMargin).toBeCloseTo(0.6666666667, 6);
  });

  test("single positive candidate is fully concentrated and resolved", () => {
    const decision = evaluateBindingUncertainty([candidate("only", 0.4, 0.6)]);

    expect(decision.resolved).toBe(true);
    expect(decision.selectedId).toBe("only");
    expect(decision.effectiveCandidates).toBeCloseTo(1, 10);
    expect(decision.topMargin).toBeCloseTo(1, 10);
    expect(decision.probabilities).toEqual({ only: 1 });
    expect(decision.reason).toBe("unique_corroborated_binding");
  });

  test("a 50/50 tie has effectiveCandidates 2, zero margin and is withheld", () => {
    const decision = evaluateBindingUncertainty([
      candidate("left", 0.5, 0.5),
      candidate("right", 1.0, 0.0),
    ]);

    expect(decision.resolved).toBe(false);
    expect(decision.selectedId).toBeNull();
    expect(decision.effectiveCandidates).toBeCloseTo(2, 10);
    expect(decision.topMargin).toBeCloseTo(0, 10);
    expect(decision.probabilities).toEqual({ left: 0.5, right: 0.5 });
    expect(decision.reason).toBe("tied_or_uncertain_binding");
  });

  test("zero or negative total support abstains with no probabilities", () => {
    const decision = evaluateBindingUncertainty([
      candidate("negative", -1, 0),
      candidate("zero", 0, 0),
    ]);

    expect(decision.resolved).toBe(false);
    expect(decision.selectedId).toBeNull();
    expect(decision.effectiveCandidates).toBe(0);
    expect(decision.topMargin).toBe(0);
    expect(decision.probabilities).toEqual({});
    expect(decision.reason).toBe("no_positive_support");
  });

  test("empty input abstains with no positive support", () => {
    const decision = evaluateBindingUncertainty([]);

    expect(decision.resolved).toBe(false);
    expect(decision.selectedId).toBeNull();
    expect(decision.reason).toBe("no_positive_support");
  });

  test("negative components are clamped to zero before concentration", () => {
    const decision = evaluateBindingUncertainty([
      candidate("graph-negative", -5, 0.9),
      candidate("text-negative", 0.1, -10),
    ]);

    expect(decision.probabilities["graph-negative"]).toBeCloseTo(0.9, 10);
    expect(decision.probabilities["text-negative"]).toBeCloseTo(0.1, 10);
    expect(decision.topMargin).toBeCloseTo(0.8, 10);
    expect(decision.resolved).toBe(true);
    expect(decision.selectedId).toBe("graph-negative");
  });

  test("text corroboration can recover a candidate with no graph support", () => {
    const decision = evaluateBindingUncertainty([
      candidate("graph-only", 0.4, 0),
      candidate("text-recovered", 0, 0.6),
    ]);

    expect(decision.probabilities["text-recovered"]).toBeCloseTo(0.6, 10);
    expect(decision.effectiveCandidates).toBeCloseTo(1.9230769231, 6);
    // Default maxEffectiveCandidates 1.5 rejects this spread even though margin passes.
    expect(decision.topMargin).toBeCloseTo(0.2, 10);
    expect(decision.resolved).toBe(false);
    expect(decision.selectedId).toBeNull();
    expect(decision.reason).toBe("tied_or_uncertain_binding");
  });

  test("concentration rule passes but margin rule blocks selection", () => {
    const candidates = [
      candidate("first", 0.8, 0),
      candidate("second", 0.7, 0),
      candidate("third", 0.01, 0),
    ];
    const decision = evaluateBindingUncertainty(candidates, {
      maxEffectiveCandidates: 5,
      minMargin: 0.25,
    });

    expect(decision.effectiveCandidates).toBeLessThanOrEqual(5);
    expect(decision.topMargin).toBeLessThan(0.25);
    expect(decision.resolved).toBe(false);
    expect(decision.selectedId).toBeNull();
    expect(decision.reason).toBe("tied_or_uncertain_binding");
  });

  test("margin rule passes but concentration rule blocks selection", () => {
    const decision = evaluateBindingUncertainty(
      [candidate("top", 0.45, 0), candidate("second", 0.25, 0), candidate("third", 0.25, 0)],
      { maxEffectiveCandidates: 1.5, minMargin: 0.1 },
    );

    expect(decision.topMargin).toBeCloseTo(0.2105263158, 6);
    expect(decision.effectiveCandidates).toBeGreaterThan(1.5);
    expect(decision.resolved).toBe(false);
    expect(decision.selectedId).toBeNull();
    expect(decision.reason).toBe("tied_or_uncertain_binding");
  });

  test("option thresholds are respected at the boundary", () => {
    const candidates = [candidate("a", 0.75, 0), candidate("b", 0.25, 0)];
    // Probabilities 0.75 / 0.25 give effectiveCandidates 1.6 and margin 0.5.
    const strict = evaluateBindingUncertainty(candidates, {
      maxEffectiveCandidates: 1.6,
      minMargin: 0.5,
    });
    expect(strict.resolved).toBe(true);
    expect(strict.selectedId).toBe("a");

    const relaxed = evaluateBindingUncertainty(candidates, {
      maxEffectiveCandidates: 2,
      minMargin: 0.49,
    });
    expect(relaxed.resolved).toBe(true);
    expect(relaxed.selectedId).toBe("a");

    const tooStrictMargin = evaluateBindingUncertainty(candidates, {
      maxEffectiveCandidates: 1.6,
      minMargin: 0.51,
    });
    expect(tooStrictMargin.resolved).toBe(false);

    const tooStrictConcentration = evaluateBindingUncertainty(candidates, {
      maxEffectiveCandidates: 1.59,
      minMargin: 0.5,
    });
    expect(tooStrictConcentration.resolved).toBe(false);
  });

  test("custom thresholds apply when no options are passed defaults hold", () => {
    const decision = evaluateBindingUncertainty(
      [candidate("a", 0.9, 0), candidate("b", 0.1, 0)],
      {},
    );

    expect(decision.resolved).toBe(true);
    expect(decision.selectedId).toBe("a");
    expect(decision.effectiveCandidates).toBeCloseTo(1.2195121951, 6);
    expect(decision.topMargin).toBeCloseTo(0.8, 10);
  });
});
