import { describe, expect, test } from "bun:test";

import {
  P81_VERSIONING_SCHEMA,
  auditSuccessorEfficacyInheritance,
  bindExposureToProcedureVersion,
  type ProcedureExposureBinding,
  type ProcedureRevisionRecord,
} from "../src/p81-procedure-versioning.ts";

const revisionV1: ProcedureRevisionRecord = {
  procedureId: "proc-a",
  version: 1,
  contentDigest: "digest-v1",
  parentVersion: null,
  supportBasisIds: ["basis-1", "basis-2"],
};

const revisionV2: ProcedureRevisionRecord = {
  procedureId: "proc-a",
  version: 2,
  contentDigest: "digest-v2",
  parentVersion: 1,
  supportBasisIds: ["basis-2", "basis-3"],
};

describe("procedure versioning", () => {
  test("schema constant is exported", () => {
    expect(P81_VERSIONING_SCHEMA).toBe("cortex/p81-procedure-versioning@1");
  });

  test("binds an exposure to the exact revision shown and snapshots support bases", () => {
    const mutableBasis = ["basis-1", "basis-2"];
    const mutableRevision: ProcedureRevisionRecord = {
      ...revisionV1,
      supportBasisIds: mutableBasis,
    };

    const binding = bindExposureToProcedureVersion({
      exposureId: "exp-1",
      revision: mutableRevision,
      outcome: "success",
    });

    expect(binding).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      exposureId: "exp-1",
      procedureId: "proc-a",
      version: 1,
      contentDigest: "digest-v1",
      supportBasisIds: ["basis-1", "basis-2"],
      outcome: "success",
    });

    // Mutating the original revision's support ids does not alter the binding.
    mutableBasis.push("basis-mutated");
    expect(binding.supportBasisIds).toEqual(["basis-1", "basis-2"]);
    expect(binding.supportBasisIds).not.toBe(mutableBasis);
  });

  test("preserves all outcome kinds when binding", () => {
    for (const outcome of ["success", "failure", "harm"] as const) {
      const binding = bindExposureToProcedureVersion({
        exposureId: `exp-${outcome}`,
        revision: revisionV2,
        outcome,
      });
      expect(binding.outcome).toBe(outcome);
      expect(binding.version).toBe(2);
      expect(binding.contentDigest).toBe("digest-v2");
      expect(binding.supportBasisIds).toEqual(["basis-2", "basis-3"]);
    }
  });

  test("returns null success rate when only obsolete exposures exist", () => {
    const exposures = [
      bindExposureToProcedureVersion({
        exposureId: "exp-1",
        revision: revisionV1,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-2",
        revision: revisionV1,
        outcome: "success",
      }),
    ];

    const audit = auditSuccessorEfficacyInheritance(exposures, revisionV2);

    expect(audit).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      procedureId: "proc-a",
      targetVersion: 2,
      currentVersionExposureCount: 0,
      obsoleteExposureCount: 2,
      inheritedFromObsoleteBlocked: true,
      currentSuccessRate: null,
    });
  });

  test("computes success rate only from exact current version and digest exposures", () => {
    const exposures = [
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-success",
        revision: revisionV1,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v2-success",
        revision: revisionV2,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v2-failure",
        revision: revisionV2,
        outcome: "failure",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v2-harm",
        revision: revisionV2,
        outcome: "harm",
      }),
    ];

    const audit = auditSuccessorEfficacyInheritance(exposures, revisionV2);

    expect(audit.currentVersionExposureCount).toBe(3);
    expect(audit.obsoleteExposureCount).toBe(1);
    expect(audit.inheritedFromObsoleteBlocked).toBe(true);
    expect(audit.currentSuccessRate).toBeCloseTo(1 / 3, 10);
  });

  test("treats same version with a different digest as obsolete", () => {
    const staleDigestRevision: ProcedureRevisionRecord = {
      ...revisionV2,
      contentDigest: "digest-v2-old",
    };
    const exposures = [
      bindExposureToProcedureVersion({
        exposureId: "exp-stale-digest",
        revision: staleDigestRevision,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-current",
        revision: revisionV2,
        outcome: "success",
      }),
    ];

    const audit = auditSuccessorEfficacyInheritance(exposures, revisionV2);

    expect(audit.currentVersionExposureCount).toBe(1);
    expect(audit.obsoleteExposureCount).toBe(1);
    expect(audit.inheritedFromObsoleteBlocked).toBe(true);
    expect(audit.currentSuccessRate).toBe(1);
  });

  test("treats a different version with the same digest as obsolete", () => {
    const sameDigestNewVersion: ProcedureRevisionRecord = {
      ...revisionV2,
      version: 1,
    };
    const exposures = [
      bindExposureToProcedureVersion({
        exposureId: "exp-other-version",
        revision: sameDigestNewVersion,
        outcome: "success",
      }),
    ];

    const audit = auditSuccessorEfficacyInheritance(exposures, revisionV2);

    expect(audit.currentVersionExposureCount).toBe(0);
    expect(audit.obsoleteExposureCount).toBe(1);
    expect(audit.inheritedFromObsoleteBlocked).toBe(true);
    expect(audit.currentSuccessRate).toBeNull();
  });

  test("ignores exposures for other procedures", () => {
    const otherRevision: ProcedureRevisionRecord = {
      procedureId: "proc-b",
      version: 2,
      contentDigest: "digest-v2",
      parentVersion: 1,
      supportBasisIds: ["basis-x"],
    };
    const exposures = [
      bindExposureToProcedureVersion({
        exposureId: "exp-other-proc",
        revision: otherRevision,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-current",
        revision: revisionV2,
        outcome: "failure",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-current-2",
        revision: revisionV2,
        outcome: "success",
      }),
    ];

    const audit = auditSuccessorEfficacyInheritance(exposures, revisionV2);

    expect(audit.procedureId).toBe("proc-a");
    expect(audit.targetVersion).toBe(2);
    expect(audit.currentVersionExposureCount).toBe(2);
    expect(audit.obsoleteExposureCount).toBe(0);
    expect(audit.inheritedFromObsoleteBlocked).toBe(false);
    expect(audit.currentSuccessRate).toBe(0.5);
  });

  test("reports no obsolete exposures and zero rate when there are no exposures", () => {
    const empty: ProcedureExposureBinding[] = [];
    const audit = auditSuccessorEfficacyInheritance(empty, revisionV2);

    expect(audit).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      procedureId: "proc-a",
      targetVersion: 2,
      currentVersionExposureCount: 0,
      obsoleteExposureCount: 0,
      inheritedFromObsoleteBlocked: false,
      currentSuccessRate: null,
    });
  });
});
