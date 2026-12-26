import { describe, expect, test } from "bun:test";

import {
  P82_DISTRIBUTION_AUDIT_SCHEMA,
  auditDistributionAndConsent,
  type DistributionBundleInput,
} from "../src/p82-distribution-audit.ts";

function input(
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

describe("auditDistributionAndConsent", () => {
  test("accepts a bundle satisfying every distribution and consent obligation", () => {
    const audit = auditDistributionAndConsent(input());

    expect(audit.schema).toBe(P82_DISTRIBUTION_AUDIT_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects a non-Apache-2.0 core license with an explicit reason", () => {
    const audit = auditDistributionAndConsent(input({ coreLicense: "MIT" }));

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toHaveLength(1);
    expect(audit.reasons[0]).toContain("Apache-2.0");
    expect(audit.reasons[0]).toContain("MIT");
  });

  test("rejects missing third-party notices", () => {
    const audit = auditDistributionAndConsent(input({ noticesPresent: false }));

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toEqual(["third-party notices are missing"]);
  });

  test("rejects an implicit download", () => {
    const audit = auditDistributionAndConsent(
      input({ implicitDownloadDetected: true }),
    );

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toEqual(["implicit download detected"]);
  });

  test("rejects unverified mounted English review", () => {
    const audit = auditDistributionAndConsent(
      input({ mountedReviewEnVerified: false }),
    );

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toEqual(["mounted review is not verified in English"]);
  });

  test("rejects unverified mounted German review", () => {
    const audit = auditDistributionAndConsent(
      input({ mountedReviewDeVerified: false }),
    );

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toEqual(["mounted review is not verified in German"]);
  });

  test("rejects unverified refusal zero-mutation behavior", () => {
    const audit = auditDistributionAndConsent(
      input({ refusalZeroMutationVerified: false }),
    );

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toEqual([
      "refusal zero-mutation behavior is not verified",
    ]);
  });

  test("rejects a renderer snapshot-only consent claim", () => {
    const audit = auditDistributionAndConsent(
      input({ rendererSnapshotOnlyClaim: true }),
    );

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toEqual([
      "renderer snapshot-only consent claim is unsupported",
    ]);
  });

  test("reports one explicit reason per simultaneous violation", () => {
    const audit = auditDistributionAndConsent({
      coreLicense: "GPL-3.0",
      noticesPresent: false,
      implicitDownloadDetected: true,
      mountedReviewEnVerified: false,
      mountedReviewDeVerified: false,
      refusalZeroMutationVerified: false,
      rendererSnapshotOnlyClaim: true,
    });

    expect(audit.valid).toBe(false);
    expect(audit.reasons).toHaveLength(7);
    expect(audit.reasons).toContain("third-party notices are missing");
    expect(audit.reasons).toContain("implicit download detected");
    expect(audit.reasons).toContain(
      "renderer snapshot-only consent claim is unsupported",
    );
    expect(audit.schema).toBe("cortex/p82-distribution-audit@1");
  });
});
