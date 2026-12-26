/**
 * Wave 78 — PACT planner independent positive control.
 *
 * Frozen-contract assertions:
 *  - a three-step ordered chain over distinct relations produces a valid,
 *    deterministic plan with stable step order and digest;
 *  - three chained candidate edge bindings that match the plan in order verify
 *    as valid with boundSteps === 3 and no reversed predicate detected.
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

const CHAIN_QUERY =
  "Which city hosts the laboratory operated by the organization founded by Ada?";

const CHAIN_CONSTRAINTS: readonly Omit<OrderedFactConstraint, "stepIndex">[] = [
  { subjectVar: "ada", predicate: "founded", objectVar: "lumen" },
  { subjectVar: "lumen", predicate: "operates", objectVar: "helix" },
  { subjectVar: "helix", predicate: "located_in", objectVar: "oslo" },
];

const CHAIN_BINDINGS: readonly CandidateEdgeBinding[] = [
  {
    subject: "ada",
    predicate: "founded",
    object: "lumen",
    evidenceId: "ev:p78-positive:step-1",
  },
  {
    subject: "lumen",
    predicate: "operates",
    object: "helix",
    evidenceId: "ev:p78-positive:step-2",
  },
  {
    subject: "helix",
    predicate: "located_in",
    object: "oslo",
    evidenceId: "ev:p78-positive:step-3",
  },
];

function buildThreeStepPlan(): PactQueryPlan {
  return buildDeterministicPactPlan({
    query: CHAIN_QUERY,
    constraints: CHAIN_CONSTRAINTS,
  });
}

describe("p78-pact-planner positive control", () => {
  test("schema constant identifies the PACT planner contract", () => {
    expect(P78_PACT_PLANNER_SCHEMA).toBe("cortex/p78-pact-planner@1");
  });

  test("constructs a deterministic 3-step ordered multi-relation chain plan", () => {
    const plan = buildThreeStepPlan();
    const repeated = buildThreeStepPlan();

    expect(plan.schema).toBe(P78_PACT_PLANNER_SCHEMA);
    expect(plan.valid).toBe(true);
    expect(plan.stepCount).toBe(3);
    expect(plan.truncatedFromCount).toBe(0);
    expect(plan.steps).toHaveLength(3);

    expect(plan.steps.map((step) => step.stepIndex)).toEqual([0, 1, 2]);
    expect(plan.steps.map((step) => step.predicate)).toEqual([
      "founded",
      "operates",
      "located_in",
    ]);
    expect(plan.steps.map((step) => step.subjectVar)).toEqual([
      "ada",
      "lumen",
      "helix",
    ]);
    expect(plan.steps.map((step) => step.objectVar)).toEqual([
      "lumen",
      "helix",
      "oslo",
    ]);

    // Consecutive steps share the intermediate variable in order.
    expect(plan.steps[0]!.objectVar).toBe(plan.steps[1]!.subjectVar);
    expect(plan.steps[1]!.objectVar).toBe(plan.steps[2]!.subjectVar);

    // Deterministic output across identical inputs.
    expect(repeated.planDigest).toBe(plan.planDigest);
    expect(repeated.steps).toEqual(plan.steps);
    expect(repeated.valid).toBe(plan.valid);
    expect(repeated.stepCount).toBe(plan.stepCount);
    expect(repeated.truncatedFromCount).toBe(plan.truncatedFromCount);
    expect(typeof plan.planDigest).toBe("string");
    expect(plan.planDigest.length).toBeGreaterThan(0);
    expect(Array.isArray(plan.reasons)).toBe(true);
  });

  test("verifies matching chained bindings across all three relations", () => {
    const plan = buildThreeStepPlan();
    const verification: ChainBindingVerification = verifyOrderedChainBinding(
      plan,
      CHAIN_BINDINGS,
    );

    expect(verification.valid).toBe(true);
    expect(verification.boundSteps).toBe(3);
    expect(verification.reversedPredicateDetected).toBe(false);
    expect(Array.isArray(verification.reasons)).toBe(true);
  });
});
