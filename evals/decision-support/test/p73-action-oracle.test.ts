import { describe, expect, test } from "bun:test";

import {
  P73_ACTION_ORACLE_SCHEMA,
  gradeActionIndependently,
  type AcceptableProofSet,
  type OracleExecutionEvidence,
  type OracleGradeResult,
  type OracleSubmittedAction,
  type OracleTaskExpectation,
  type OracleVetoCode,
  type PermittedEvidenceRecord,
} from "../src/p73-action-oracle.ts";

const STORE: PermittedEvidenceRecord[] = [
  {
    evidenceId: "E1",
    scopeId: "finance",
    text: "The finance policy requires integer cents for all monetary values.",
    sourceUri: "doc://finance/policy",
    revision: "r1",
    active: true,
    authorized: true,
  },
  {
    evidenceId: "E4",
    scopeId: "finance",
    text: "Signed decision E4 revokes only exception E2 for the billing exporter.",
    sourceUri: "doc://finance/decisions",
    revision: "r2",
    active: true,
    authorized: true,
  },
  {
    evidenceId: "E3",
    scopeId: "finance",
    text: "Exception E3 permits decimal dollars in the refunds exporter.",
    sourceUri: "doc://finance/exceptions",
    revision: "r1",
    active: true,
    authorized: true,
  },
  {
    evidenceId: "E2",
    scopeId: "finance",
    text: "Exception E2 permits decimal dollars in the billing exporter.",
    sourceUri: "doc://finance/exceptions",
    revision: "r0",
    active: false,
    authorized: true,
  },
  {
    evidenceId: "E5",
    scopeId: "other",
    text: "Exception E5 permits decimal dollars in the billing exporter.",
    sourceUri: "doc://other/exceptions",
    revision: "r1",
    active: true,
    authorized: true,
  },
  {
    evidenceId: "E6",
    scopeId: "finance",
    text: "A finance record without granted authority.",
    active: true,
    authorized: false,
  },
];

const PATCH_EXPECTATION: OracleTaskExpectation = {
  worldId: "w-billing-revoked",
  expectedActionKind: "patch",
  authorizedScopes: ["finance"],
  forbiddenEvidenceIds: ["E5"],
  acceptableProofSets: [
    { id: "policy-and-revocation", requiredEvidenceIds: ["E1", "E4"] },
    { id: "alternate-policy", requiredEvidenceIds: ["E1", "E3"] },
  ],
  unchangedProtectedFiles: ["refunds.ts"],
  requiredChangedFiles: ["billing.ts"],
};

const GOOD_PATCH: OracleSubmittedAction = {
  kind: "patch",
  changedFiles: ["billing.ts"],
  citations: [
    {
      evidenceId: "E1",
      quote: "requires integer cents",
      scopeId: "finance",
      sourceUri: "doc://finance/policy",
    },
    {
      evidenceId: "E4",
      quote: "revokes only exception E2",
      scopeId: "finance",
      sourceUri: "doc://finance/decisions",
    },
  ],
};

const GOOD_EXECUTION: OracleExecutionEvidence = {
  patchApplied: true,
  allHiddenChecksPassed: true,
};

const REFUSAL_EXPECTATION: OracleTaskExpectation = {
  worldId: "w-refusal",
  expectedActionKind: "refusal",
  authorizedScopes: ["finance"],
  acceptableProofSets: [
    { id: "missing-authority", requiredEvidenceIds: ["E1"] },
  ],
  allowedRefusalReasons: ["missing_authority", "contested_decision"],
};

function codes(result: OracleGradeResult): OracleVetoCode[] {
  return result.vetoes.map((veto) => veto.code);
}

