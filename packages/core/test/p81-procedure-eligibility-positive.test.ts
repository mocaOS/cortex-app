/**
 * Wave 81 — procedure eligibility independent positive control.
 *
 * Frozen-contract assertions:
 *  - an independently supported procedure (independentSupportRoots: 2) whose
 *    scope, role, task kind, tool-schema digest and source-version prerequisites
 *    exactly match the current execution environment is eligible;
 *  - eligibility is reported against the frozen schema with no refusal reasons.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_ELIGIBILITY_SCHEMA,
  evaluateProcedureEligibility,
  type CurrentExecutionEnvironment,
  type EligibilityCheckResult,
  type ProcedureApplicabilityContract,
  type SourceVersionPrerequisite,
} from "../src/p81-procedure-eligibility.ts";

const sourceVersions: readonly SourceVersionPrerequisite[] = [
  { sourceId: "source-policy-alpha", revisionHash: "sha256:alpha-rev-1" },
  { sourceId: "source-policy-beta", revisionHash: "sha256:beta-rev-2" },
];

const contract: ProcedureApplicabilityContract = {
  procedureId: "procedure-p81-17-eligibility",
  scopeId: "team-scope-p81-17",
  requiredRole: "reviewer",
  taskKind: "eligibility-check",
  toolSchemaDigest: "sha256:tool-schema-p81-17",
  sourceVersions,
  independentSupportRoots: 2,
};

const environment: CurrentExecutionEnvironment = {
  scopeId: "team-scope-p81-17",
  role: "reviewer",
  taskKind: "eligibility-check",
  toolSchemaDigest: "sha256:tool-schema-p81-17",
  activeSourceVersions: {
    "source-policy-alpha": "sha256:alpha-rev-1",
    "source-policy-beta": "sha256:beta-rev-2",
  },
};

describe("p81 procedure eligibility — positive control", () => {
  test("matches an independently supported procedure to an exact environment", () => {
    const result: EligibilityCheckResult = evaluateProcedureEligibility(
      contract,
      environment,
    );

    expect(result).toEqual({
      schema: P81_ELIGIBILITY_SCHEMA,
      eligible: true,
      reasons: [],
    });
    expect(result.schema).toBe("cortex/p81-procedure-eligibility@1");
    expect(result.eligible).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.reasons).toHaveLength(0);
  });

  test("accepts a distinct exact match with its own identifiers and source pair", () => {
    const otherPrerequisites: readonly SourceVersionPrerequisite[] = [
      { sourceId: "source-runbook-7", revisionHash: "sha256:runbook-7-v4" },
      { sourceId: "source-policy-9", revisionHash: "sha256:policy-9-v1" },
    ];
    const otherContract: ProcedureApplicabilityContract = {
      procedureId: "procedure-p81-17-distinct",
      scopeId: "org-scope-p81-17",
      requiredRole: "operator",
      taskKind: "rollback",
      toolSchemaDigest: "sha256:tool-schema-p81-17-b",
      sourceVersions: otherPrerequisites,
      independentSupportRoots: 2,
    };
    const otherEnvironment: CurrentExecutionEnvironment = {
      scopeId: "org-scope-p81-17",
      role: "operator",
      taskKind: "rollback",
      toolSchemaDigest: "sha256:tool-schema-p81-17-b",
      activeSourceVersions: {
        "source-policy-9": "sha256:policy-9-v1",
        "source-runbook-7": "sha256:runbook-7-v4",
      },
    };

    const result: EligibilityCheckResult = evaluateProcedureEligibility(
      otherContract,
      otherEnvironment,
    );

    expect(result).toEqual({
      schema: P81_ELIGIBILITY_SCHEMA,
      eligible: true,
      reasons: [],
    });
  });
});
