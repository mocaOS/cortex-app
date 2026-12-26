/**
 * Question-conditioned facet sufficiency router: routing precedence, conflict
 * underpacking, missing facets, budget limits and envelope parity.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_QFSR_SCHEMA,
  projectQfsrEnvelope,
  routeQuestionConditionedSufficiency,
  type QfsrDecision,
  type QfsrPackedItem,
} from "../src/p76-qfsr-router.ts";

function item(
  id: string,
  overrides: Partial<QfsrPackedItem> = {},
): QfsrPackedItem {
  return {
    id,
    scopeId: "scope-core",
    text: `Packed evidence ${id} covers the requested property.`,
    tokens: 12,
    standing: "approved_policy",
    ...overrides,
  };
}

describe("routeQuestionConditionedSufficiency", () => {
  test("answers when packed evidence is sufficient and in budget", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "What is the renewal date?",
      packedItems: [
        item("a", { text: "The renewal date is 2026-03-01.", tokens: 10 }),
      ],
      maxTokens: 10,
    });

    expect(decision.schema).toBe(P76_QFSR_SCHEMA);
    expect(decision.route).toBe("answer");
    expect(decision.recallStatus).toBe("ok");
    expect(decision.abstentionReason).toBeNull();
    expect(decision.strictEmpty).toBe(false);
    expect(decision.clarificationQuestion).toBeNull();
    expect(decision.clarificationOptions).toEqual([]);
    expect(decision.conflictPreserved).toBe(false);
    expect(decision.conflictUnderpacked).toBe(false);
    expect(decision.missingFacets).toEqual([]);
    expect(decision.proofTokenCost).toBe(10);
  });

  test("sums proofTokenCost across all packed items", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Total?",
      packedItems: [item("a", { tokens: 7 }), item("b", { tokens: 5 })],
    });

    expect(decision.proofTokenCost).toBe(12);
    expect(decision.route).toBe("answer");
  });

  test("empty packed items route to strict-empty abstention", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Anything?",
      packedItems: [],
    });

    expect(decision.route).toBe("abstain");
    expect(decision.recallStatus).toBe("nothing_known");
    expect(decision.strictEmpty).toBe(true);
    expect(decision.abstentionReason).toBe("empty_evidence");
    expect(decision.proofTokenCost).toBe(0);
    expect(decision.conflictPreserved).toBe(false);
  });

  test("visible conflict sides route to conflict and preserve the conflict", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which side is approved?",
      packedItems: [
        item("a", { conflictGroupId: "g1", conflictSide: "pro" }),
        item("b", { conflictGroupId: "g1", conflictSide: "con" }),
      ],
    });

    expect(decision.route).toBe("conflict");
    expect(decision.recallStatus).toBe("ok");
    expect(decision.strictEmpty).toBe(false);
    expect(decision.conflictPreserved).toBe(true);
    expect(decision.conflictUnderpacked).toBe(false);
    expect(decision.abstentionReason).toBeNull();
  });

  test("conflicting authority routes to conflict when at least two items are visible", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "What does policy say?",
      packedItems: [item("a"), item("b")],
      authorityStatus: "conflicting_authority",
    });

    expect(decision.route).toBe("conflict");
    expect(decision.conflictPreserved).toBe(true);
    expect(decision.conflictUnderpacked).toBe(false);
    expect(decision.strictEmpty).toBe(false);
  });

  test("conflicting authority with a single visible item is underpacked and never both conflict flags", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "What does policy say?",
      packedItems: [item("a")],
      authorityStatus: "conflicting_authority",
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("conflict_underpacked");
    expect(decision.conflictUnderpacked).toBe(true);
    expect(decision.conflictPreserved).toBe(false);
  });

  test("a conflict group with one visible side is underpacked even when the pool total is omitted", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which side?",
      packedItems: [item("a", { conflictGroupId: "g1", conflictSide: "pro" })],
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("conflict_underpacked");
    expect(decision.conflictUnderpacked).toBe(true);
    expect(decision.conflictPreserved).toBe(false);
  });

  test("a conflict group id without any side is underpacked when the pool total is omitted", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which side?",
      packedItems: [item("a", { conflictGroupId: "g1" })],
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("conflict_underpacked");
    expect(decision.conflictUnderpacked).toBe(true);
    expect(decision.conflictPreserved).toBe(false);
  });

  test("negative maxTokens does not force an over-budget abstention", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Costly?",
      packedItems: [item("a", { tokens: 8 }), item("b", { tokens: 7 })],
      maxTokens: -5,
    });

    expect(decision.route).toBe("answer");
    expect(decision.proofTokenCost).toBe(15);
  });

  test("underpacked conflict abstains and never answers", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which side wins?",
      packedItems: [item("a", { conflictGroupId: "g1", conflictSide: "pro" })],
      totalConflictSidesInPool: 2,
    });

    expect(decision.route).toBe("abstain");
    expect(decision.recallStatus).toBe("nothing_known");
    expect(decision.strictEmpty).toBe(true);
    expect(decision.abstentionReason).toBe("conflict_underpacked");
    expect(decision.conflictUnderpacked).toBe(true);
    expect(decision.conflictPreserved).toBe(false);
    expect(decision.missingFacets).toContain("conflict_counter_side");
  });

  test("underpacked conflict takes precedence over clarification", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Ambiguous?",
      packedItems: [item("a", { conflictGroupId: "g1", conflictSide: "pro" })],
      totalConflictSidesInPool: 2,
      clarification: {
        question: "Which branch?",
        options: [
          { branchId: "b1", label: "Branch one" },
          { branchId: "b2", label: "Branch two" },
        ],
      },
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("conflict_underpacked");
    expect(decision.clarificationQuestion).toBeNull();
    expect(decision.clarificationOptions).toEqual([]);
  });

  test("empty packed items take precedence over underpacked conflict", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Empty?",
      packedItems: [],
      totalConflictSidesInPool: 2,
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("empty_evidence");
    expect(decision.conflictUnderpacked).toBe(true);
  });

  test("full conflict sides are not underpacked when pool matches", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which side?",
      packedItems: [
        item("a", { conflictGroupId: "g1", conflictSide: "pro" }),
        item("b", { conflictGroupId: "g1", conflictSide: "con" }),
      ],
      totalConflictSidesInPool: 2,
    });

    expect(decision.route).toBe("conflict");
    expect(decision.conflictUnderpacked).toBe(false);
  });

  test("clarification routes with ambiguity reason but is not strict-empty", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which one?",
      packedItems: [item("a")],
      clarification: {
        question: "Do you mean Alpha or Beta?",
        options: [
          { branchId: "alpha", label: "Alpha" },
          { branchId: "beta", label: "Beta" },
        ],
      },
    });

    expect(decision.route).toBe("clarify");
    expect(decision.recallStatus).toBe("nothing_known");
    expect(decision.strictEmpty).toBe(false);
    expect(decision.abstentionReason).toBe("ambiguous_query");
    expect(decision.clarificationQuestion).toBe("Do you mean Alpha or Beta?");
    expect(decision.clarificationOptions).toEqual([
      { branchId: "alpha", label: "Alpha" },
      { branchId: "beta", label: "Beta" },
    ]);
    expect(decision.conflictPreserved).toBe(false);
  });

  test("clarification with fewer than two options falls through", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which one?",
      packedItems: [item("a")],
      clarification: {
        question: "Only one?",
        options: [{ branchId: "only", label: "Only" }],
      },
    });

    expect(decision.route).toBe("answer");
    expect(decision.clarificationQuestion).toBeNull();
  });

  test("clarification takes precedence over missing facets", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which one?",
      packedItems: [item("a")],
      factSatisfied: false,
      clarification: {
        question: "Alpha or Beta?",
        options: [
          { branchId: "alpha", label: "Alpha" },
          { branchId: "beta", label: "Beta" },
        ],
      },
    });

    expect(decision.route).toBe("clarify");
    expect(decision.abstentionReason).toBe("ambiguous_query");
    expect(decision.missingFacets).toEqual(["requested_property"]);
  });

  test("missing required facet checks visible packed text case-insensitively", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "What is the effective date?",
      packedItems: [item("a", { text: "The Effective Date is 2026-01-01." })],
      requiredFacets: ["effective date", "renewal term"],
    });

    expect(decision.route).toBe("abstain");
    expect(decision.recallStatus).toBe("nothing_known");
    expect(decision.strictEmpty).toBe(true);
    expect(decision.abstentionReason).toBe("renewal term");
    expect(decision.missingFacets).toEqual(["renewal term"]);
  });

  test("explicit facet flags map to their facet names in order", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Complex query",
      packedItems: [item("a")],
      subjectBound: false,
      factSatisfied: false,
      countComplete: false,
      bitemporalApplicable: false,
      authorityStatus: "missing_authority",
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("subject_identity");
    expect(decision.missingFacets).toEqual([
      "subject_identity",
      "requested_property",
      "count_completeness",
      "bitemporal_validity",
      "authority_standing",
    ]);
  });

  test("required facet missing takes precedence over explicit flags", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Renewal?",
      packedItems: [item("a")],
      requiredFacets: ["renewal term"],
      factSatisfied: false,
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("renewal term");
    expect(decision.missingFacets).toEqual(["renewal term", "requested_property"]);
  });

  test("over-budget proof abstains with budget_insufficient when no facet is missing", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Costly?",
      packedItems: [item("a", { tokens: 8 }), item("b", { tokens: 7 })],
      maxTokens: 14,
    });

    expect(decision.route).toBe("abstain");
    expect(decision.recallStatus).toBe("nothing_known");
    expect(decision.strictEmpty).toBe(true);
    expect(decision.abstentionReason).toBe("budget_insufficient");
    expect(decision.proofTokenCost).toBe(15);
  });

  test("missing facet reason wins over budget_insufficient", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Costly?",
      packedItems: [item("a", { tokens: 20 })],
      maxTokens: 5,
      requiredFacets: ["effective date"],
    });

    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("effective date");
    expect(decision.missingFacets).toEqual(["effective date"]);
  });

  test("facet match can use packed items from any of several items", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Both facets?",
      packedItems: [
        item("a", { text: "The effective date is 2026-01-01." }),
        item("b", { text: "The renewal term is two years." }),
      ],
      requiredFacets: ["effective date", "renewal term"],
    });

    expect(decision.route).toBe("answer");
    expect(decision.missingFacets).toEqual([]);
  });
});

describe("projectQfsrEnvelope", () => {
  test("standard and compact projections carry identical decision fields", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Which one?",
      packedItems: [item("a", { tokens: 9 })],
      clarification: {
        question: "Alpha or Beta?",
        options: [
          { branchId: "alpha", label: "Alpha" },
          { branchId: "beta", label: "Beta" },
        ],
      },
    });
    const standard = projectQfsrEnvelope(decision);
    const compact = projectQfsrEnvelope(decision, { compact: true });

    expect(standard.schema).toBe(P76_QFSR_SCHEMA);
    expect(standard.compact).toBe(false);
    expect(compact.compact).toBe(true);
    expect({ ...standard, compact: false }).toEqual({ ...compact, compact: false });
    expect(standard.route).toBe("clarify");
    expect(standard.status).toBe("nothing_known");
    expect(standard.reason).toBe("ambiguous_query");
    expect(standard.strictEmpty).toBe(false);
    expect(standard.clarificationNeeded).toEqual({
      question: "Alpha or Beta?",
      options: [
        { branchId: "alpha", label: "Alpha" },
        { branchId: "beta", label: "Beta" },
      ],
    });
    expect(standard.conflictPreserved).toBe(false);
    expect(standard.missingFacets).toEqual([]);
  });

  test("conflict projection preserves conflict flag and null clarification", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Conflict?",
      packedItems: [
        item("a", { conflictGroupId: "g1", conflictSide: "pro" }),
        item("b", { conflictGroupId: "g1", conflictSide: "con" }),
      ],
    });
    const standard = projectQfsrEnvelope(decision);
    const compact = projectQfsrEnvelope(decision, { compact: true });

    expect(standard.route).toBe("conflict");
    expect(standard.status).toBe("ok");
    expect(standard.reason).toBeNull();
    expect(standard.strictEmpty).toBe(false);
    expect(standard.clarificationNeeded).toBeNull();
    expect(standard.conflictPreserved).toBe(true);
    expect(compact).toEqual({ ...standard, compact: true });
  });

  test("abstention projection keeps missing facets in both envelopes", () => {
    const decision = routeQuestionConditionedSufficiency({
      query: "Missing?",
      packedItems: [item("a")],
      subjectBound: false,
    });
    const standard = projectQfsrEnvelope(decision);
    const compact = projectQfsrEnvelope(decision, { compact: true });

    expect(standard.route).toBe("abstain");
    expect(standard.status).toBe("nothing_known");
    expect(standard.reason).toBe("subject_identity");
    expect(standard.strictEmpty).toBe(true);
    expect(standard.missingFacets).toEqual(["subject_identity"]);
    expect(compact.missingFacets).toEqual(["subject_identity"]);
    expect(compact.route).toBe(standard.route);
    expect(compact.status).toBe(standard.status);
    expect(compact.reason).toBe(standard.reason);
    expect(compact.strictEmpty).toBe(standard.strictEmpty);
    expect(compact.clarificationNeeded).toBe(standard.clarificationNeeded);
    expect(compact.conflictPreserved).toBe(standard.conflictPreserved);
  });

  test("projection does not alias decision arrays", () => {
    const decision: QfsrDecision = {
      ...routeQuestionConditionedSufficiency({
        query: "Q",
        packedItems: [item("a")],
        requiredFacets: ["missing facet"],
      }),
    };
    const envelope = projectQfsrEnvelope(decision);
    envelope.missingFacets.push("mutated");
    expect(decision.missingFacets).toEqual(["missing facet"]);
  });

  test("non-clarify routes never emit clarificationNeeded even with a question", () => {
    const decision: QfsrDecision = {
      ...routeQuestionConditionedSufficiency({
        query: "Q",
        packedItems: [item("a")],
      }),
      clarificationQuestion: "Which one?",
      clarificationOptions: [{ branchId: "x", label: "X" }],
    };
    expect(projectQfsrEnvelope(decision).clarificationNeeded).toBeNull();
  });

  test("clarify with a blank question emits null clarificationNeeded", () => {
    const decision: QfsrDecision = {
      ...routeQuestionConditionedSufficiency({
        query: "Q",
        packedItems: [item("a")],
      }),
      route: "clarify",
      recallStatus: "nothing_known",
      abstentionReason: "ambiguous_query",
      strictEmpty: false,
      clarificationQuestion: "   ",
      clarificationOptions: [
        { branchId: "x", label: "X" },
        { branchId: "y", label: "Y" },
      ],
    };
    expect(projectQfsrEnvelope(decision).clarificationNeeded).toBeNull();
  });

  test("clarificationNeeded is null when clarification data is absent", () => {
    const decision: QfsrDecision = {
      ...routeQuestionConditionedSufficiency({
        query: "Q",
        packedItems: [item("a")],
      }),
      clarificationQuestion: null,
      clarificationOptions: [{ branchId: "x", label: "X" }],
    };
    expect(projectQfsrEnvelope(decision).clarificationNeeded).toBeNull();
  });
});
