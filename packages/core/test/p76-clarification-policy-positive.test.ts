/**
 * Independent positive control for the p76 clarification-policy contract.
 *
 * Verifies that two visible competing branches produce one focused
 * clarification question without leaking a hidden subject, and that a single
 * user reply resolves the exact requested branch and its evidence ids.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_CLARIFICATION_POLICY_SCHEMA,
  planFocusedClarification,
  resolveClarificationReply,
  type ClarificationCandidateBranch,
  type ClarificationDecision,
  type ClarificationResolution,
} from "../src/p76-clarification-policy.ts";

const HIDDEN_SUBJECT = "Project Meridian";

const visibleBranches: readonly ClarificationCandidateBranch[] = [
  {
    branchId: "branch-atlas",
    label: "Atlas launch",
    scopeId: "scope:team:atlas",
    evidenceIds: ["ev-atlas-1", "ev-atlas-2"],
    summary: "Atlas launches on 14 March.",
  },
  {
    branchId: "branch-beacon",
    label: "Beacon launch",
    scopeId: "scope:team:beacon",
    evidenceIds: ["ev-beacon-1"],
    summary: "Beacon launches on 21 April.",
  },
];

describe("p76 clarification policy positive control", () => {
  test("schema constant identifies the clarification policy contract", () => {
    expect(P76_CLARIFICATION_POLICY_SCHEMA).toBe("cortex/p76-clarification-policy@1");
  });

  test("two visible competing branches plan one focused question without leaking hidden subjects", () => {
    const decision: ClarificationDecision = planFocusedClarification({
      query: "When does the launch happen?",
      visibleBranches,
      hiddenSubjects: [HIDDEN_SUBJECT],
    });

    expect(decision.schema).toBe(P76_CLARIFICATION_POLICY_SCHEMA);
    expect(decision.route).toBe("clarify");
    expect(decision.reason).toBe("disambiguate_visible_branches");
    expect(decision.leakedHiddenSubject).toBe(false);
    expect(typeof decision.question).toBe("string");
    expect(decision.question?.trim().length).toBeGreaterThan(0);
    expect(decision.question).not.toContain(HIDDEN_SUBJECT);
    expect(decision.options).toHaveLength(2);

    const sortedOptions = [...decision.options].sort((left, right) =>
      left.branchId.localeCompare(right.branchId),
    );
    expect(sortedOptions).toEqual([
      { branchId: "branch-atlas", label: "Atlas launch" },
      { branchId: "branch-beacon", label: "Beacon launch" },
    ]);
  });

  test("one user reply resolves the exact branch and its evidence ids", () => {
    const decision: ClarificationDecision = planFocusedClarification({
      query: "When does the launch happen?",
      visibleBranches,
      hiddenSubjects: [HIDDEN_SUBJECT],
    });
    expect(decision.route).toBe("clarify");

    const resolution: ClarificationResolution = resolveClarificationReply(
      decision,
      visibleBranches,
      "Atlas launch",
    );

    expect(resolution.resolved).toBe(true);
    expect(resolution.branchId).toBe("branch-atlas");
    expect(resolution.evidenceIds).toEqual(["ev-atlas-1", "ev-atlas-2"]);
    expect(resolution.reason).toBe("resolved_single_reply");
  });
});
