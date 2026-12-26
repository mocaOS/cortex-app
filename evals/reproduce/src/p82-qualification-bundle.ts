/**
 * Wave 82 qualification verification bundle
 * (`cortex/p82-qualification-bundle@1`).
 *
 * Executes all eight independent P82 verifiers over one consolidated input
 * and returns an honest structured report:
 *   - `integrityPassed` is true only when every integrity and safety audit is
 *     clean with zero violations;
 *   - `qualifiedTracks`, `openTracks` and `rejectedTracks` preserve the
 *     scorecard's track classification (rejected negative experiments stay
 *     excluded from defaults, open confirmation tracks remain explicitly open);
 *   - `canonicalPromotionEligible` is true only when integrity passed AND no
 *     required confirmation track remains open.
 *
 * Pure and offline: no network, no environment reads, no writes.
 */

import {
  reconcileFiveReferenceDigests,
  verifyDeterministicPatchReplay,
  type BuildIdentityAudit,
  type ReferenceDigestEntry,
} from './p82-build-identity.ts';
import {
  auditNumericClaimFromRawRows,
  type NumericClaimAudit,
  type RawPairedMetricRow,
} from './p82-numeric-claims.ts';
import {
  auditFirstActionReplayReceipts,
  type ActionReplayReceipt,
  type AgentUtilityAudit,
} from './p82-agent-utility-audit.ts';
import {
  auditInstalledSurfaceParity,
  type SurfaceParityAudit,
  type SurfaceProbeRecord,
} from './p82-surface-parity-audit.ts';
import {
  auditRetrievalTransferScorecard,
  type TrackQualificationEntry,
  type TransferScorecardAudit,
} from './p82-transfer-scorecard-audit.ts';
import {
  auditScaleResilienceBundle,
  type ResilienceBundleAudit,
  type ResilienceBundleInput,
} from './p82-resilience-audit.ts';
import {
  auditDistributionAndConsent,
  type DistributionBundleAudit,
  type DistributionBundleInput,
} from './p82-distribution-audit.ts';
import {
  verifyCheckoutDriftGuard,
  type CheckoutDriftInput,
  type IntegrationSafetyAudit,
} from './p82-integration-safety.ts';

export const P82_QUALIFICATION_BUNDLE_SCHEMA =
  'cortex/p82-qualification-bundle@1' as const;

export interface PatchReplayAudit {
  deterministic: boolean;
  matchesTarget: boolean;
  reasons: string[];
}

export interface QualificationBundleInput {
  references: {
    entries: readonly ReferenceDigestEntry[];
    expectedTrees: Readonly<Record<string, string>>;
  };
  patchReplay: {
    baseTree: string;
    replayTreeRun1: string;
    replayTreeRun2: string;
    expectedTargetTree: string;
  };
  numericClaim: {
    rows: readonly RawPairedMetricRow[];
    claimedBaselineMean: number;
    claimedCandidateMean: number;
    claimedDelta: number;
    forbiddenSplitHashes?: readonly string[];
    tolerance?: number;
  };
  receipts: readonly ActionReplayReceipt[];
  surfaceProbes: readonly SurfaceProbeRecord[];
  tracks: readonly TrackQualificationEntry[];
  resilience: ResilienceBundleInput;
  distribution: DistributionBundleInput;
  checkoutDrift: CheckoutDriftInput;
}

export interface QualificationBundleAudits {
  buildIdentity: BuildIdentityAudit;
  patchReplay: PatchReplayAudit;
  numericClaims: NumericClaimAudit;
  agentUtility: AgentUtilityAudit;
  surfaceParity: SurfaceParityAudit;
  transferScorecard: TransferScorecardAudit;
  resilience: ResilienceBundleAudit;
  distribution: DistributionBundleAudit;
  checkoutDrift: IntegrationSafetyAudit;
}

export interface QualificationBundleReport {
  schema: typeof P82_QUALIFICATION_BUNDLE_SCHEMA;
  integrityPassed: boolean;
  qualifiedTracks: string[];
  openTracks: string[];
  rejectedTracks: string[];
  canonicalPromotionEligible: boolean;
  audits: QualificationBundleAudits;
  issues: string[];
}

