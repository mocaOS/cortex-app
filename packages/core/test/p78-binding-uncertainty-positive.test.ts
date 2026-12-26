import { describe, expect, test } from "bun:test";

import {
  P78_BINDING_UNCERTAINTY_SCHEMA,
  evaluateBindingUncertainty,
  type BindingUncertaintyDecision,
  type CandidateBindingSupport,
} from "../src/p78-binding-uncertainty.ts";

const STRONG_CORROBORATED: CandidateBindingSupport = {
  candidateId: "cand-a",
  graphSupport: 0.95,
  textCorroboration: 0.9,
};

const WEAK_UNCORROBORATED: CandidateBindingSupport = {
  candidateId: "cand-b",
  graphSupport: 0.05,
  textCorroboration: 0,
};

function assertUniqueCorroboratedResolution(
  decision: BindingUncertaintyDecision,
): void {
  expect(decision.schema).toBe(P78_BINDING_UNCERTAINTY_SCHEMA);
  expect(decision.resolved).toBe(true);
  expect(decision.selectedId).toBe("cand-a");
  expect(decision.effectiveCandidates).toBeLessThanOrEqual(1.5);
  expect(decision.effectiveCandidates).toBeGreaterThan(0);
  expect(decision.topMargin).toBeGreaterThanOrEqual(0.25);
  expect(decision.reason).toBe("unique_corroborated_binding");
  expect(decision.probabilities["cand-a"]).toBeGreaterThan(
    decision.probabilities["cand-b"] ?? 0,
  );
}

describe("binding uncertainty independent positive control", () => {
  test("resolves a unique candidate corroborated by text over a weak competitor", () => {
    const decision = evaluateBindingUncertainty([
      STRONG_CORROBORATED,
      WEAK_UNCORROBORATED,
    ]);

    assertUniqueCorroboratedResolution(decision);
    expect(Object.keys(decision.probabilities)).toContain("cand-a");
    expect(Object.keys(decision.probabilities)).toContain("cand-b");
    expect(decision.probabilities["cand-a"]).toBeGreaterThan(0.5);
    expect(decision.probabilities["cand-a"]).toBeLessThanOrEqual(1);
    expect(decision.probabilities["cand-b"]).toBeGreaterThanOrEqual(0);

    const total = Object.values(decision.probabilities).reduce(
      (sum, probability) => sum + probability,
      0,
    );
    expect(total).toBeCloseTo(1, 2);
  });

  test("resolves a single corroborated candidate without any competitor", () => {
    const decision = evaluateBindingUncertainty([STRONG_CORROBORATED]);

    expect(decision.schema).toBe(P78_BINDING_UNCERTAINTY_SCHEMA);
    expect(decision.resolved).toBe(true);
    expect(decision.selectedId).toBe("cand-a");
    expect(decision.effectiveCandidates).toBeLessThanOrEqual(1.5);
    expect(decision.effectiveCandidates).toBeGreaterThan(0);
    expect(decision.topMargin).toBeGreaterThanOrEqual(0.25);
    expect(decision.reason).toBe("unique_corroborated_binding");
    expect(decision.probabilities["cand-a"]).toBeGreaterThan(0);
    expect(decision.probabilities["cand-a"]).toBeLessThanOrEqual(1);
  });

  test("keeps the unique corroborated resolution under explicit caller thresholds", () => {
    const decision = evaluateBindingUncertainty(
      [STRONG_CORROBORATED, WEAK_UNCORROBORATED],
      { maxEffectiveCandidates: 2, minMargin: 0.25 },
    );

    assertUniqueCorroboratedResolution(decision);
  });
});
