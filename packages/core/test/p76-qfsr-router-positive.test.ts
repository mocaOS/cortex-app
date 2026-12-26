/**
 * Wave 76 — QFSR router independent positive control.
 *
 * Frozen-contract assertions:
 *  - a sufficient single-item proof survives the smallest budget that can hold
 *    it, routing to answer with ok recall status and non-strict-empty output;
 *  - full and compact projected envelopes preserve the same semantics while
 *    toggling only the compact flag;
 *  - clarify (strictEmpty false) and abstain (strictEmpty true) remain
 *    distinct, and a two-sided conflict that fits the budget is preserved.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_QFSR_SCHEMA,
  projectQfsrEnvelope,
  routeQuestionConditionedSufficiency,
  type QfsrDecision,
  type QfsrPackedItem,
  type QfsrProjectedEnvelope,
} from "../src/p76-qfsr-router.ts";

const SCOPE_ID = "scope:p76-qfsr-positive";
const REFUND_QUERY = "What is the refund policy?";
const REFUND_ANSWER = "The refund policy allows fourteen days from approval.";

function makePackedItem(
  overrides: Partial<QfsrPackedItem> & Pick<QfsrPackedItem, "id">,
): QfsrPackedItem {
  return {
    scopeId: SCOPE_ID,
    text: REFUND_ANSWER,
    tokens: 1,
    standing: "approved_policy",
    verifiedQuote: REFUND_ANSWER,
    ...overrides,
  };
}

function routeSufficientProof(): QfsrDecision {
  const proof = makePackedItem({ id: "ev-refund-window-sufficient" });
  return routeQuestionConditionedSufficiency({
    query: REFUND_QUERY,
    packedItems: [proof],
    maxTokens: proof.tokens,
    requiredFacets: [],
    subjectBound: true,
    factSatisfied: true,
    countComplete: true,
    bitemporalApplicable: true,
    authorityStatus: "explicit_authority",
    clarification: null,
  });
}

function expectEnvelopeParity(
  decision: QfsrDecision,
  full: QfsrProjectedEnvelope,
  compact: QfsrProjectedEnvelope,
): void {
  expect(full.schema).toBe(P76_QFSR_SCHEMA);
  expect(compact.schema).toBe(P76_QFSR_SCHEMA);
  expect(full.compact).toBe(false);
  expect(compact.compact).toBe(true);

  expect(full.route).toBe(decision.route);
  expect(compact.route).toBe(decision.route);
  expect(full.status).toBe(decision.recallStatus);
  expect(compact.status).toBe(decision.recallStatus);
  expect(full.reason).toBe(decision.abstentionReason);
  expect(compact.reason).toBe(decision.abstentionReason);
  expect(full.strictEmpty).toBe(decision.strictEmpty);
  expect(compact.strictEmpty).toBe(decision.strictEmpty);
  expect(full.conflictPreserved).toBe(decision.conflictPreserved);
  expect(compact.conflictPreserved).toBe(decision.conflictPreserved);
  expect(full.missingFacets).toEqual(decision.missingFacets);
  expect(compact.missingFacets).toEqual(decision.missingFacets);

  expect(compact.route).toBe(full.route);
  expect(compact.status).toBe(full.status);
  expect(compact.reason).toBe(full.reason);
  expect(compact.strictEmpty).toBe(full.strictEmpty);
  expect(compact.clarificationNeeded).toEqual(full.clarificationNeeded);
  expect(compact.conflictPreserved).toBe(full.conflictPreserved);
  expect(compact.missingFacets).toEqual(full.missingFacets);
}

describe("p76-qfsr-router positive control", () => {
  test("a sufficient proof survives the smallest supported budget", () => {
    const proof = makePackedItem({ id: "ev-refund-window-sufficient" });
    const decision = routeSufficientProof();

    expect(decision.schema).toBe(P76_QFSR_SCHEMA);
    expect(decision.route).toBe("answer");
    expect(decision.recallStatus).toBe("ok");
    expect(decision.strictEmpty).toBe(false);
    expect(decision.abstentionReason).toBeNull();
    expect(decision.clarificationQuestion).toBeNull();
    expect(decision.clarificationOptions).toEqual([]);
    expect(decision.conflictPreserved).toBe(false);
    expect(decision.conflictUnderpacked).toBe(false);
    expect(decision.missingFacets).toEqual([]);
    expect(decision.proofTokenCost).toBeLessThanOrEqual(proof.tokens);
  });

  test("full and compact envelopes project the same answer decision", () => {
    const decision = routeSufficientProof();

    const full = projectQfsrEnvelope(decision, { compact: false });
    const compact = projectQfsrEnvelope(decision, { compact: true });

    expectEnvelopeParity(decision, full, compact);
    expect(full.route).toBe("answer");
    expect(full.status).toBe("ok");
    expect(full.strictEmpty).toBe(false);
    expect(full.clarificationNeeded).toBeNull();
    expect(full.conflictPreserved).toBe(false);
  });

  test("clarify is non-strict-empty while abstain is strict-empty", () => {
    const ambiguityOptions = [
      { branchId: "branch-personal", label: "Personal refund window" },
      { branchId: "branch-business", label: "Business refund window" },
    ];
    const clarify = routeQuestionConditionedSufficiency({
      query: REFUND_QUERY,
      packedItems: [makePackedItem({ id: "ev-ambiguous-refund-window", tokens: 3 })],
      maxTokens: 16,
      requiredFacets: [],
      subjectBound: true,
      factSatisfied: false,
      countComplete: true,
      bitemporalApplicable: true,
      authorityStatus: "explicit_authority",
      clarification: {
        question: "Which refund policy applies?",
        options: ambiguityOptions,
      },
    });

    expect(clarify.schema).toBe(P76_QFSR_SCHEMA);
    expect(clarify.route).toBe("clarify");
    expect(clarify.strictEmpty).toBe(false);
    expect(clarify.clarificationQuestion).toBe("Which refund policy applies?");
    expect(clarify.clarificationOptions).toEqual(ambiguityOptions);
    expect(clarify.conflictPreserved).toBe(false);

    const abstain = routeQuestionConditionedSufficiency({
      query: REFUND_QUERY,
      packedItems: [],
      maxTokens: 16,
      requiredFacets: [],
      subjectBound: true,
      factSatisfied: false,
      countComplete: false,
      bitemporalApplicable: false,
      authorityStatus: "missing_authority",
      clarification: null,
    });

    expect(abstain.schema).toBe(P76_QFSR_SCHEMA);
    expect(abstain.route).toBe("abstain");
    expect(abstain.recallStatus).toBe("nothing_known");
    expect(abstain.strictEmpty).toBe(true);
    expect(abstain.abstentionReason).not.toBeNull();
    expect(abstain.clarificationQuestion).toBeNull();
    expect(abstain.clarificationOptions).toEqual([]);
    expect(abstain.route).not.toBe(clarify.route);
    expect(abstain.strictEmpty).not.toBe(clarify.strictEmpty);

    const clarifyFull = projectQfsrEnvelope(clarify, { compact: false });
    const clarifyCompact = projectQfsrEnvelope(clarify, { compact: true });
    expectEnvelopeParity(clarify, clarifyFull, clarifyCompact);
    expect(clarifyFull.strictEmpty).toBe(false);
    expect(clarifyFull.clarificationNeeded).toEqual({
      question: "Which refund policy applies?",
      options: ambiguityOptions,
    });

    const abstainFull = projectQfsrEnvelope(abstain, { compact: false });
    const abstainCompact = projectQfsrEnvelope(abstain, { compact: true });
    expectEnvelopeParity(abstain, abstainFull, abstainCompact);
    expect(abstainFull.strictEmpty).toBe(true);
    expect(abstainFull.status).toBe("nothing_known");
    expect(abstainFull.clarificationNeeded).toBeNull();
  });

  test("a two-sided conflict that fits the budget is preserved", () => {
    const conflictItems: readonly QfsrPackedItem[] = [
      makePackedItem({
        id: "ev-refund-window-side-a",
        text: "The refund policy allows fourteen days from approval.",
        tokens: 2,
        conflictGroupId: "group-refund-window",
        conflictSide: "a",
        verifiedQuote: "The refund policy allows fourteen days from approval.",
      }),
      makePackedItem({
        id: "ev-refund-window-side-b",
        text: "The refund policy allows thirty days from approval.",
        tokens: 2,
        conflictGroupId: "group-refund-window",
        conflictSide: "b",
        verifiedQuote: "The refund policy allows thirty days from approval.",
      }),
    ];

    const decision = routeQuestionConditionedSufficiency({
      query: REFUND_QUERY,
      packedItems: conflictItems,
      totalConflictSidesInPool: 2,
      maxTokens: 64,
      requiredFacets: [],
      subjectBound: true,
      factSatisfied: true,
      countComplete: true,
      bitemporalApplicable: true,
      authorityStatus: "conflicting_authority",
      clarification: null,
    });

    expect(decision.schema).toBe(P76_QFSR_SCHEMA);
    expect(decision.route).toBe("conflict");
    expect(decision.recallStatus).toBe("ok");
    expect(decision.strictEmpty).toBe(false);
    expect(decision.conflictPreserved).toBe(true);
    expect(decision.conflictUnderpacked).toBe(false);

    const full = projectQfsrEnvelope(decision, { compact: false });
    const compact = projectQfsrEnvelope(decision, { compact: true });
    expectEnvelopeParity(decision, full, compact);
    expect(full.route).toBe("conflict");
    expect(full.conflictPreserved).toBe(true);
    expect(full.strictEmpty).toBe(false);
  });
});
