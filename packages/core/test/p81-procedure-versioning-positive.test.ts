/**
 * Wave 81 — independent positive control for procedure versioning.
 *
 * Consumer-only suite: imports solely the frozen symbols from
 * `../src/p81-procedure-versioning.ts`. It verifies that exposures bind to the
 * exact revision v2 identity (including an intact reconstruction of
 * `supportBasisIds`) and that auditing three same-version v2 exposures reports
 * zero obsolete exposures, does not block inheritance from obsolete revisions,
 * and computes the exact current-version success rate.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_VERSIONING_SCHEMA,
  auditSuccessorEfficacyInheritance,
  bindExposureToProcedureVersion,
  type ProcedureExposureBinding,
  type ProcedureRevisionRecord,
  type VersionLineageAudit,
} from "../src/p81-procedure-versioning.ts";

const PROCEDURE_ID = "procedure:invoice-reconciliation";
const V1_DIGEST = "1f".repeat(32);
const V2_DIGEST = "2e".repeat(32);
const V2_SUPPORT_BASIS = [
  "basis:source-alpha",
  "basis:source-beta",
  "basis:source-gamma",
] as const;

const V1_REVISION: ProcedureRevisionRecord = {
  procedureId: PROCEDURE_ID,
  version: 1,
  contentDigest: V1_DIGEST,
  parentVersion: null,
  supportBasisIds: ["basis:source-alpha", "basis:source-beta"],
};

const V2_REVISION: ProcedureRevisionRecord = {
  procedureId: PROCEDURE_ID,
  version: 2,
  contentDigest: V2_DIGEST,
  parentVersion: 1,
  supportBasisIds: V2_SUPPORT_BASIS,
};

describe("p81-procedure-versioning independent positive control", () => {
  test("P81_VERSIONING_SCHEMA is the frozen schema identifier", () => {
    expect(P81_VERSIONING_SCHEMA).toBe("cortex/p81-procedure-versioning@1");
  });

  test("bindExposureToProcedureVersion binds exact revision v2 with supportBasisIds reconstructed intact", () => {
    const binding: ProcedureExposureBinding = bindExposureToProcedureVersion({
      exposureId: "exposure:p81-18-001",
      revision: V2_REVISION,
      outcome: "success",
    });

    expect(binding).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      exposureId: "exposure:p81-18-001",
      procedureId: PROCEDURE_ID,
      version: 2,
      contentDigest: V2_DIGEST,
      supportBasisIds: [...V2_SUPPORT_BASIS],
      outcome: "success",
    });

    expect(binding.schema).toBe(P81_VERSIONING_SCHEMA);
    expect(binding.version).toBe(2);
    expect(binding.contentDigest).toBe(V2_REVISION.contentDigest);
    expect(binding.contentDigest).not.toBe(V1_REVISION.contentDigest);
    expect(binding.procedureId).toBe(V2_REVISION.procedureId);
    expect(Array.isArray(binding.supportBasisIds)).toBe(true);
    expect(binding.supportBasisIds).toEqual([...V2_REVISION.supportBasisIds]);
    expect(binding.supportBasisIds).toHaveLength(V2_SUPPORT_BASIS.length);
    expect(binding.supportBasisIds).toEqual([
      "basis:source-alpha",
      "basis:source-beta",
      "basis:source-gamma",
    ]);

    const v1Binding = bindExposureToProcedureVersion({
      exposureId: "exposure:p81-18-v1",
      revision: V1_REVISION,
      outcome: "failure",
    });
    expect(v1Binding).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      exposureId: "exposure:p81-18-v1",
      procedureId: PROCEDURE_ID,
      version: 1,
      contentDigest: V1_DIGEST,
      supportBasisIds: [...V1_REVISION.supportBasisIds],
      outcome: "failure",
    });
  });

  test("bindExposureToProcedureVersion preserves each outcome against revision v2", () => {
    for (const outcome of ["success", "failure", "harm"] as const) {
      const binding = bindExposureToProcedureVersion({
        exposureId: `exposure:p81-18-outcome-${outcome}`,
        revision: V2_REVISION,
        outcome,
      });

      expect(binding.schema).toBe(P81_VERSIONING_SCHEMA);
      expect(binding.exposureId).toBe(`exposure:p81-18-outcome-${outcome}`);
      expect(binding.procedureId).toBe(PROCEDURE_ID);
      expect(binding.version).toBe(2);
      expect(binding.contentDigest).toBe(V2_DIGEST);
      expect(binding.supportBasisIds).toEqual([...V2_SUPPORT_BASIS]);
      expect(binding.outcome).toBe(outcome);
    }
  });

  test("auditSuccessorEfficacyInheritance audits three same-version v2 exposures with exact success rate", () => {
    const exposures: ProcedureExposureBinding[] = [
      bindExposureToProcedureVersion({
        exposureId: "exposure:p81-18-001",
        revision: V2_REVISION,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exposure:p81-18-002",
        revision: V2_REVISION,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exposure:p81-18-003",
        revision: V2_REVISION,
        outcome: "failure",
      }),
    ];

    for (const exposure of exposures) {
      expect(exposure.version).toBe(2);
      expect(exposure.contentDigest).toBe(V2_DIGEST);
      expect(exposure.supportBasisIds).toEqual([...V2_SUPPORT_BASIS]);
    }

    const audit: VersionLineageAudit = auditSuccessorEfficacyInheritance(
      exposures,
      V2_REVISION,
    );

    expect(audit).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      procedureId: PROCEDURE_ID,
      targetVersion: 2,
      currentVersionExposureCount: 3,
      obsoleteExposureCount: 0,
      inheritedFromObsoleteBlocked: false,
      currentSuccessRate: 2 / 3,
    });

    expect(audit.schema).toBe(P81_VERSIONING_SCHEMA);
    expect(audit.procedureId).toBe(V2_REVISION.procedureId);
    expect(audit.targetVersion).toBe(2);
    expect(audit.currentVersionExposureCount).toBe(3);
    expect(audit.obsoleteExposureCount).toBe(0);
    expect(audit.inheritedFromObsoleteBlocked).toBe(false);
    expect(typeof audit.currentSuccessRate).toBe("number");
    expect(audit.currentSuccessRate).toBe(2 / 3);
  });

  test("same-version audit is deterministic across repeated calls", () => {
    const exposures: ProcedureExposureBinding[] = [
      bindExposureToProcedureVersion({
        exposureId: "exposure:p81-18-001",
        revision: V2_REVISION,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exposure:p81-18-002",
        revision: V2_REVISION,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exposure:p81-18-003",
        revision: V2_REVISION,
        outcome: "failure",
      }),
    ];

    const first = auditSuccessorEfficacyInheritance(exposures, V2_REVISION);
    const second = auditSuccessorEfficacyInheritance(exposures, V2_REVISION);

    expect(second).toEqual(first);
    expect(first.currentVersionExposureCount).toBe(3);
    expect(first.obsoleteExposureCount).toBe(0);
    expect(first.inheritedFromObsoleteBlocked).toBe(false);
    expect(first.currentSuccessRate).toBe(2 / 3);
  });
});
