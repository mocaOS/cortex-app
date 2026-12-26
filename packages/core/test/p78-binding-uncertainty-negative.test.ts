/**
 * Independent negative/failure controls for competing binding uncertainty.
 *
 * Imports only the frozen contract symbols from
 * "../src/p78-binding-uncertainty.ts".
 *
 * Focus:
 *   1. Presenting a tied identity (two candidates with identical support) must
 *      withhold confident selection: resolved === false, selectedId === null,
 *      effectiveCandidates === 2, topMargin === 0, and reason ===
 *      "tied_or_uncertain_binding".
 *   2. Zero support must abstain with reason === "no_positive_support".
 */

import { describe, expect, test } from "bun:test";

import {
  P78_BINDING_UNCERTAINTY_SCHEMA,
  evaluateBindingUncertainty,
  type BindingUncertaintyDecision,
  type CandidateBindingSupport,
} from "../src/p78-binding-uncertainty.ts";

function candidate(
  candidateId: string,
  graphSupport: number,
  textCorroboration: number,
): CandidateBindingSupport {
  return { candidateId, graphSupport, textCorroboration };
}

function assertDecisionSchema(decision: BindingUncertaintyDecision): void {
  expect(decision.schema).toBe(P78_BINDING_UNCERTAINTY_SCHEMA);
  expect(decision.schema).toBe("cortex/p78-binding-uncertainty@1");
}

function assertWithheldTie(decision: BindingUncertaintyDecision): void {
  assertDecisionSchema(decision);
  expect(decision.resolved).toBe(false);
  expect(decision.selectedId).toBeNull();
  expect(decision.effectiveCandidates).toBe(2);
  expect(decision.topMargin).toBe(0);
  expect(decision.reason).toBe("tied_or_uncertain_binding");
}

function assertNoPositiveSupport(decision: BindingUncertaintyDecision): void {
  assertDecisionSchema(decision);
  expect(decision.resolved).toBe(false);
  expect(decision.selectedId).toBeNull();
  expect(decision.effectiveCandidates).toBe(0);
  expect(decision.topMargin).toBe(0);
  expect(decision.reason).toBe("no_positive_support");
}

describe("p78-binding-uncertainty independent negative controls", () => {
  test("two candidates with identical support withhold confident selection", () => {
    const candidates: CandidateBindingSupport[] = [
      candidate("binding:subject-a", 0.75, 0.25),
      candidate("binding:subject-b", 0.75, 0.25),
    ];
    const before = JSON.stringify(candidates);

    const decision = evaluateBindingUncertainty(candidates);

    assertWithheldTie(decision);
    expect(Object.keys(decision.probabilities).sort()).toEqual([
      "binding:subject-a",
      "binding:subject-b",
    ]);
    expect(decision.probabilities["binding:subject-a"]).toBeCloseTo(0.5, 9);
    expect(decision.probabilities["binding:subject-b"]).toBeCloseTo(0.5, 9);
    expect(
      decision.probabilities["binding:subject-a"]! +
        decision.probabilities["binding:subject-b"]!,
    ).toBeCloseTo(1, 9);
    expect(JSON.stringify(candidates)).toBe(before);
  });

  test("reversing the tied candidates does not pick the first or the last", () => {
    const tiedA = candidate("binding:candidate-a", 0.8, 0.6);
    const tiedB = candidate("binding:candidate-b", 0.8, 0.6);

    const forward = evaluateBindingUncertainty([tiedA, tiedB]);
    const reversed = evaluateBindingUncertainty([tiedB, tiedA]);

    assertWithheldTie(forward);
    assertWithheldTie(reversed);
    expect(forward.selectedId).toBeNull();
    expect(reversed.selectedId).toBeNull();
    expect(reversed.probabilities["binding:candidate-a"]).toBeCloseTo(0.5, 9);
    expect(reversed.probabilities["binding:candidate-b"]).toBeCloseTo(0.5, 9);
    expect(
      reversed.probabilities["binding:candidate-a"],
    ).toBeCloseTo(forward.probabilities["binding:candidate-a"]!, 12);
  });

  test("explicit generous thresholds still withhold an exact tie", () => {
    const decision = evaluateBindingUncertainty(
      [
        candidate("binding:tie-left", 0.6, 0.4),
        candidate("binding:tie-right", 0.6, 0.4),
      ],
      { maxEffectiveCandidates: 5, minMargin: 0.05 },
    );

    assertWithheldTie(decision);
    expect(decision.probabilities["binding:tie-left"]).toBeCloseTo(0.5, 9);
    expect(decision.probabilities["binding:tie-right"]).toBeCloseTo(0.5, 9);
  });

  test("two candidates at full identical support still tie", () => {
    const decision = evaluateBindingUncertainty([
      candidate("binding:full-left", 1, 1),
      candidate("binding:full-right", 1, 1),
    ]);

    assertWithheldTie(decision);
    expect(decision.probabilities["binding:full-left"]).toBeCloseTo(0.5, 9);
    expect(decision.probabilities["binding:full-right"]).toBeCloseTo(0.5, 9);
  });

  test("a single zero-support candidate reports no_positive_support", () => {
    const decision = evaluateBindingUncertainty([
      candidate("binding:zero-only", 0, 0),
    ]);

    assertNoPositiveSupport(decision);
    for (const probability of Object.values(decision.probabilities)) {
      expect(probability).toBe(0);
    }
  });

  test("multiple zero-support candidates report no_positive_support", () => {
    const decision = evaluateBindingUncertainty([
      candidate("binding:zero-a", 0, 0),
      candidate("binding:zero-b", 0, 0),
      candidate("binding:zero-c", 0, 0),
    ]);

    assertNoPositiveSupport(decision);
    for (const probability of Object.values(decision.probabilities)) {
      expect(probability).toBe(0);
    }
  });

  test("negative-only components do not create positive support", () => {
    const decision = evaluateBindingUncertainty([
      candidate("binding:negative-graph", -1, 0),
      candidate("binding:negative-text", 0, -1),
    ]);

    assertNoPositiveSupport(decision);
    for (const probability of Object.values(decision.probabilities)) {
      expect(probability).toBe(0);
    }
  });

  test("an empty candidate list reports no_positive_support", () => {
    const decision = evaluateBindingUncertainty([]);

    assertNoPositiveSupport(decision);
    expect(Object.keys(decision.probabilities)).toEqual([]);
  });
});
