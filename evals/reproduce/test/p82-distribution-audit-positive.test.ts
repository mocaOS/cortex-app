/**
 * Wave 82 Distribution — independent positive control.
 *
 * Independent consumer of the frozen p82-distribution-audit contract. Imports
 * only the frozen contract symbols and verifies that a clean Apache-2.0
 * bundle with third-party notices, zero implicit downloads and real mounted
 * EN/DE Inspector consent and zero-mutation refusal evidence audits as
 * valid: true with an empty reasons array.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_DISTRIBUTION_AUDIT_SCHEMA,
  auditDistributionAndConsent,
  type DistributionBundleAudit,
  type DistributionBundleInput,
} from "../src/p82-distribution-audit.ts";

const CLEAN_APACHE_BUNDLE: DistributionBundleInput = {
  coreLicense: "Apache-2.0",
  noticesPresent: true,
  implicitDownloadDetected: false,
  mountedReviewEnVerified: true,
  mountedReviewDeVerified: true,
  refusalZeroMutationVerified: true,
  rendererSnapshotOnlyClaim: false,
};

function cleanBundle(
  overrides: Partial<DistributionBundleInput> = {},
): DistributionBundleInput {
  return { ...CLEAN_APACHE_BUNDLE, ...overrides };
}

function assertCleanAudit(audit: DistributionBundleAudit): void {
  expect(audit.schema).toBe("cortex/p82-distribution-audit@1");
  expect(audit.valid).toBe(true);
  expect(audit.reasons).toEqual([]);
}

describe("P82 distribution audit — independent positive control", () => {
  test("schema constant is frozen as cortex/p82-distribution-audit@1", () => {
    expect(P82_DISTRIBUTION_AUDIT_SCHEMA).toBe(
      "cortex/p82-distribution-audit@1",
    );
  });

  test("clean Apache-2.0 distribution with notices and zero implicit downloads is valid", () => {
    const bundle = cleanBundle();

    expect(bundle.coreLicense).toBe("Apache-2.0");
    expect(bundle.noticesPresent).toBe(true);
    expect(bundle.implicitDownloadDetected).toBe(false);

    const audit = auditDistributionAndConsent(bundle);

    assertCleanAudit(audit);
    expect(audit).toEqual({
      schema: P82_DISTRIBUTION_AUDIT_SCHEMA,
      valid: true,
      reasons: [],
    });
  });

  test("real mounted EN and DE Inspector consent plus refusal zero-mutation verification is valid", () => {
    const bundle = cleanBundle({
      mountedReviewEnVerified: true,
      mountedReviewDeVerified: true,
      refusalZeroMutationVerified: true,
      rendererSnapshotOnlyClaim: false,
    });

    expect(bundle.mountedReviewEnVerified).toBe(true);
    expect(bundle.mountedReviewDeVerified).toBe(true);
    expect(bundle.refusalZeroMutationVerified).toBe(true);
    expect(bundle.rendererSnapshotOnlyClaim).toBe(false);

    const audit = auditDistributionAndConsent(bundle);

    assertCleanAudit(audit);
    expect(audit.reasons).toHaveLength(0);
  });

  test("clean audit leaves the input unchanged, is deterministic and returns a fresh reasons array", () => {
    const bundle = cleanBundle();
    const snapshot = { ...bundle };

    const first = auditDistributionAndConsent(bundle);
    const second = auditDistributionAndConsent(bundle);

    assertCleanAudit(first);
    assertCleanAudit(second);
    expect(first).toEqual(second);
    expect(first.reasons).not.toBe(second.reasons);
    expect(bundle).toEqual(snapshot);

    first.reasons.push("caller mutation must not leak");
    expect(auditDistributionAndConsent(bundle).reasons).toEqual([]);
  });
});
