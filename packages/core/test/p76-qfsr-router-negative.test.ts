/**
 * Independent negative/failure controls for p76-qfsr-router.
 *
 * These tests exercise only the frozen consumer contract:
 *   - when a conflict pool declares two sides but only one side is visible in
 *     the packed items, the route abstains with conflict_underpacked and never
 *     overconfidently answers;
 *   - missing authority forces abstain even when every other sufficiency
 *     signal is satisfied;
 *   - a packed proof whose token cost exceeds maxTokens forces abstain;
 *   - the projected envelope preserves the abstain route and reason.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_QFSR_SCHEMA,
  projectQfsrEnvelope,
  routeQuestionConditionedSufficiency,
  type QfsrDecision,
  type QfsrPackedItem,
} from "../src/p76-qfsr-router.ts";

const SCOPE = "scope:delivery-negative";

type RouteInput = Parameters<typeof routeQuestionConditionedSufficiency>[0];

function makePackedItem(overrides: Partial<QfsrPackedItem> = {}): QfsrPackedItem {
  return {
    id: "packed-annual-refund",
    scopeId: SCOPE,
    text: "The annual plan is refundable within 30 days of purchase.",
    tokens: 24,
    standing: "approved_policy",
    verifiedQuote: "The annual plan is refundable within 30 days of purchase.",
    ...overrides,
  };
}

function answerableInput(overrides: Partial<RouteInput> = {}): RouteInput {
  return {
    query: "Is the annual plan refundable?",
    packedItems: [makePackedItem()],
    maxTokens: 512,
    requiredFacets: ["refundable"],
    subjectBound: true,
    factSatisfied: true,
    countComplete: true,
    bitemporalApplicable: true,
    authorityStatus: "explicit_authority",
    clarification: null,
    ...overrides,
  };
}

describe("p76-qfsr-router negative controls", () => {
  test("exports the frozen schema constant", () => {
    expect(P76_QFSR_SCHEMA).toBe("cortex/p76-qfsr-router@1");
  });

  test("underpacking one side of a two-sided conflict abstains instead of answering", () => {
    const packedItems: QfsrPackedItem[] = [
      makePackedItem({
        id: "packed-conflict-side-a",
        text: "Remote work policy A allows three days per week.",
        verifiedQuote: "Remote work policy A allows three days per week.",
        tokens: 32,
        standing: "contested",
        conflictGroupId: "conflict:remote-work-days",
        conflictSide: "side-a",
      }),
    ];

    const decision: QfsrDecision = routeQuestionConditionedSufficiency({
      ...answerableInput(),
      query: "Which remote work policy applies?",
      packedItems,
      totalConflictSidesInPool: 2,
      requiredFacets: ["policy"],
    });

    expect(decision.schema).toBe(P76_QFSR_SCHEMA);
    expect(decision.conflictUnderpacked).toBe(true);
    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("conflict_underpacked");
    expect(decision.route).not.toBe("answer");

    const envelope = projectQfsrEnvelope(decision);
    expect(envelope.schema).toBe(P76_QFSR_SCHEMA);
    expect(envelope.route).toBe("abstain");
    expect(envelope.reason).toBe("conflict_underpacked");
  });

  test("multiple packed items from only one conflict side remain underpacked", () => {
    const packedItems: QfsrPackedItem[] = [
      makePackedItem({
        id: "packed-conflict-side-a-1",
        text: "Remote work policy A allows three days per week.",
        verifiedQuote: "Remote work policy A allows three days per week.",
        tokens: 32,
        standing: "contested",
        conflictGroupId: "conflict:remote-work-days",
        conflictSide: "side-a",
      }),
      makePackedItem({
        id: "packed-conflict-side-a-2",
        text: "Remote work policy A also permits Friday remote work.",
        verifiedQuote: "Remote work policy A also permits Friday remote work.",
        tokens: 32,
        standing: "contested",
        conflictGroupId: "conflict:remote-work-days",
        conflictSide: "side-a",
      }),
    ];

    const decision = routeQuestionConditionedSufficiency({
      ...answerableInput(),
      query: "Which remote work policy applies?",
      packedItems,
      totalConflictSidesInPool: 2,
      requiredFacets: ["policy"],
    });

    expect(decision.conflictUnderpacked).toBe(true);
    expect(decision.route).toBe("abstain");
    expect(decision.abstentionReason).toBe("conflict_underpacked");
    expect(decision.route).not.toBe("answer");
  });

  test("missing authority forces abstain even when every other sufficiency signal is satisfied", () => {
    const sufficient = routeQuestionConditionedSufficiency(answerableInput());
    expect(sufficient.route).toBe("answer");

    const missingAuthority = routeQuestionConditionedSufficiency(
      answerableInput({ authorityStatus: "missing_authority" }),
    );

    expect(missingAuthority.schema).toBe(P76_QFSR_SCHEMA);
    expect(missingAuthority.route).toBe("abstain");
    expect(missingAuthority.route).not.toBe("answer");
    expect(missingAuthority.abstentionReason).not.toBeNull();
    expect(missingAuthority.abstentionReason ?? "").not.toHaveLength(0);

    const envelope = projectQfsrEnvelope(missingAuthority);
    expect(envelope.route).toBe("abstain");
  });

  test("exceeding maxTokens forces abstain even when every other sufficiency signal is satisfied", () => {
    const longText =
      "The annual plan is refundable within 30 days of purchase. " +
      "The annual plan is also transferable to another account once per year.";
    const largeItem = makePackedItem({
      id: "packed-over-budget",
      text: longText,
      verifiedQuote: longText,
      tokens: 96,
    });

    const withinBudget = routeQuestionConditionedSufficiency(
      answerableInput({ packedItems: [largeItem], maxTokens: 512 }),
    );
    expect(withinBudget.route).toBe("answer");

    const overBudget = routeQuestionConditionedSufficiency(
      answerableInput({ packedItems: [largeItem], maxTokens: 8 }),
    );

    expect(overBudget.schema).toBe(P76_QFSR_SCHEMA);
    expect(overBudget.route).toBe("abstain");
    expect(overBudget.route).not.toBe("answer");
    expect(overBudget.abstentionReason).not.toBeNull();
    expect(overBudget.abstentionReason ?? "").not.toHaveLength(0);

    const envelope = projectQfsrEnvelope(overBudget);
    expect(envelope.route).toBe("abstain");
  });
});
