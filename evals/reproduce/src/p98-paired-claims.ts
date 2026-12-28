/** Wave 98: recompute paired claim deltas and cluster lower bounds from raw rows. */

import { pairedWorlds } from "./p89-pairs.ts";
import type { PairedWorldRow } from "./p89-pairs.ts";

export interface PairedClaimInput {
  claimId: string;
  rows: readonly PairedWorldRow[];
  declaredDelta: number;
  declaredLower95: number;
  minDelta?: number;
  requirePositiveLower95?: boolean;
}

export interface PairedClaimVerdict {
  claimId: string;
  ok: boolean;
  recomputedDelta: number;
  recomputedLower95: number;
  errors: string[];
}

export interface PairedClaimRosterResult {
  ok: boolean;
  verdicts: PairedClaimVerdict[];
}

const DRIFT_TOLERANCE = 1e-6;
const SHARD_ONLY_KEYS = [
  "shard",
  "shards",
  "shardMeans",
  "shardResults",
  "summary",
] as const;

function drifts(claimed: number, recomputed: number): boolean {
  return (
    !Number.isFinite(claimed) ||
    !Number.isFinite(recomputed) ||
    Math.abs(claimed - recomputed) > DRIFT_TOLERANCE
  );
}

function hasShardSummaryOnly(record: Record<string, unknown>): boolean {
  const rows = record["rows"];
  if (Array.isArray(rows) && rows.length > 0) return false;
  return SHARD_ONLY_KEYS.some((key) =>
    Object.prototype.hasOwnProperty.call(record, key),
  );
}

export function verifyPairedClaimRoster(
  claims: readonly PairedClaimInput[],
): PairedClaimRosterResult {
  if (!Array.isArray(claims)) return { ok: false, verdicts: [] };
  const verdicts: PairedClaimVerdict[] = [];
  const seenClaimIds = new Set<string>();

  for (const rawClaim of claims) {
    const record: Record<string, unknown> =
      rawClaim !== null && typeof rawClaim === "object"
        ? (rawClaim as unknown as Record<string, unknown>)
        : {};
    const claimId = typeof record["claimId"] === "string" ? record["claimId"] : "";
    const rows = record["rows"];
    const rowsPresent = Array.isArray(rows) && rows.length > 0;
    const declaredDelta = record["declaredDelta"];
    const declaredLower95 = record["declaredLower95"];
    const minDelta = record["minDelta"];
    const requirePositiveLower95 = record["requirePositiveLower95"];
    const errors: string[] = [];

    const normalizedClaimId = claimId.trim();
    if (normalizedClaimId.length === 0) {
      errors.push("claim: missing or blank claimId");
    } else if (seenClaimIds.has(normalizedClaimId)) {
      errors.push(`claim: duplicate claimId "${claimId}"`);
    } else {
      seenClaimIds.add(normalizedClaimId);
    }

    if (!rowsPresent) {
      errors.push(
        hasShardSummaryOnly(record)
          ? "rows: shard-only summary cannot replace missing raw rows"
          : "rows: missing raw rows",
      );
    }
    if (typeof declaredDelta !== "number" || !Number.isFinite(declaredDelta)) {
      errors.push("declaredDelta: must be finite");
    }
    if (typeof declaredLower95 !== "number" || !Number.isFinite(declaredLower95)) {
      errors.push("declaredLower95: must be finite");
    }
    if (
      minDelta !== undefined &&
      (typeof minDelta !== "number" || !Number.isFinite(minDelta))
    ) {
      errors.push("minDelta: must be finite when supplied");
    }
    if (
      requirePositiveLower95 !== undefined &&
      typeof requirePositiveLower95 !== "boolean"
    ) {
      errors.push("requirePositiveLower95: must be boolean when supplied");
    }

    let recomputedDelta = Number.NaN;
    let recomputedLower95 = Number.NaN;
    if (rowsPresent && Array.isArray(rows)) {
      try {
        const recomputed = pairedWorlds(rows as readonly PairedWorldRow[]);
        recomputedDelta = recomputed.delta;
        recomputedLower95 = recomputed.lower;
        if (
          !Number.isFinite(recomputedDelta) ||
          !Number.isFinite(recomputedLower95)
        ) {
          errors.push("rows: recomputation produced non-finite results");
        }
        if (
          typeof declaredDelta === "number" &&
          Number.isFinite(declaredDelta) &&
          drifts(declaredDelta, recomputedDelta)
        ) {
          errors.push(
            `delta: declared ${declaredDelta} drifts from recomputed ${recomputedDelta} beyond ${DRIFT_TOLERANCE}`,
          );
        }
        if (
          typeof declaredLower95 === "number" &&
          Number.isFinite(declaredLower95) &&
          drifts(declaredLower95, recomputedLower95)
        ) {
          errors.push(
            `lower95: declared ${declaredLower95} drifts from recomputed ${recomputedLower95} beyond ${DRIFT_TOLERANCE}`,
          );
        }
        if (
          typeof minDelta === "number" &&
          Number.isFinite(minDelta) &&
          !(recomputedDelta >= minDelta)
        ) {
          errors.push(`minDelta: recomputed delta ${recomputedDelta} is below ${minDelta}`);
        }
        if (requirePositiveLower95 === true && !(recomputedLower95 > 0)) {
          errors.push(`lower95: recomputed lower95 ${recomputedLower95} is not positive`);
        }
      } catch (error) {
        errors.push(
          `rows: invalid raw rows: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    verdicts.push({ claimId, ok: errors.length === 0, recomputedDelta, recomputedLower95, errors });
  }

  return {
    ok: verdicts.length > 0 && verdicts.every((verdict) => verdict.ok),
    verdicts,
  };
}
