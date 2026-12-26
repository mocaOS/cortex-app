export const P82_DISTRIBUTION_AUDIT_SCHEMA = 'cortex/p82-distribution-audit@1' as const;

export interface DistributionBundleInput {
  coreLicense: string;
  noticesPresent: boolean;
  implicitDownloadDetected: boolean;
  mountedReviewEnVerified: boolean;
  mountedReviewDeVerified: boolean;
  refusalZeroMutationVerified: boolean;
  rendererSnapshotOnlyClaim: boolean;
}

export interface DistributionBundleAudit {
  schema: typeof P82_DISTRIBUTION_AUDIT_SCHEMA;
  valid: boolean;
  reasons: string[];
}

/**
 * Audit distribution and consent obligations for a shipped Cortex bundle.
 *
 * A valid bundle carries the Apache-2.0 core license, includes third-party
 * notices, never downloads models implicitly, has verified mounted consent
 * review in both English and German, proves refusal leaves state untouched,
 * and does not claim a renderer snapshot suffices as consent evidence.
 */
export function auditDistributionAndConsent(
  input: DistributionBundleInput,
): DistributionBundleAudit {
  const reasons: string[] = [];

  if (input.coreLicense !== 'Apache-2.0') {
    reasons.push(`core license must be Apache-2.0, got ${input.coreLicense}`);
  }
  if (input.noticesPresent !== true) {
    reasons.push('third-party notices are missing');
  }
  if (input.implicitDownloadDetected) {
    reasons.push('implicit download detected');
  }
  if (input.mountedReviewEnVerified !== true) {
    reasons.push('mounted review is not verified in English');
  }
  if (input.mountedReviewDeVerified !== true) {
    reasons.push('mounted review is not verified in German');
  }
  if (input.refusalZeroMutationVerified !== true) {
    reasons.push('refusal zero-mutation behavior is not verified');
  }
  if (input.rendererSnapshotOnlyClaim) {
    reasons.push('renderer snapshot-only consent claim is unsupported');
  }

  return {
    schema: P82_DISTRIBUTION_AUDIT_SCHEMA,
    valid: reasons.length === 0,
    reasons,
  };
}
