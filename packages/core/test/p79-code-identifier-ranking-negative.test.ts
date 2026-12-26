/**
 * Independent negative/failure controls for transfer-suite custody.
 *
 * Imports only the frozen contract symbols from
 * "../src/p79-code-identifier-ranking.ts".
 *
 * Focus: auditTransferSuiteCustody must return valid === false when:
 *   1. the transfer suite reuses a development suite identity
 *      (devReuseDetected === true);
 *   2. benchmark-specific routing is reported
 *      (benchmarkRoutingDetected === true);
 *   3. independent custody digest is missing
 *      (independentCustodyDigest === null).
 */

import { describe, expect, test } from "bun:test";

import {
  P79_CODE_IDENTIFIER_SCHEMA,
  auditTransferSuiteCustody,
  type TransferCustodyAudit,
} from "../src/p79-code-identifier-ranking.ts";

const FRESH_SUITE_ID = "transfer-suite-fresh-79-32";
const DEV_SUITE_IDS = [
  "dev-suite-arguana",
  "dev-suite-scifact",
  "dev-suite-dev-only",
] as const;
const CUSTODY_DIGEST = "sha256:p79-32-independent-custody-digest";

function assertAuditShape(audit: TransferCustodyAudit): void {
  expect(audit.schema).toBe(P79_CODE_IDENTIFIER_SCHEMA);
  expect(audit.schema).toBe("cortex/p79-code-identifier@1");
  expect(Array.isArray(audit.reasons)).toBe(true);
  for (const reason of audit.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.length).toBeGreaterThan(0);
  }
}

describe("auditTransferSuiteCustody independent negative controls", () => {
  test("development-suite identity reuse fails custody", () => {
    const reusedSuiteId = "dev-suite-scifact";

    const audit = auditTransferSuiteCustody({
      suiteId: reusedSuiteId,
      devSuiteIds: DEV_SUITE_IDS,
      benchmarkSpecificRoutingDetected: false,
      independentCustodyDigest: CUSTODY_DIGEST,
    });

    assertAuditShape(audit);
    expect(audit.valid).toBe(false);
    expect(audit.devReuseDetected).toBe(true);
    expect(audit.benchmarkRoutingDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("benchmark-specific routing fails custody", () => {
    const audit = auditTransferSuiteCustody({
      suiteId: FRESH_SUITE_ID,
      devSuiteIds: DEV_SUITE_IDS,
      benchmarkSpecificRoutingDetected: true,
      independentCustodyDigest: CUSTODY_DIGEST,
    });

    assertAuditShape(audit);
    expect(audit.valid).toBe(false);
    expect(audit.benchmarkRoutingDetected).toBe(true);
    expect(audit.devReuseDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("missing independent custody digest fails custody", () => {
    const audit = auditTransferSuiteCustody({
      suiteId: FRESH_SUITE_ID,
      devSuiteIds: DEV_SUITE_IDS,
      benchmarkSpecificRoutingDetected: false,
      independentCustodyDigest: null,
    });

    assertAuditShape(audit);
    expect(audit.valid).toBe(false);
    expect(audit.devReuseDetected).toBe(false);
    expect(audit.benchmarkRoutingDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("fresh suite with independent custody and no routing passes custody", () => {
    const audit = auditTransferSuiteCustody({
      suiteId: FRESH_SUITE_ID,
      devSuiteIds: DEV_SUITE_IDS,
      benchmarkSpecificRoutingDetected: false,
      independentCustodyDigest: CUSTODY_DIGEST,
    });

    assertAuditShape(audit);
    expect(audit.valid).toBe(true);
    expect(audit.devReuseDetected).toBe(false);
    expect(audit.benchmarkRoutingDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });
});
