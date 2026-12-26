/**
 * Independent negative/failure control for procedure eligibility.
 *
 * Only the frozen public symbols from `../src/p81-procedure-eligibility.ts`
 * are imported. A procedure that matches the current execution environment
 * is eligible; changing exactly one prerequisite must withhold guidance
 * (`eligible: false`) and report the corresponding reason:
 *
 *  1. role change -> `role_mismatch`
 *  2. tool schema change -> `tool_schema_mismatch`
 *  3. source revision drift -> `source_version_drift`
 *  4. fewer than 2 independent support roots -> `insufficient_independent_roots`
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

const baselineSources: readonly SourceVersionPrerequisite[] = [
  { sourceId: "source-runbook", revisionHash: "rev-a1" },
  { sourceId: "source-policy", revisionHash: "rev-b7" },
];

function makeContract(
  overrides: Partial<ProcedureApplicabilityContract> = {},
): ProcedureApplicabilityContract {
  return {
    procedureId: "proc-restart-worker",
    scopeId: "scope-ops",
    requiredRole: "operator",
    taskKind: "restart_worker",
    toolSchemaDigest: "tool-schema-v1",
    sourceVersions: baselineSources,
    independentSupportRoots: 2,
    ...overrides,
  };
}

function makeEnvironment(
  overrides: Partial<CurrentExecutionEnvironment> = {},
): CurrentExecutionEnvironment {
  return {
    scopeId: "scope-ops",
    role: "operator",
    taskKind: "restart_worker",
    toolSchemaDigest: "tool-schema-v1",
    activeSourceVersions: {
      "source-runbook": "rev-a1",
      "source-policy": "rev-b7",
    },
    ...overrides,
  };
}

function expectWithheld(result: EligibilityCheckResult, reason: string): void {
  expect(result.schema).toBe(P81_ELIGIBILITY_SCHEMA);
  expect(result.eligible).toBe(false);
  expect(Array.isArray(result.reasons)).toBe(true);
  expect(result.reasons).toContain(reason);
  expect(result.reasons.every((entry) => typeof entry === "string" && entry.length > 0)).toBe(
    true,
  );
}

describe("p81 procedure eligibility negative controls", () => {
  test("exports the frozen schema identifier", () => {
    expect(P81_ELIGIBILITY_SCHEMA).toBe("cortex/p81-procedure-eligibility@1");
  });

  test("baseline matching procedure and environment is eligible", () => {
    const result: EligibilityCheckResult = evaluateProcedureEligibility(
      makeContract(),
      makeEnvironment(),
    );

    expect(result.schema).toBe(P81_ELIGIBILITY_SCHEMA);
    expect(result.eligible).toBe(true);
    expect(Array.isArray(result.reasons)).toBe(true);
  });

  test("role change withholds guidance with role_mismatch", () => {
    const result = evaluateProcedureEligibility(
      makeContract({ requiredRole: "operator" }),
      makeEnvironment({ role: "reviewer" }),
    );

    expectWithheld(result, "role_mismatch");
  });

  test("tool schema change withholds guidance with tool_schema_mismatch", () => {
    const result = evaluateProcedureEligibility(
      makeContract({ toolSchemaDigest: "tool-schema-v1" }),
      makeEnvironment({ toolSchemaDigest: "tool-schema-v2" }),
    );

    expectWithheld(result, "tool_schema_mismatch");
  });

  test("source revision drift withholds guidance with source_version_drift", () => {
    const result = evaluateProcedureEligibility(
      makeContract({ sourceVersions: baselineSources }),
      makeEnvironment({
        activeSourceVersions: {
          "source-runbook": "rev-a1",
          "source-policy": "rev-b8",
        },
      }),
    );

    expectWithheld(result, "source_version_drift");
  });

  test("a single independent support root withholds guidance with insufficient_independent_roots", () => {
    const result = evaluateProcedureEligibility(
      makeContract({ independentSupportRoots: 1 }),
      makeEnvironment(),
    );

    expectWithheld(result, "insufficient_independent_roots");
  });

  test("zero independent support roots withholds guidance with insufficient_independent_roots", () => {
    const result = evaluateProcedureEligibility(
      makeContract({ independentSupportRoots: 0 }),
      makeEnvironment(),
    );

    expectWithheld(result, "insufficient_independent_roots");
  });
});