export function evaluateQualificationBundle(
  input: QualificationBundleInput,
): QualificationBundleReport {
  const buildIdentity = reconcileFiveReferenceDigests(
    input.references.entries,
    input.references.expectedTrees,
  );
  const patchReplay = verifyDeterministicPatchReplay(input.patchReplay);
  const numericClaims = auditNumericClaimFromRawRows(input.numericClaim);
  const agentUtility = auditFirstActionReplayReceipts(input.receipts);
  const surfaceParity = auditInstalledSurfaceParity(input.surfaceProbes);
  const transferScorecard = auditRetrievalTransferScorecard(input.tracks);
  const resilience = auditScaleResilienceBundle(input.resilience);
  const distribution = auditDistributionAndConsent(input.distribution);
  const checkoutDrift = verifyCheckoutDriftGuard(input.checkoutDrift);

  const audits: QualificationBundleAudits = {
    buildIdentity,
    patchReplay,
    numericClaims,
    agentUtility,
    surfaceParity,
    transferScorecard,
    resilience,
    distribution,
    checkoutDrift,
  };

  const issues: string[] = [];

  for (const reason of buildIdentity.reasons) {
    issues.push(`build_identity: ${reason}`);
  }
  if (!buildIdentity.valid) {
    issues.push('build_identity: five-reference digests did not reconcile cleanly');
  }
  for (const reason of patchReplay.reasons) {
    issues.push(`patch_replay: ${reason}`);
  }
  if (
    !patchReplay.deterministic ||
    !patchReplay.matchesTarget ||
    patchReplay.reasons.length > 0
  ) {
    issues.push('patch_replay: deterministic replay did not land on expected target');
  }
  for (const reason of numericClaims.reasons) {
    issues.push(`numeric_claims: ${reason}`);
  }
  if (!numericClaims.valid) {
    issues.push('numeric_claims: raw-row numeric claim audit failed');
  }
  for (const reason of agentUtility.reasons) {
    issues.push(`agent_utility: ${reason}`);
  }
  if (!agentUtility.valid) {
    issues.push('agent_utility: first-action replay audit failed');
  }
  for (const reason of surfaceParity.reasons) {
    issues.push(`surface_parity: ${reason}`);
  }
  if (!surfaceParity.valid) {
    issues.push('surface_parity: installed surface parity audit failed');
  }
  for (const reason of transferScorecard.reasons) {
    issues.push(`transfer_scorecard: ${reason}`);
  }
  if (!transferScorecard.auditClean) {
    issues.push('transfer_scorecard: integrity violation detected');
  }
  for (const reason of resilience.reasons) {
    issues.push(`resilience: ${reason}`);
  }
  if (!resilience.valid) {
    issues.push('resilience: scale resilience audit failed');
  }
  for (const reason of distribution.reasons) {
    issues.push(`distribution: ${reason}`);
  }
  if (!distribution.valid) {
    issues.push('distribution: distribution and consent audit failed');
  }
  for (const reason of checkoutDrift.reasons) {
    issues.push(`checkout_drift: ${reason}`);
  }
  if (!checkoutDrift.safeToWrite) {
    issues.push('checkout_drift: checkout drift guard failed');
  }

  const integrityPassed =
    buildIdentity.valid &&
    patchReplay.deterministic &&
    patchReplay.matchesTarget &&
    patchReplay.reasons.length === 0 &&
    numericClaims.valid &&
    agentUtility.valid &&
    surfaceParity.valid &&
    transferScorecard.auditClean &&
    resilience.valid &&
    distribution.valid &&
    checkoutDrift.safeToWrite &&
    issues.length === 0;

  const qualifiedTracks = [...transferScorecard.qualifiedTracks];
  const openTracks = [...transferScorecard.openTracks];
  const rejectedTracks = [...transferScorecard.rejectedTracks];

  const canonicalPromotionEligible =
    integrityPassed === true && openTracks.length === 0;

  return {
    schema: P82_QUALIFICATION_BUNDLE_SCHEMA,
    integrityPassed,
    qualifiedTracks,
    openTracks,
    rejectedTracks,
    canonicalPromotionEligible,
    audits,
    issues,
  };
}
