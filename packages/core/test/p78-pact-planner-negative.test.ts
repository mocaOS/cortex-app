/**
 * Independent negative/failure controls for bounded deterministic query plans.
 *
 * These tests import only the frozen contract from
 * "../src/p78-pact-planner.ts" and prove that:
 *   1. Reversing two predicates across ordered bindings is exposed as a false
 *      binding: valid === false, reversedPredicateDetected === true, and the
 *      reason 'reversed_predicate_rejected' is present.
 *   2. Supplying 6 ordered constraints under the bounded planner clamps
 *      stepCount <= 4 and reports truncatedFromCount === 2.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_PACT_PLANNER_SCHEMA,
  buildDeterministicPactPlan,
  verifyOrderedChainBinding,
  type CandidateEdgeBinding,
  type ChainBindingVerification,
  type OrderedFactConstraint,
  type PactQueryPlan,
} from "../src/p78-pact-planner.ts";

type ConstraintInput = Omit<OrderedFactConstraint, "stepIndex">;

function twoStepConstraints(): ConstraintInput[] {
  return [
    { subjectVar: "v1", predicate: "acquired", objectVar: "v2" },
    { subjectVar: "v2", predicate: "operates", objectVar: "v3" },
  ];
}

function sixStepConstraints(): ConstraintInput[] {
  return [
    { subjectVar: "v0", predicate: "step_relation_a", objectVar: "v1" },
    { subjectVar: "v1", predicate: "step_relation_b", objectVar: "v2" },
    { subjectVar: "v2", predicate: "step_relation_c", objectVar: "v3" },
    { subjectVar: "v3", predicate: "step_relation_d", objectVar: "v4" },
    { subjectVar: "v4", predicate: "step_relation_e", objectVar: "v5" },
    { subjectVar: "v5", predicate: "step_relation_f", objectVar: "v6" },
  ];
}

function assertPlanShape(plan: PactQueryPlan): void {
  expect(plan.schema).toBe(P78_PACT_PLANNER_SCHEMA);
  expect(plan.schema).toBe("cortex/p78-pact-planner@1");
  expect(typeof plan.valid).toBe("boolean");
  expect(Number.isInteger(plan.stepCount)).toBe(true);
  expect(Number.isInteger(plan.truncatedFromCount)).toBe(true);
  expect(Array.isArray(plan.steps)).toBe(true);
  expect(typeof plan.planDigest).toBe("string");
  expect(plan.planDigest.length).toBeGreaterThan(0);
  expect(Array.isArray(plan.reasons)).toBe(true);
}

describe("p78-pact-planner independent negative controls", () => {
  test("reversing two predicates in bindings yields an invalid binding flagged as reversed", () => {
    const plan = buildDeterministicPactPlan({
      query: "Which subsidiary does the acquirer operate through?",
      constraints: twoStepConstraints(),
    });

    assertPlanShape(plan);
    expect(plan.valid).toBe(true);
    expect(plan.stepCount).toBe(2);
    expect(plan.steps.length).toBe(2);

    // Predicates are swapped relative to the ordered plan steps while the
    // subject -> object chain remains connected.
    const reversedBindings: CandidateEdgeBinding[] = [
      { subject: "v1", predicate: "operates", object: "v2", evidenceId: "ev-2" },
      { subject: "v2", predicate: "acquired", object: "v3", evidenceId: "ev-1" },
    ];

    const verification: ChainBindingVerification = verifyOrderedChainBinding(
      plan,
      reversedBindings,
    );

    expect(verification.valid).toBe(false);
    expect(verification.reversedPredicateDetected).toBe(true);
    expect(verification.reasons).toContain("reversed_predicate_rejected");
    expect(verification.boundSteps).toBeLessThanOrEqual(plan.stepCount);
  });

  test("passing 6 constraints clamps stepCount <= 4 with truncatedFromCount === 2", () => {
    const constraints = sixStepConstraints();
    expect(constraints.length).toBe(6);

    const plan = buildDeterministicPactPlan({
      query: "Trace the six-hop ordered relation chain.",
      constraints,
      maxSteps: 4,
    });

    assertPlanShape(plan);
    expect(plan.stepCount).toBeLessThanOrEqual(4);
    expect(plan.stepCount).toBe(4);
    expect(plan.steps.length).toBe(plan.stepCount);
    expect(plan.truncatedFromCount).toBe(2);
  });
});
