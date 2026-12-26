import { describe, expect, test } from "bun:test";

import {
  P78_PACT_PLANNER_SCHEMA,
  buildDeterministicPactPlan,
  verifyOrderedChainBinding,
  type CandidateEdgeBinding,
} from "../src/p78-pact-planner.ts";

function constraint(subjectVar: string, predicate: string, objectVar: string) {
  return { subjectVar, predicate, objectVar };
}

function binding(
  subject: string,
  predicate: string,
  object: string,
  evidenceId: string,
): CandidateEdgeBinding {
  return { subject, predicate, object, evidenceId };
}

describe("buildDeterministicPactPlan", () => {
  test("preserves ordered constraints with contiguous step indices", () => {
    const plan = buildDeterministicPactPlan({
      query: "who supplies the widget maker?",
      constraints: [
        constraint("?company", "supplies", "?maker"),
        constraint("?maker", "makes", "?widget"),
        constraint("?widget", "ships_to", "?city"),
      ],
    });
    expect(plan.schema).toBe(P78_PACT_PLANNER_SCHEMA);
    expect(plan.valid).toBe(true);
    expect(plan.stepCount).toBe(3);
    expect(plan.truncatedFromCount).toBe(0);
    expect(plan.steps).toEqual([
      { stepIndex: 0, subjectVar: "?company", predicate: "supplies", objectVar: "?maker" },
      { stepIndex: 1, subjectVar: "?maker", predicate: "makes", objectVar: "?widget" },
      { stepIndex: 2, subjectVar: "?widget", predicate: "ships_to", objectVar: "?city" },
    ]);
    expect(plan.steps.map((step) => step.stepIndex)).toEqual([0, 1, 2]);
  });

  test("caps effective maxSteps at four and never emits more than four steps", () => {
    const constraints = Array.from({ length: 7 }, (_, index) =>
      constraint(`?v${index}`, `p${index}`, `?v${index + 1}`),
    );
    const defaultPlan = buildDeterministicPactPlan({
      query: "long chain",
      constraints,
    });
    expect(defaultPlan.stepCount).toBe(4);
    expect(defaultPlan.valid).toBe(true);
    expect(defaultPlan.truncatedFromCount).toBe(3);
    expect(defaultPlan.steps.map((step) => step.predicate)).toEqual([
      "p0",
      "p1",
      "p2",
      "p3",
    ]);

    const oversizedPlan = buildDeterministicPactPlan({
      query: "long chain",
      constraints,
      maxSteps: 12,
    });
    expect(oversizedPlan.stepCount).toBe(4);
    expect(oversizedPlan.steps).toHaveLength(4);

    const smallerPlan = buildDeterministicPactPlan({
      query: "long chain",
      constraints,
      maxSteps: 2,
    });
    expect(smallerPlan.stepCount).toBe(2);
    expect(smallerPlan.truncatedFromCount).toBe(5);
    expect(smallerPlan.steps.map((step) => step.predicate)).toEqual(["p0", "p1"]);
  });

  test("clamps maxSteps below one up to a single step", () => {
    for (const maxSteps of [0, -3]) {
      const plan = buildDeterministicPactPlan({
        query: "two hops",
        constraints: [
          constraint("?a", "r1", "?b"),
          constraint("?b", "r2", "?c"),
        ],
        maxSteps,
      });
      expect(plan.stepCount).toBe(1);
      expect(plan.steps[0]?.stepIndex).toBe(0);
      expect(plan.truncatedFromCount).toBe(1);
      expect(plan.valid).toBe(true);
    }
  });

  test("filters blank constraints and reports an invalid empty plan", () => {
    const plan = buildDeterministicPactPlan({
      query: "blank edges",
      constraints: [
        constraint("   ", "", ""),
        constraint("?a", " ", "?b"),
        constraint("?a", "knows", "?b"),
        constraint("?b", "works_at", "?c"),
      ],
    });
    expect(plan.valid).toBe(true);
    expect(plan.stepCount).toBe(2);
    expect(plan.steps.map((step) => step.predicate)).toEqual([
      "knows",
      "works_at",
    ]);
    expect(plan.steps.map((step) => step.stepIndex)).toEqual([0, 1]);
    expect(plan.truncatedFromCount).toBe(0);

    const emptyPlan = buildDeterministicPactPlan({
      query: "nothing",
      constraints: [constraint("", "", "")],
    });
    expect(emptyPlan.valid).toBe(false);
    expect(emptyPlan.stepCount).toBe(0);
    expect(emptyPlan.truncatedFromCount).toBe(0);
    expect(emptyPlan.steps).toEqual([]);
    expect(emptyPlan.reasons).toContain("empty_plan");
  });

  test("computes a deterministic canonical SHA-256 planDigest", () => {
    const input = {
      query: "who supplies the widget maker?",
      constraints: [
        constraint("?company", "supplies", "?maker"),
        constraint("?maker", "makes", "?widget"),
      ],
    };
    const first = buildDeterministicPactPlan(input);
    const second = buildDeterministicPactPlan(input);
    expect(first.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.planDigest).toBe(second.planDigest);

    const differentQuery = buildDeterministicPactPlan({
      ...input,
      query: "who makes the widget?",
    });
    expect(differentQuery.planDigest).not.toBe(first.planDigest);

    const reversedConstraints = buildDeterministicPactPlan({
      ...input,
      constraints: [...input.constraints].reverse(),
    });
    expect(reversedConstraints.planDigest).not.toBe(first.planDigest);
  });
});

