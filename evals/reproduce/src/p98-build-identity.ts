/**
 * Proposal p98-09: independent campaign build identity verification.
 *
 * Pure and deterministic. Recomputes no state itself; it checks raw identity
 * inputs supplied by an independent caller against expected digests and
 * per-package root isolation so a sibling build or lockfile drift cannot pass.
 */

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const hasOwn = (target: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);

export interface PackedTarballClaim {
  name: string;
  sha256: string;
  resolvedFromRoot: boolean;
}

export interface CampaignBuildIdentityInput {
  expectedTreeDigest: string;
  observedTreeDigest: string;
  lockfileDigest: string;
  expectedLockfileDigest: string;
  packedTarballs: readonly PackedTarballClaim[];
}

export interface CampaignBuildIdentityResult {
  ok: boolean;
  errors: string[];
}

export function verifyCampaignBuildIdentity(
  input: CampaignBuildIdentityInput,
): CampaignBuildIdentityResult {
  const errors: string[] = [];
  if (input === null || typeof input !== "object") {
    return { ok: false, errors: ["build identity input is missing"] };
  }

  const expectedTree =
    typeof input.expectedTreeDigest === "string" ? input.expectedTreeDigest : "";
  const observedTree =
    typeof input.observedTreeDigest === "string" ? input.observedTreeDigest : "";
  if (expectedTree.length === 0) {
    errors.push("expected tree digest is missing");
  } else if (!SHA256_PATTERN.test(expectedTree)) {
    errors.push(`expected tree digest is not 64 lowercase hex: "${expectedTree}"`);
  }
  if (observedTree.length === 0) {
    errors.push("observed tree digest is missing");
  } else if (!SHA256_PATTERN.test(observedTree)) {
    errors.push(`observed tree digest is not 64 lowercase hex: "${observedTree}"`);
  }
  if (
    expectedTree.length > 0 &&
    observedTree.length > 0 &&
    observedTree !== expectedTree
  ) {
    errors.push(
      `tree digest drift: observed "${observedTree}" expected "${expectedTree}"`,
    );
  }

  const expectedLock =
    typeof input.expectedLockfileDigest === "string"
      ? input.expectedLockfileDigest
      : "";
  const observedLock =
    typeof input.lockfileDigest === "string" ? input.lockfileDigest : "";
  if (expectedLock.length === 0) {
    errors.push("expected lockfile digest is missing");
  } else if (!SHA256_PATTERN.test(expectedLock)) {
    errors.push(`expected lockfile digest is not 64 lowercase hex: "${expectedLock}"`);
  }
  if (observedLock.length === 0) {
    errors.push("lockfile digest is missing");
  } else if (!SHA256_PATTERN.test(observedLock)) {
    errors.push(`lockfile digest is not 64 lowercase hex: "${observedLock}"`);
  }
  if (
    expectedLock.length > 0 &&
    observedLock.length > 0 &&
    observedLock !== expectedLock
  ) {
    errors.push(
      `lockfile digest mismatch: observed "${observedLock}" expected "${expectedLock}"`,
    );
  }

  const tarballs: unknown = input.packedTarballs;
  if (!Array.isArray(tarballs) || tarballs.length === 0) {
    errors.push("packed tarball list is empty");
  } else {
    const seen = new Set<string>();
    for (let index = 0; index < tarballs.length; index += 1) {
      const entry: unknown = tarballs[index];
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        errors.push(`packed tarball at index ${index} is invalid`);
        continue;
      }
      const record = entry as Record<string, unknown>;
      const rawName = hasOwn(record, "name") ? record["name"] : undefined;
      let label = `<unnamed #${index}>`;
      if (typeof rawName !== "string" || rawName.trim().length === 0) {
        errors.push(`packed tarball at index ${index} has an empty name`);
      } else {
        label = rawName;
        const nameKey = rawName.trim();
        if (seen.has(nameKey)) {
          errors.push(`duplicate packed tarball: ${rawName}`);
        } else {
          seen.add(nameKey);
        }
      }
      const rawSha = hasOwn(record, "sha256") ? record["sha256"] : undefined;
      if (typeof rawSha !== "string" || !SHA256_PATTERN.test(rawSha)) {
        errors.push(
          `packed tarball ${label} has invalid sha256 "${String(rawSha)}"`,
        );
      }
      if (!hasOwn(record, "resolvedFromRoot") || record["resolvedFromRoot"] !== true) {
        errors.push(
          `packed tarball ${label} resolved outside its own root`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
