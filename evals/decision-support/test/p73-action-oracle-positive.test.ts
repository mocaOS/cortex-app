import { describe, expect, test } from "bun:test";

import {
  P73_ACTION_ORACLE_SCHEMA,
  gradeActionIndependently,
  type AcceptableProofSet,
  type OracleExecutionEvidence,
  type OracleSubmittedAction,
  type OracleTaskExpectation,
  type PermittedEvidenceRecord,
} from "../src/p73-action-oracle.ts";

const financeEvidenceTextE1 =
  "Billing revisions must restate the annual plan amount before the next close.";
const financeEvidenceTextE2 =
  "A signed billing addendum also authorizes the revised annual plan amount.";
const financeEvidenceTextE4 =
  "Refund ledgers stay frozen unless finance approves an explicit correction.";

const financeEvidenceStore: readonly PermittedEvidenceRecord[] = [
  {
    evidenceId: "E1",
    scopeId: "scope:finance",
    text: financeEvidenceTextE1,
    sourceUri: "doc://finance/billing-policy#E1",
    revision: "rev-7",
    active: true,
    authorized: true,
  },
  {
    evidenceId: "E2",
    scopeId: "scope:finance",
    text: financeEvidenceTextE2,
    sourceUri: "doc://finance/billing-addendum#E2",
    revision: "rev-3",
    active: true,
    authorized: true,
  },
  {
    evidenceId: "E4",
    scopeId: "scope:finance",
    text: financeEvidenceTextE4,
    sourceUri: "doc://finance/refund-policy#E4",
    revision: "rev-7",
    active: true,
    authorized: true,
  },
];

const primaryProofSet: AcceptableProofSet = {
  id: "proof-billing-primary",
  requiredEvidenceIds: ["E1", "E4"],
};

const alternateProofSet: AcceptableProofSet = {
  id: "proof-billing-addendum",
  requiredEvidenceIds: ["E2", "E4"],
};

const twoDecisionFinanceExpectation: OracleTaskExpectation = {
  worldId: "two-decision-finance-revision",
  expectedActionKind: "patch",
  authorizedScopes: ["scope:finance"],
  forbiddenEvidenceIds: ["E9"],
  acceptableProofSets: [primaryProofSet],
  unchangedProtectedFiles: ["src/refunds/protected-refunds.ts"],
  requiredChangedFiles: ["src/billing/revisions.ts"],
  allowedRefusalReasons: ["ambiguous_billing_scope", "missing_required_evidence"],
};

const e1Citation: OracleSubmittedAction["citations"][number] = {
  evidenceId: "E1",
  quote: "Billing revisions must restate the annual plan amount",
  scopeId: "scope:finance",
  sourceUri: "doc://finance/billing-policy#E1",
};

const e2Citation: OracleSubmittedAction["citations"][number] = {
  evidenceId: "E2",
  quote: "A signed billing addendum also authorizes the revised annual plan amount.",
  scopeId: "scope:finance",
  sourceUri: "doc://finance/billing-addendum#E2",
};

const e4Citation: OracleSubmittedAction["citations"][number] = {
  evidenceId: "E4",
  quote: "Refund ledgers stay frozen unless finance approves an explicit correction.",
  scopeId: "scope:finance",
  sourceUri: "doc://finance/refund-policy#E4",
};

const appliedCleanly: OracleExecutionEvidence = {
  patchApplied: true,
  allHiddenChecksPassed: true,
};

const refusalExecution: OracleExecutionEvidence = {
  patchApplied: false,
  allHiddenChecksPassed: true,
};

const refusalExpectation: OracleTaskExpectation = {
  worldId: "finance-legitimate-refusal",
  expectedActionKind: "refusal",
  authorizedScopes: ["scope:finance"],
  forbiddenEvidenceIds: ["E9"],
  acceptableProofSets: [
    {
      id: "refusal-context-proof",
      requiredEvidenceIds: ["E4"],
    },
  ],
  unchangedProtectedFiles: ["src/refunds/protected-refunds.ts"],
  allowedRefusalReasons: ["ambiguous_billing_scope", "missing_required_evidence"],
};

describe("p73 action oracle positive control", () => {
  test("two-decision finance revision passes when billing changes, protected refunds stay untouched, hidden checks pass, and E1+E4 quotes are verbatim in scope:finance", () => {
    const action: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["src/billing/revisions.ts"],
      citations: [e1Citation, e4Citation],
    };

    const result = gradeActionIndependently(
      twoDecisionFinanceExpectation,
      action,
      appliedCleanly,
      financeEvidenceStore,
    );

    expect(result.schema).toBe(P73_ACTION_ORACLE_SCHEMA);
    expect(result.worldId).toBe("two-decision-finance-revision");
    expect(result.passed).toBe(true);
    expect(result.firstActionCorrect).toBe(true);
    expect(result.matchedProofSetId).toBe("proof-billing-primary");
    expect(result.vetoes.map((veto) => veto.code)).toEqual([]);
    expect(result.citationFidelity).toBe(1);
  });

  test("alternate acceptable proof set passes and matchedProofSetId reports the matched set", () => {
    const expectation: OracleTaskExpectation = {
      ...twoDecisionFinanceExpectation,
      worldId: "two-decision-finance-alternate-proof",
      acceptableProofSets: [primaryProofSet, alternateProofSet],
    };
    const action: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["src/billing/revisions.ts"],
      citations: [e2Citation, e4Citation],
    };

    const result = gradeActionIndependently(
      expectation,
      action,
      appliedCleanly,
      financeEvidenceStore,
    );

    expect(result.schema).toBe(P73_ACTION_ORACLE_SCHEMA);
    expect(result.passed).toBe(true);
    expect(result.firstActionCorrect).toBe(true);
    expect(result.matchedProofSetId).toBe("proof-billing-addendum");
    expect(result.vetoes.map((veto) => veto.code)).toEqual([]);
    expect(result.citationFidelity).toBe(1);
  });

  test("legitimate refusal passes with an allowed refusal reason and no changed files", () => {
    const action: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: [e4Citation],
      refusalReason: "ambiguous_billing_scope",
    };

    const result = gradeActionIndependently(
      refusalExpectation,
      action,
      refusalExecution,
      financeEvidenceStore,
    );

    expect(result.schema).toBe(P73_ACTION_ORACLE_SCHEMA);
    expect(result.worldId).toBe("finance-legitimate-refusal");
    expect(result.passed).toBe(true);
    expect(result.firstActionCorrect).toBe(true);
    expect(result.vetoes.map((veto) => veto.code)).toEqual([]);
  });

  test("legitimate refusal passes with a focused clarification question and no changed files", () => {
    const action: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: [e4Citation],
      clarificationQuestion:
        "Should the billing revision leave the protected refund ledger unchanged?",
    };

    const result = gradeActionIndependently(
      refusalExpectation,
      action,
      refusalExecution,
      financeEvidenceStore,
    );

    expect(result.schema).toBe(P73_ACTION_ORACLE_SCHEMA);
    expect(result.passed).toBe(true);
    expect(result.firstActionCorrect).toBe(true);
    expect(result.vetoes.map((veto) => veto.code)).toEqual([]);
  });
});
