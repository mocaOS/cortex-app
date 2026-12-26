/**
 * Independent negative controls for the frozen p82-distribution-audit contract.
 *
 * This consumer imports only the frozen symbols from
 * ../src/p82-distribution-audit.ts. It proves that a shipment satisfying every
 * obligation is accepted as a baseline and that each of the three required
 * failures is rejected with valid: false and non-empty reasons:
 *   1. implicit downloads,
 *   2. missing third-party notices,
 *   3. renderer-snapshot-only access claims.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_DISTRIBUTION_AUDIT_SCHEMA,
  auditDistributionAndConsent,
  type DistributionBundleAudit,
  type DistributionBundleInput,
} from "../src/p82-distribution-audit.ts";

function makeInput(
  overrides: Partial<DistributionBundleInput> = {},
): DistributionBundleInput {
  return {
    coreLicense: "Apache-2.0",
    noticesPresent: true,
    implicitDownloadDetected: false,
    mountedReviewEnVerified: true,
    mountedReviewDeVerified: true,
    refusalZeroMutationVerified: true,
    rendererSnapshotOnlyClaim: false,
    ...overrides,
  };
}

function expectAuditShape(audit: DistributionBundleAudit): void {
  expect(audit.schema).toBe(P82_DISTRIBUTION_AUDIT_SCHEMA);
  expect(audit.schema).toBe("cortex/p82-distribution-audit@1");
  expect(Array.isArray(audit.reasons)).toBe(true);
  for (const reason of audit.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.trim().length).toBeGreaterThan(0);
  }
}

function expectRejected(input: DistributionBundleInput): DistributionBundleAudit {
  const audit = auditDistributionAndConsent(input);

  expectAuditShape(audit);
  expect(audit.valid).toBe(false);
  expect(audit.reasons.length).toBeGreaterThan(0);

  return audit;
}

describe("p82 distribution audit negative controls", () => {
  test("accepts a clean shipment as the control baseline", () => {
    const audit = auditDistributionAndConsent(makeInput());

    expectAuditShape(audit);
    expect(audit.valid).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects an implicit download", () => {
    const audit = expectRejected(makeInput({ implicitDownloadDetected: true }));

    expect(
      audit.reasons.some((reason) => /(download|fetch|network)/i.test(reason)),
    ).toBe(true);
  });

  test("rejects missing third-party notices", () => {
    const audit = expectRejected(makeInput({ noticesPresent: false }));

    expect(audit.reasons.some((reason) => /notice/i.test(reason))).toBe(true);
  });

  test("rejects a renderer-snapshot-only access claim", () => {
    const audit = expectRejected(
      makeInput({ rendererSnapshotOnlyClaim: true }),
    );

    expect(
      audit.reasons.some((reason) => /(renderer|snapshot)/i.test(reason)),
    ).toBe(true);
  });

  test("rejects all three failures together when combined", () => {
    const audit = expectRejected(
      makeInput({
        implicitDownloadDetected: true,
        noticesPresent: false,
        rendererSnapshotOnlyClaim: true,
      }),
    );

    expect(audit.reasons.length).toBeGreaterThan(0);
  });
});
