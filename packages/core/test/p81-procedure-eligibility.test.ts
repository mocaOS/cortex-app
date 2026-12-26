import { describe, expect, test } from "bun:test";

import {
  P81_ELIGIBILITY_SCHEMA,
  evaluateProcedureEligibility,
  type CurrentExecutionEnvironment,
  type ProcedureApplicabilityContract,
} from "../src/p81-procedure-eligibility.ts";

function contract(
  overrides: Partial<ProcedureApplicabilityContract> = {},
): ProcedureApplicabilityContract {
  return {
    procedureId: "proc-1",
    scopeId: "scope-a",
    requiredRole: "reviewer",
    taskKind: "triage",
    toolSchemaDigest: "sha256:abc",
    sourceVersions: [
      { sourceId: "src-1", revisionHash: "rev-1" },
      { sourceId: "src-2", revisionHash: "rev-2" },
    ],
    independentSupportRoots: 2,
    ...overrides,
  };
}

function env(overrides: Partial<CurrentExecutionEnvironment> = {}): CurrentExecutionEnvironment {
  return {
    scopeId: "scope-a",
    role: "reviewer",
    taskKind: "triage",
    toolSchemaDigest: "sha256:abc",
    activeSourceVersions: { "src-1": "rev-1", "src-2": "rev-2" },
    ...overrides,
  };
}

describe("evaluateProcedureEligibility", () => {
  test("is eligible when all prerequisites match", () => {
    const result = evaluateProcedureEligibility(contract(), env());
    expect(result.schema).toBe(P81_ELIGIBILITY_SCHEMA);
    expect(result.eligible).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  test("rejects scope mismatch", () => {
    const result = evaluateProcedureEligibility(contract(), env({ scopeId: "scope-b" }));
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(["scope_mismatch"]);
  });

  test("rejects role mismatch", () => {
    const result = evaluateProcedureEligibility(contract(), env({ role: "operator" }));
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(["role_mismatch"]);
  });

  test("rejects task kind mismatch", () => {
    const result = evaluateProcedureEligibility(contract(), env({ taskKind: "dispatch" }));
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(["task_kind_mismatch"]);
  });

  test("rejects tool schema mismatch", () => {
    const result = evaluateProcedureEligibility(contract(), env({ toolSchemaDigest: "sha256:xyz" }));
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(["tool_schema_mismatch"]);
  });

  test("rejects fewer than two independent support roots", () => {
    const result = evaluateProcedureEligibility(
      contract({ independentSupportRoots: 1 }),
      env(),
    );
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual(["insufficient_independent_roots"]);
  });

  test("rejects source version drift for any prerequisite", () => {
    const shifted = evaluateProcedureEligibility(
      contract(),
      env({ activeSourceVersions: { "src-1": "rev-1", "src-2": "rev-2-drifted" } }),
    );
    expect(shifted.eligible).toBe(false);
    expect(shifted.reasons).toEqual(["source_version_drift"]);

    const missing = evaluateProcedureEligibility(
      contract(),
      env({ activeSourceVersions: { "src-1": "rev-1" } }),
    );
    expect(missing.eligible).toBe(false);
    expect(missing.reasons).toEqual(["source_version_drift"]);
  });

  test("collects every failing reason together", () => {
    const result = evaluateProcedureEligibility(
      contract({ independentSupportRoots: 0 }),
      env({
        scopeId: "scope-b",
        role: "operator",
        taskKind: "dispatch",
        toolSchemaDigest: "sha256:xyz",
        activeSourceVersions: {},
      }),
    );
    expect(result.eligible).toBe(false);
    expect(result.reasons).toEqual([
      "scope_mismatch",
      "role_mismatch",
      "task_kind_mismatch",
      "tool_schema_mismatch",
      "insufficient_independent_roots",
      "source_version_drift",
    ]);
  });
});