describe("verifyOrderedChainBinding", () => {
  const twoStepPlan = buildDeterministicPactPlan({
    query: "who supplies the widget maker?",
    constraints: [
      constraint("?company", "supplies", "?maker"),
      constraint("?maker", "makes", "?widget"),
    ],
  });

  test("accepts an ordered chain whose shared variable binds consistently", () => {
    const result = verifyOrderedChainBinding(twoStepPlan, [
      binding("Acme", "supplies", "MakerCo", "e1"),
      binding("MakerCo", "makes", "Widget", "e2"),
    ]);
    expect(result.valid).toBe(true);
    expect(result.boundSteps).toBe(2);
    expect(result.reversedPredicateDetected).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  test("detects reversed predicates and rejects the binding", () => {
    const result = verifyOrderedChainBinding(twoStepPlan, [
      binding("MakerCo", "makes", "Widget", "e1"),
      binding("Acme", "supplies", "MakerCo", "e2"),
    ]);
    expect(result.valid).toBe(false);
    expect(result.reversedPredicateDetected).toBe(true);
    expect(result.boundSteps).toBe(0);
    expect(result.reasons).toContain("reversed_predicate_rejected");
  });

  test("distinguishes an unordered non-reversed predicate mismatch", () => {
    const result = verifyOrderedChainBinding(twoStepPlan, [
      binding("Acme", "supplies", "MakerCo", "e1"),
      binding("MakerCo", "owns", "Widget", "e2"),
    ]);
    expect(result.valid).toBe(false);
    expect(result.reversedPredicateDetected).toBe(false);
    expect(result.boundSteps).toBe(1);
    expect(result.reasons).toContain("predicate_mismatch");
  });

  test("rejects a broken shared-variable chain", () => {
    const result = verifyOrderedChainBinding(twoStepPlan, [
      binding("Acme", "supplies", "MakerCo", "e1"),
      binding("OtherCo", "makes", "Widget", "e2"),
    ]);
    expect(result.valid).toBe(false);
    expect(result.reversedPredicateDetected).toBe(false);
    expect(result.boundSteps).toBe(1);
    expect(result.reasons).toContain("chain_binding_mismatch");
  });

  test("requires binding count to equal step count", () => {
    const short = verifyOrderedChainBinding(twoStepPlan, [
      binding("Acme", "supplies", "MakerCo", "e1"),
    ]);
    expect(short.valid).toBe(false);
    expect(short.boundSteps).toBe(1);
    expect(short.reasons).toContain("binding_count_mismatch");

    const long = verifyOrderedChainBinding(twoStepPlan, [
      binding("Acme", "supplies", "MakerCo", "e1"),
      binding("MakerCo", "makes", "Widget", "e2"),
      binding("Widget", "ships_to", "City", "e3"),
    ]);
    expect(long.valid).toBe(false);
    expect(long.boundSteps).toBe(2);
    expect(long.reasons).toContain("binding_count_mismatch");
  });

  test("does not constrain adjacent bindings when plan variables differ", () => {
    const independentPlan = buildDeterministicPactPlan({
      query: "two unrelated facts",
      constraints: [
        constraint("?a", "r1", "?b"),
        constraint("?c", "r2", "?d"),
      ],
    });
    const result = verifyOrderedChainBinding(independentPlan, [
      binding("Alice", "r1", "Bob", "e1"),
      binding("Carol", "r2", "Dan", "e2"),
    ]);
    expect(result.valid).toBe(true);
    expect(result.boundSteps).toBe(2);
  });

  test("rejects bindings for an empty plan", () => {
    const emptyPlan = buildDeterministicPactPlan({
      query: "nothing",
      constraints: [],
    });
    const noBindings = verifyOrderedChainBinding(emptyPlan, []);
    expect(noBindings.valid).toBe(false);
    expect(noBindings.boundSteps).toBe(0);
    expect(noBindings.reasons).toContain("plan_invalid");
  });
});
