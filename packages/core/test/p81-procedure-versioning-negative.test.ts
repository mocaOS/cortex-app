/**
 * Independent negative/failure control for procedure version lineage.
 *
 * Imports only the frozen public symbols from `../src/p81-procedure-versioning.ts`.
 * The central control proves that a successor revision v2 with zero own
 * exposures never inherits the 100% success efficacy of obsolete revision v1:
 * all v1 exposures are counted as obsolete, inheritance is blocked, and the
 * successor's current success rate remains `null` rather than 1.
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

describe("p81 procedure versioning negative controls", () => {
  test("exports the frozen schema identifier", () => {
    expect(P81_VERSIONING_SCHEMA).toBe("cortex/p81-procedure-versioning@1");
  });

  test("bindExposureToProcedureVersion binds the exact shown revision", () => {
    const revision: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 1,
      contentDigest: "digest-v1-aaaa",
      parentVersion: null,
      supportBasisIds: ["basis-a", "basis-b"],
    };

    const successBinding: ProcedureExposureBinding =
      bindExposureToProcedureVersion({
        exposureId: "exp-1",
        revision,
        outcome: "success",
      });

    expect(successBinding).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      exposureId: "exp-1",
      procedureId: "proc-invoice-export",
      version: 1,
      contentDigest: "digest-v1-aaaa",
      supportBasisIds: ["basis-a", "basis-b"],
      outcome: "success",
    });

    const harmBinding = bindExposureToProcedureVersion({
      exposureId: "exp-2",
      revision: { ...revision, version: 2, contentDigest: "digest-v2-bbbb" },
      outcome: "harm",
    });
    expect(harmBinding.version).toBe(2);
    expect(harmBinding.contentDigest).toBe("digest-v2-bbbb");
    expect(harmBinding.outcome).toBe("harm");
  });

  test("successor v2 with zero own exposures never inherits v1 100% success efficacy", () => {
    const v1: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 1,
      contentDigest: "digest-v1-aaaa",
      parentVersion: null,
      supportBasisIds: ["basis-a", "basis-b"],
    };
    const v2: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 2,
      contentDigest: "digest-v2-bbbb",
      parentVersion: 1,
      supportBasisIds: ["basis-a", "basis-b"],
    };

    const obsoleteExposures: ProcedureExposureBinding[] = [
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-1",
        revision: v1,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-2",
        revision: v1,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-3",
        revision: v1,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-4",
        revision: v1,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-5",
        revision: v1,
        outcome: "success",
      }),
    ];

    const audit: VersionLineageAudit = auditSuccessorEfficacyInheritance(
      obsoleteExposures,
      v2,
    );

    expect(audit).toEqual({
      schema: P81_VERSIONING_SCHEMA,
      procedureId: "proc-invoice-export",
      targetVersion: 2,
      currentVersionExposureCount: 0,
      obsoleteExposureCount: 5,
      inheritedFromObsoleteBlocked: true,
      currentSuccessRate: null,
    });
    expect(audit.currentSuccessRate).not.toBe(1);
  });

  test("obsolete mixed success, failure and harm exposures still never count for successor", () => {
    const v1: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 1,
      contentDigest: "digest-v1-aaaa",
      parentVersion: null,
      supportBasisIds: ["basis-a"],
    };
    const v2: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 2,
      contentDigest: "digest-v2-bbbb",
      parentVersion: 1,
      supportBasisIds: ["basis-a"],
    };

    const exposures = [
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-s",
        revision: v1,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-f",
        revision: v1,
        outcome: "failure",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v1-h",
        revision: v1,
        outcome: "harm",
      }),
    ];

    const audit = auditSuccessorEfficacyInheritance(exposures, v2);

    expect(audit.currentVersionExposureCount).toBe(0);
    expect(audit.obsoleteExposureCount).toBe(3);
    expect(audit.inheritedFromObsoleteBlocked).toBe(true);
    expect(audit.currentSuccessRate).toBeNull();
  });

  test("current revision uses only its own exposures and reports its own rate", () => {
    const v1: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 1,
      contentDigest: "digest-v1-aaaa",
      parentVersion: null,
      supportBasisIds: ["basis-a", "basis-b"],
    };
    const v2: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 2,
      contentDigest: "digest-v2-bbbb",
      parentVersion: 1,
      supportBasisIds: ["basis-a", "basis-b"],
    };

    const obsoleteSuccesses = [1, 2, 3, 4, 5].map((n) =>
      bindExposureToProcedureVersion({
        exposureId: `exp-v1-${n}`,
        revision: v1,
        outcome: "success",
      }),
    );

    // Without any v2 exposure the audit is blocked and null.
    expect(
      auditSuccessorEfficacyInheritance(obsoleteSuccesses, v2).currentSuccessRate,
    ).toBeNull();

    // With one v2 success and one v2 failure, the rate is 1/2, not (5+1)/(5+2).
    const withCurrent: ProcedureExposureBinding[] = [
      ...obsoleteSuccesses,
      bindExposureToProcedureVersion({
        exposureId: "exp-v2-1",
        revision: v2,
        outcome: "success",
      }),
      bindExposureToProcedureVersion({
        exposureId: "exp-v2-2",
        revision: v2,
        outcome: "failure",
      }),
    ];

    const audit = auditSuccessorEfficacyInheritance(withCurrent, v2);
    expect(audit.currentVersionExposureCount).toBe(2);
    expect(audit.obsoleteExposureCount).toBe(5);
    expect(audit.currentSuccessRate).toBe(0.5);
  });

  test("a revision with no obsolete lineage reports its own 5/5 success without blocking", () => {
    const v1: ProcedureRevisionRecord = {
      procedureId: "proc-invoice-export",
      version: 1,
      contentDigest: "digest-v1-aaaa",
      parentVersion: null,
      supportBasisIds: ["basis-a", "basis-b"],
    };

    const exposures = [1, 2, 3, 4, 5].map((n) =>
      bindExposureToProcedureVersion({
        exposureId: `exp-v1-${n}`,
        revision: v1,
        outcome: "success",
      }),
    );

    const audit = auditSuccessorEfficacyInheritance(exposures, v1);
    expect(audit.targetVersion).toBe(1);
    expect(audit.currentVersionExposureCount).toBe(5);
    expect(audit.obsoleteExposureCount).toBe(0);
    expect(audit.inheritedFromObsoleteBlocked).toBe(false);
    expect(audit.currentSuccessRate).toBe(1);
  });
});
