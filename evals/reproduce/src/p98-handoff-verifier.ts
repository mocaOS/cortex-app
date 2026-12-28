/**
 * Deterministic final-qualification handoff verifier.
 *
 * Recomputes promotion eligibility from explicit review receipts, rollback
 * evidence and gate status. Integrity of the handoff (`ok`) is reported
 * separately from optional-track completeness (`canonicalPromotionEligible`).
 */

export type ReviewVerdict = "pass" | "blocked";

export interface ReviewReceipt {
  digest: string;
  verdict: ReviewVerdict;
}

export interface FinalQualificationHandoffInput {
  frozenDigest: string;
  methodsReview: ReviewReceipt;
  integrityReview: ReviewReceipt;
  rollbackVerified: boolean;
  tombstonePreservedAfterRollback: boolean;
  gatesAllPassed: boolean;
  unmeasuredTracks: readonly string[];
}

export interface FinalQualificationHandoffResult {
  ok: boolean;
  canonicalPromotionEligible: boolean;
  errors: string[];
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function isValidDigest(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function checkReview(
  name: string,
  review: ReviewReceipt | undefined,
  frozenDigest: string,
  errors: string[],
): void {
  if (
    typeof review !== "object" ||
    review === null ||
    Array.isArray(review)
  ) {
    errors.push(`${name}: missing receipt`);
    return;
  }
  const digest = review.digest;
  const verdict = review.verdict;
  if (!isValidDigest(digest)) {
    errors.push(`${name}: missing or invalid 64-hex digest`);
  } else if (!isValidDigest(frozenDigest) || digest !== frozenDigest) {
    errors.push(`${name}: digest does not match frozen digest`);
  }
  if (verdict !== "pass") {
    errors.push(`${name}: verdict is not pass`);
  }
}

export function verifyFinalQualificationHandoff(
  input: FinalQualificationHandoffInput,
): FinalQualificationHandoffResult {
  if (typeof input !== "object" || input === null) {
    return {
      ok: false,
      canonicalPromotionEligible: false,
      errors: ["handoff: missing input"],
    };
  }

  const handoffErrors: string[] = [];
  const frozenDigest = input.frozenDigest;
  if (!isValidDigest(frozenDigest)) {
    handoffErrors.push("handoff: frozen digest must be a valid 64-hex SHA-256 digest");
  }
  checkReview("methodsReview", input.methodsReview, frozenDigest, handoffErrors);
  checkReview("integrityReview", input.integrityReview, frozenDigest, handoffErrors);

  if (input.rollbackVerified !== true) {
    handoffErrors.push("rollback: not verified");
  }
  if (input.tombstonePreservedAfterRollback !== true) {
    handoffErrors.push("rollback: tombstone not preserved after rollback");
  }
  if (input.gatesAllPassed !== true) {
    handoffErrors.push("gates: not all passed");
  }

  const tracks: unknown = input.unmeasuredTracks;
  if (!Array.isArray(tracks)) {
    handoffErrors.push("unmeasuredTracks: expected an array");
  }

  const ok = handoffErrors.length === 0;
  const trackErrors: string[] = [];
  if (Array.isArray(tracks)) {
    const labels = new Set<string>();
    for (const track of tracks) {
      const rawLabel =
        typeof track === "string"
          ? track.trim()
          : String(track).trim();
      labels.add(rawLabel.length > 0 ? rawLabel : "<empty>");
    }
    for (const label of [...labels].sort()) {
      trackErrors.push(`track unmeasured: ${label}`);
    }
  }

  return {
    ok,
    canonicalPromotionEligible:
      ok && Array.isArray(tracks) && tracks.length === 0,
    errors: [...handoffErrors, ...trackErrors],
  };
}
