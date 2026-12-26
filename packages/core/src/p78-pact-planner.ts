/**
 * Deterministic bounded PACT query planner.
 *
 * Plans preserve the caller's ordered fact constraints, drop blank entries and
 * cap the effective step budget to at most four steps. The resulting plan is
 * sealed with a deterministic digest over its canonical query and steps.
 * Candidate edge bindings are accepted only when their predicate order and
 * variable chain match the planned sequence.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";

export const P78_PACT_PLANNER_SCHEMA = "cortex/p78-pact-planner@1" as const;

export interface OrderedFactConstraint {
  stepIndex: number;
  subjectVar: string;
  predicate: string;
  objectVar: string;
}

export interface PactQueryPlan {
  schema: typeof P78_PACT_PLANNER_SCHEMA;
  valid: boolean;
  stepCount: number;
  truncatedFromCount: number;
  steps: OrderedFactConstraint[];
  planDigest: string;
  reasons: string[];
}

export interface CandidateEdgeBinding {
  subject: string;
  predicate: string;
  object: string;
  evidenceId: string;
}

export interface ChainBindingVerification {
  valid: boolean;
  boundSteps: number;
  reversedPredicateDetected: boolean;
  reasons: string[];
}

const MIN_STEPS = 1;
const MAX_STEPS = 4;
const DEFAULT_MAX_STEPS = 4;

function isBlankField(value: unknown): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}

function clampMaxSteps(raw: number | undefined): number {
  const value = raw ?? DEFAULT_MAX_STEPS;
  if (!Number.isFinite(value)) return DEFAULT_MAX_STEPS;
  return Math.min(MAX_STEPS, Math.max(MIN_STEPS, Math.floor(value)));
}

function sameMultiset(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

export function buildDeterministicPactPlan(input: {
  query: string;
  constraints: readonly Omit<OrderedFactConstraint, "stepIndex">[];
  maxSteps?: number;
}): PactQueryPlan {
  const maxSteps = clampMaxSteps(input.maxSteps);
  const usable = input.constraints.filter(
    (constraint) =>
      !isBlankField(constraint.subjectVar) &&
      !isBlankField(constraint.predicate) &&
      !isBlankField(constraint.objectVar),
  );
  const steps: OrderedFactConstraint[] = usable
    .slice(0, maxSteps)
    .map((constraint, index) => ({
      stepIndex: index,
      subjectVar: constraint.subjectVar,
      predicate: constraint.predicate,
      objectVar: constraint.objectVar,
    }));
  const truncatedFromCount = Math.max(0, usable.length - steps.length);
  const reasons: string[] = [];
  if (steps.length === 0) reasons.push("empty_plan");
  if (truncatedFromCount > 0) reasons.push("constraints_truncated");
  const valid = steps.length >= 1 && steps.length <= MAX_STEPS;
  if (!valid && steps.length > MAX_STEPS) reasons.push("max_steps_exceeded");
  const planDigest = sha256Hex(
    canonicalize({
      query: input.query,
      steps,
    }),
  );
  return {
    schema: P78_PACT_PLANNER_SCHEMA,
    valid,
    stepCount: steps.length,
    truncatedFromCount,
    steps,
    planDigest,
    reasons,
  };
}

export function verifyOrderedChainBinding(
  plan: PactQueryPlan,
  bindings: readonly CandidateEdgeBinding[],
): ChainBindingVerification {
  const reasons: string[] = [];

  if (!plan.valid) reasons.push("plan_invalid");
  if (bindings.length !== plan.steps.length) reasons.push("binding_count_mismatch");

  const planPredicates = plan.steps.map((step) => step.predicate);
  const bindingPredicates = bindings.map((binding) => binding.predicate);
  const orderedEqual =
    planPredicates.length === bindingPredicates.length &&
    planPredicates.every(
      (predicate, index) => predicate === bindingPredicates[index],
    );
  const reversedPredicateDetected =
    sameMultiset(planPredicates, bindingPredicates) && !orderedEqual;
  if (reversedPredicateDetected) reasons.push("reversed_predicate_rejected");

  let boundSteps = 0;
  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index]!;
    const binding = bindings[index];
    if (!binding) {
      if (bindings.length !== plan.steps.length) reasons.push("missing_binding");
      break;
    }
    if (binding.predicate !== step.predicate) {
      reasons.push("predicate_mismatch");
      break;
    }
    if (index > 0) {
      const previousStep = plan.steps[index - 1]!;
      const previousBinding = bindings[index - 1]!;
      if (
        step.subjectVar === previousStep.objectVar &&
        binding.subject !== previousBinding.object
      ) {
        reasons.push("chain_binding_mismatch");
        break;
      }
    }
    boundSteps += 1;
  }

  const valid =
    plan.valid &&
    plan.steps.length >= 1 &&
    bindings.length === plan.steps.length &&
    boundSteps === plan.steps.length &&
    !reversedPredicateDetected;

  return {
    valid,
    boundSteps,
    reversedPredicateDetected,
    reasons,
  };
}
