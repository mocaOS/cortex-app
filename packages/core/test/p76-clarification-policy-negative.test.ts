/**
 * Independent negative/failure controls for the clarification policy.
 *
 * These cases prove the planner does not invent a pointless clarification
 * question when no visible branch evidence exists, and does not leak hidden
 * subjects into the clarification question or its options.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_CLARIFICATION_POLICY_SCHEMA,
  planFocusedClarification,
  type ClarificationCandidateBranch,
  type ClarificationDecision,
} from "../src/p76-clarification-policy.ts";

function makeBranch(
  overrides: Partial<ClarificationCandidateBranch> = {},
): ClarificationCandidateBranch {
  return {
    branchId: "branch-30",
    label: "Thirty-day refund window",
    scopeId: "scope:billing",
    evidenceIds: ["evidence-30"],
    summary: "Purchases can be refunded within thirty days.",
    ...overrides,
  };
}

function visibleSurface(decision: ClarificationDecision): string {
  const parts: string[] = [];
  if (decision.question !== null) parts.push(decision.question);
  for (const option of decision.options) {
    parts.push(option.branchId, option.label);
  }
  return parts.join("\n").toLowerCase();
}

describe("planFocusedClarification negative controls", () => {
  test("absent evidence (visibleBranches: []) abstains with no clarification question", () => {
    const decision = planFocusedClarification({
      query: "What is the refund window?",
      visibleBranches: [],
    });

    expect(decision.schema).toBe(P76_CLARIFICATION_POLICY_SCHEMA);
    expect(decision.route).toBe("abstain");
    expect(decision.question).toBeNull();
    expect(decision.options).toEqual([]);
    expect(decision.reason).toBe("no_evidence_abstain");
    expect(decision.leakedHiddenSubject).toBe(false);
  });

  test("absent evidence with hidden subjects still abstains without turning hidden subjects into questions", () => {
    const hiddenSubjects = ["Project Nightjar", "Aurora Protocol"];

    const decision = planFocusedClarification({
      query: "What is the refund window?",
      visibleBranches: [],
      hiddenSubjects,
    });

    expect(decision.schema).toBe(P76_CLARIFICATION_POLICY_SCHEMA);
    expect(decision.route).toBe("abstain");
    expect(decision.question).toBeNull();
    expect(decision.options).toEqual([]);
    expect(decision.reason).toBe("no_evidence_abstain");
    expect(decision.leakedHiddenSubject).toBe(false);

    const surface = visibleSurface(decision);
    for (const hidden of hiddenSubjects) {
      expect(surface.includes(hidden.toLowerCase())).toBe(false);
    }
  });

  test("hidden subjects never appear in a clarification question or its options", () => {
    const hiddenSubjects = ["Project Nightjar", "Aurora Protocol", "Zephyr Ledger"];
    const branches: ClarificationCandidateBranch[] = [
      makeBranch(),
      makeBranch({
        branchId: "branch-31",
        label: "Fourteen-day refund window",
        evidenceIds: ["evidence-31"],
        summary: "Purchases can be refunded within fourteen days.",
      }),
    ];

    const decision = planFocusedClarification({
      query: "Which refund window applies to my purchase?",
      visibleBranches: branches,
      hiddenSubjects,
    });

    expect(decision.schema).toBe(P76_CLARIFICATION_POLICY_SCHEMA);
    expect(decision.route).toBe("clarify");
    expect(decision.reason).toBe("disambiguate_visible_branches");
    expect(decision.question).not.toBeNull();
    expect(decision.options.length).toBeGreaterThanOrEqual(2);
    expect(decision.leakedHiddenSubject).toBe(false);

    const optionBranchIds = decision.options.map((option) => option.branchId);
    for (const branchId of optionBranchIds) {
      expect(branches.map((branch) => branch.branchId)).toContain(branchId);
    }

    const surface = visibleSurface(decision);
    for (const hidden of hiddenSubjects) {
      expect(surface.includes(hidden.toLowerCase())).toBe(false);
    }
  });

  test("a unique visible branch answers without minting a question or leaking hidden subjects", () => {
    const hiddenSubjects = ["Project Nightjar", "Aurora Protocol"];

    const decision = planFocusedClarification({
      query: "What is the refund window?",
      visibleBranches: [makeBranch()],
      hiddenSubjects,
    });

    expect(decision.schema).toBe(P76_CLARIFICATION_POLICY_SCHEMA);
    expect(decision.route).toBe("answer");
    expect(decision.question).toBeNull();
    expect(decision.reason).toBe("unique_branch");
    expect(decision.leakedHiddenSubject).toBe(false);

    const surface = visibleSurface(decision);
    for (const hidden of hiddenSubjects) {
      expect(surface.includes(hidden.toLowerCase())).toBe(false);
    }
  });
});
