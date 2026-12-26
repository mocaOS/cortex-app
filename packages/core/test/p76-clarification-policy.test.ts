import { describe, expect, test } from "bun:test";

import {
  P76_CLARIFICATION_POLICY_SCHEMA,
  planFocusedClarification,
  resolveClarificationReply,
  type ClarificationCandidateBranch,
  type ClarificationDecision,
} from "../src/p76-clarification-policy.ts";

function branch(
  branchId: string,
  label: string,
  overrides: Partial<ClarificationCandidateBranch> = {},
): ClarificationCandidateBranch {
  return {
    branchId,
    label,
    scopeId: "scope:clarification",
    evidenceIds: [`ev-${branchId}`],
    summary: `Summary for ${label}`,
    ...overrides,
  };
}

describe("p76 clarification policy proposal", () => {
  test("exports the schema constant", () => {
    expect(P76_CLARIFICATION_POLICY_SCHEMA).toBe(
      "cortex/p76-clarification-policy@1",
    );
  });

  test("abstains when no branch has evidence", () => {
    const decision = planFocusedClarification({
      query: "Which policy applies?",
      visibleBranches: [
        branch("b1", "Retention", { evidenceIds: [] }),
        branch("b2", "Deletion", { evidenceIds: ["  "] }),
      ],
    });

    expect(decision).toEqual({
      schema: P76_CLARIFICATION_POLICY_SCHEMA,
      route: "abstain",
      question: null,
      options: [],
      leakedHiddenSubject: false,
      reason: "no_evidence_abstain",
    });
  });

  test("answers directly for one visible branch", () => {
    const decision = planFocusedClarification({
      query: "Which policy applies?",
      visibleBranches: [branch("b1", "Retention")],
    });

    expect(decision.route).toBe("answer");
    expect(decision.reason).toBe("unique_branch");
    expect(decision.question).toBeNull();
    expect(decision.options).toEqual([]);
    expect(decision.leakedHiddenSubject).toBe(false);
  });

  test("asks one focused question naming visible labels in input order without a cap", () => {
    const decision = planFocusedClarification({
      query: "Which policy applies?",
      hiddenSubjects: ["Secret Subject"],
      visibleBranches: [
        branch("b5", "Epsilon"),
        branch("b2", "Beta"),
        branch("b4", "Delta"),
        branch("b1", "Alpha"),
        branch("b3", "Gamma"),
      ],
    });

    expect(decision.route).toBe("clarify");
    expect(decision.reason).toBe("disambiguate_visible_branches");
    expect(decision.options.map((option) => option.branchId)).toEqual([
      "b5",
      "b2",
      "b4",
      "b1",
      "b3",
    ]);
    expect(decision.options.map((option) => option.label)).toEqual([
      "Epsilon",
      "Beta",
      "Delta",
      "Alpha",
      "Gamma",
    ]);
    expect(decision.question).toBe(
      'Which did you mean: "Epsilon", "Beta", "Delta", "Alpha", "Gamma"?',
    );
    expect(decision.question!.split("?")).toHaveLength(2);
    expect(decision.leakedHiddenSubject).toBe(false);
  });

  test("filters branches whose label or summary mentions a hidden subject", () => {
    const decision = planFocusedClarification({
      query: "Which one?",
      hiddenSubjects: ["  secret subject  ", ""],
      visibleBranches: [
        branch("b1", "Retention"),
        branch("b2", "Visible", {
          summary: "Mentions the SECRET subject indirectly",
        }),
        branch("b3", "Secret Subject plan"),
      ],
    });

    expect(decision.route).toBe("answer");
    expect(decision.options).toEqual([]);
    expect(decision.leakedHiddenSubject).toBe(false);
    expect(JSON.stringify(decision).toLowerCase()).not.toContain(
      "secret subject",
    );
  });

  test("never leaks hidden subjects in question or options", () => {
    const decision = planFocusedClarification({
      query: "Which project?",
      hiddenSubjects: ["Orion"],
      visibleBranches: [
        branch("b1", "Budget"),
        branch("b2", "Timeline"),
        branch("b3", "Orion Notes"),
      ],
    });

    expect(decision.route).toBe("clarify");
    expect(decision.options).toHaveLength(2);
    expect(decision.question).toContain("Budget");
    expect(decision.question).toContain("Timeline");
    expect(decision.question?.toLowerCase()).not.toContain("orion");
    expect(decision.options.some((o) => o.label.toLowerCase().includes("orion"))).toBe(false);
    expect(decision.leakedHiddenSubject).toBe(false);
  });

  test("resolves a single reply by branchId, label, or 1-based index", () => {
    const branches = [
      branch("b1", "Retention", { evidenceIds: ["ev-1", "ev-2"] }),
      branch("b2", "Deletion", { evidenceIds: ["ev-3"] }),
    ];
    const decision = planFocusedClarification({
      query: "Which policy?",
      visibleBranches: branches,
    });

    expect(resolveClarificationReply(decision, branches, " B2 ")).toEqual({
      resolved: true,
      branchId: "b2",
      evidenceIds: ["ev-3"],
      reason: "resolved_single_reply",
    });
    expect(
      resolveClarificationReply(decision, branches, "retention"),
    ).toEqual({
      resolved: true,
      branchId: "b1",
      evidenceIds: ["ev-1", "ev-2"],
      reason: "resolved_single_reply",
    });
    expect(resolveClarificationReply(decision, branches, "1")).toEqual({
      resolved: true,
      branchId: "b1",
      evidenceIds: ["ev-1", "ev-2"],
      reason: "resolved_single_reply",
    });
    expect(resolveClarificationReply(decision, branches, "2")?.branchId).toBe(
      "b2",
    );
  });

  test("returns ambiguous_reply when multiple options match", () => {
    const branches = [
      branch("b1", "Shared label"),
      branch("b2", "Shared label"),
    ];
    const decision: ClarificationDecision = {
      schema: P76_CLARIFICATION_POLICY_SCHEMA,
      route: "clarify",
      question: "Which?",
      options: [
        { branchId: "b1", label: "Shared label" },
        { branchId: "b2", label: "Shared label" },
      ],
      leakedHiddenSubject: false,
      reason: "disambiguate_visible_branches",
    };

    expect(
      resolveClarificationReply(decision, branches, "shared label"),
    ).toEqual({
      resolved: false,
      branchId: null,
      evidenceIds: [],
      reason: "ambiguous_reply",
    });
  });

  test("requires a clarify route, non-empty question and at least two options", () => {
    const branches = [
      branch("b1", "Retention"),
      branch("b2", "Deletion"),
    ];
    const base: ClarificationDecision = {
      schema: P76_CLARIFICATION_POLICY_SCHEMA,
      route: "clarify",
      question: "Which policy?",
      options: [
        { branchId: "b1", label: "Retention" },
        { branchId: "b2", label: "Deletion" },
      ],
      leakedHiddenSubject: false,
      reason: "disambiguate_visible_branches",
    };
    expect(
      resolveClarificationReply({ ...base, question: "   " }, branches, "1")
        .reason,
    ).toBe("no_match");
    expect(
      resolveClarificationReply(
        { ...base, route: "answer", question: null },
        branches,
        "1",
      ).reason,
    ).toBe("no_match");
    expect(
      resolveClarificationReply(
        { ...base, options: [{ branchId: "b1", label: "Retention" }] },
        branches,
        "1",
      ).reason,
    ).toBe("no_match");
  });

  test("requires at least two characters for substring matches and collapses label whitespace", () => {
    const branches = [
      branch("b1", "Retention   policy"),
      branch("b2", "Deletion\u00a0window"),
    ];
    const decision = planFocusedClarification({
      query: "Which policy?",
      visibleBranches: branches,
    });
    expect(resolveClarificationReply(decision, branches, "r").reason).toBe(
      "no_match",
    );
    expect(
      resolveClarificationReply(decision, branches, "Retention policy").branchId,
    ).toBe("b1");
    expect(
      resolveClarificationReply(decision, branches, "Deletion window").branchId,
    ).toBe("b2");
  });

  test("returns no_match for unmatched or empty replies", () => {
    const branches = [
      branch("b1", "Retention"),
      branch("b2", "Deletion"),
    ];
    const decision = planFocusedClarification({
      query: "Which policy?",
      visibleBranches: branches,
    });

    for (const reply of ["unknown", "", "   ", "3"]) {
      expect(resolveClarificationReply(decision, branches, reply)).toEqual({
        resolved: false,
        branchId: null,
        evidenceIds: [],
        reason: "no_match",
      });
    }
  });
});