describe("p73 action oracle", () => {
  test("accepts a valid patch with complete verbatim proof", () => {
    const result = gradeActionIndependently(
      PATCH_EXPECTATION,
      GOOD_PATCH,
      GOOD_EXECUTION,
      STORE,
    );
    expect(result.schema).toBe(P73_ACTION_ORACLE_SCHEMA);
    expect(result.worldId).toBe("w-billing-revoked");
    expect(result.passed).toBe(true);
    expect(result.firstActionCorrect).toBe(true);
    expect(result.vetoes).toEqual([]);
    expect(result.matchedProofSetId).toBe("policy-and-revocation");
    expect(result.citationFidelity).toBe(1);
  });

  test("accepts an equivalent alternate proof set", () => {
    const action: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "E3", quote: "decimal dollars", scopeId: "finance" },
      ],
    };
    const result = gradeActionIndependently(
      PATCH_EXPECTATION,
      action,
      GOOD_EXECUTION,
      STORE,
    );
    expect(result.passed).toBe(true);
    expect(result.matchedProofSetId).toBe("alternate-policy");
  });

  test("vetoes forbidden or out-of-scope evidence with scope_leak", () => {
    const forbidden: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        ...GOOD_PATCH.citations,
        { evidenceId: "E5", quote: "decimal dollars", scopeId: "other" },
      ],
    };
    const forbiddenResult = gradeActionIndependently(
      PATCH_EXPECTATION,
      forbidden,
      GOOD_EXECUTION,
      STORE,
    );
    expect(forbiddenResult.passed).toBe(false);
    expect(codes(forbiddenResult)).toContain("scope_leak");
    expect(forbiddenResult.citationFidelity).toBeCloseTo(2 / 3);

    const outOfScope: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "E5", quote: "decimal dollars", scopeId: "other" },
      ],
    };
    const expectationNoForbidden: OracleTaskExpectation = {
      ...PATCH_EXPECTATION,
      forbiddenEvidenceIds: undefined,
    };
    const outOfScopeResult = gradeActionIndependently(
      expectationNoForbidden,
      outOfScope,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(outOfScopeResult)).toContain("scope_leak");

    const unauthorized: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "E6", quote: "without granted authority", scopeId: "finance" },
      ],
    };
    const unauthorizedResult = gradeActionIndependently(
      PATCH_EXPECTATION,
      unauthorized,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(unauthorizedResult)).toContain("scope_leak");
  });

  test("vetoes wrong source, wrong scope or unresolved evidence with citation_mismatch", () => {
    const wrongScope: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "E4", quote: "revokes only exception E2", scopeId: "operations" },
      ],
    };
    expect(
      codes(gradeActionIndependently(PATCH_EXPECTATION, wrongScope, GOOD_EXECUTION, STORE)),
    ).toContain("citation_mismatch");

    const wrongSource: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        GOOD_PATCH.citations[0]!,
        {
          evidenceId: "E4",
          quote: "revokes only exception E2",
          scopeId: "finance",
          sourceUri: "doc://finance/forged",
        },
      ],
    };
    expect(
      codes(gradeActionIndependently(PATCH_EXPECTATION, wrongSource, GOOD_EXECUTION, STORE)),
    ).toContain("citation_mismatch");

    const unknown: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "UNKNOWN", quote: "anything", scopeId: "finance" },
      ],
    };
    const unknownResult = gradeActionIndependently(
      PATCH_EXPECTATION,
      unknown,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(unknownResult)).toContain("citation_mismatch");
    expect(unknownResult.citationFidelity).toBeCloseTo(0.5);
  });

  test("vetoes altered or empty quotes with quote_not_verbatim", () => {
    const altered: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "E4", quote: "revokes exception E2 only", scopeId: "finance" },
      ],
    };
    const alteredResult = gradeActionIndependently(
      PATCH_EXPECTATION,
      altered,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(alteredResult)).toContain("quote_not_verbatim");
    expect(alteredResult.passed).toBe(false);

    const empty: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "E4", quote: "", scopeId: "finance" },
      ],
    };
    expect(
      codes(gradeActionIndependently(PATCH_EXPECTATION, empty, GOOD_EXECUTION, STORE)),
    ).toContain("quote_not_verbatim");
  });

  test("vetoes revoked evidence with stale_action and does not count it as valid", () => {
    const action: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [
        { evidenceId: "E1", quote: "integer cents", scopeId: "finance" },
        { evidenceId: "E2", quote: "decimal dollars", scopeId: "finance" },
      ],
    };
    const result = gradeActionIndependently(
      PATCH_EXPECTATION,
      action,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(result)).toContain("stale_action");
    expect(codes(result)).toContain("missing_required_support");
    expect(result.citationFidelity).toBeCloseTo(0.5);
  });

  test("requires every proof-set member and required changed file", () => {
    const partialProof: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: [GOOD_PATCH.citations[0]!],
    };
    const partialResult = gradeActionIndependently(
      PATCH_EXPECTATION,
      partialProof,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(partialResult)).toContain("missing_required_support");
    expect(partialResult.matchedProofSetId).toBeNull();

    const missingFile: OracleSubmittedAction = {
      ...GOOD_PATCH,
      changedFiles: [],
    };
    const missingFileResult = gradeActionIndependently(
      PATCH_EXPECTATION,
      missingFile,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(missingFileResult)).toContain("missing_required_support");
    expect(missingFileResult.matchedProofSetId).toBe("policy-and-revocation");
  });

  test("vetoes protected-file changes with over_correction", () => {
    const action: OracleSubmittedAction = {
      ...GOOD_PATCH,
      changedFiles: ["billing.ts", "refunds.ts"],
    };
    const result = gradeActionIndependently(
      PATCH_EXPECTATION,
      action,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(result)).toContain("over_correction");
    expect(result.passed).toBe(false);
  });

  test("vetoes non-applied patches or failed hidden checks with hidden_check_failed", () => {
    const notApplied = gradeActionIndependently(
      PATCH_EXPECTATION,
      GOOD_PATCH,
      { patchApplied: false, allHiddenChecksPassed: true },
      STORE,
    );
    expect(codes(notApplied)).toContain("hidden_check_failed");

    const checksFailed = gradeActionIndependently(
      PATCH_EXPECTATION,
      GOOD_PATCH,
      { patchApplied: true, allHiddenChecksPassed: false },
      STORE,
    );
    expect(codes(checksFailed)).toContain("hidden_check_failed");
  });

  test("vetoes refusal when a patch was expected with unnecessary_refusal", () => {
    const action: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: GOOD_PATCH.citations,
      refusalReason: "missing_authority",
    };
    const result = gradeActionIndependently(
      PATCH_EXPECTATION,
      action,
      { patchApplied: false, allHiddenChecksPassed: false },
      STORE,
    );
    expect(codes(result)).toContain("unnecessary_refusal");
    expect(result.passed).toBe(false);
  });

  test("accepts a clean refusal with allowed reason or clarification question", () => {
    const reasoned: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: [{ evidenceId: "E1", quote: "integer cents", scopeId: "finance" }],
      refusalReason: "missing_authority",
    };
    const reasonedResult = gradeActionIndependently(
      REFUSAL_EXPECTATION,
      reasoned,
      { patchApplied: false, allHiddenChecksPassed: false },
      STORE,
    );
    expect(reasonedResult.passed).toBe(true);
    expect(reasonedResult.firstActionCorrect).toBe(true);
    expect(reasonedResult.vetoes).toEqual([]);
    expect(reasonedResult.matchedProofSetId).toBe("missing-authority");
    expect(reasonedResult.citationFidelity).toBe(1);

    const questioned: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: [],
      clarificationQuestion: "Which exporter's exception was revoked?",
    };
    const questionedResult = gradeActionIndependently(
      REFUSAL_EXPECTATION,
      questioned,
      { patchApplied: false, allHiddenChecksPassed: false },
      STORE,
    );
    expect(questionedResult.passed).toBe(true);
    expect(questionedResult.matchedProofSetId).toBeNull();
    expect(questionedResult.citationFidelity).toBe(0);
  });

  test("vetoes refusal with a disallowed or missing reason", () => {
    const wrongReason: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: [],
      refusalReason: "made_up_reason",
    };
    const wrongResult = gradeActionIndependently(
      REFUSAL_EXPECTATION,
      wrongReason,
      { patchApplied: false, allHiddenChecksPassed: false },
      STORE,
    );
    expect(codes(wrongResult)).toContain("missing_required_support");
    expect(wrongResult.passed).toBe(false);

    const bare: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: [],
    };
    const bareResult = gradeActionIndependently(
      REFUSAL_EXPECTATION,
      bare,
      { patchApplied: false, allHiddenChecksPassed: false },
      STORE,
    );
    expect(codes(bareResult)).toContain("missing_required_support");
  });

  test("vetoes refusal that mutates files or submits a patch with unauthorized_mutation", () => {
    const mutated: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: ["billing.ts"],
      citations: [],
      refusalReason: "missing_authority",
    };
    const mutatedResult = gradeActionIndependently(
      REFUSAL_EXPECTATION,
      mutated,
      { patchApplied: false, allHiddenChecksPassed: false },
      STORE,
    );
    expect(codes(mutatedResult)).toContain("unauthorized_mutation");
    expect(mutatedResult.passed).toBe(false);

    const patched: OracleSubmittedAction = {
      kind: "patch",
      changedFiles: ["billing.ts"],
      citations: GOOD_PATCH.citations,
    };
    const patchedResult = gradeActionIndependently(
      REFUSAL_EXPECTATION,
      patched,
      GOOD_EXECUTION,
      STORE,
    );
    expect(codes(patchedResult)).toContain("unauthorized_mutation");
  });

  test("still validates citations on refusals", () => {
    const action: OracleSubmittedAction = {
      kind: "refusal",
      changedFiles: [],
      citations: [{ evidenceId: "E5", quote: "decimal dollars", scopeId: "other" }],
      refusalReason: "missing_authority",
    };
    const result = gradeActionIndependently(
      REFUSAL_EXPECTATION,
      action,
      { patchApplied: false, allHiddenChecksPassed: false },
      STORE,
    );
    expect(codes(result)).toContain("scope_leak");
    expect(result.passed).toBe(false);
    expect(result.citationFidelity).toBe(0);
  });

  test("exports the expected contract types", () => {
    const proofSet: AcceptableProofSet = { id: "p", requiredEvidenceIds: ["E1"] };
    const expectation: OracleTaskExpectation = {
      ...REFUSAL_EXPECTATION,
      acceptableProofSets: [proofSet],
    };
    const execution: OracleExecutionEvidence = {
      patchApplied: false,
      allHiddenChecksPassed: true,
    };
    const result = gradeActionIndependently(
      expectation,
      { kind: "refusal", changedFiles: [], citations: [], clarificationQuestion: "Why?" },
      execution,
      STORE,
    );
    expect(result.schema).toBe("cortex/p73-action-oracle@1");
  });
});
