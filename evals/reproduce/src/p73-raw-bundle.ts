/**
 * Deterministic, offline raw row -> linked bundle builder.
 *
 * The bundle starts from raw per-item rows grouped into shards. Shard
 * completeness (indices `0..totalShards-1` for each track+arm run), candidate
 * tree identity, per-track metadata, query identity and row shapes are all
 * validated. Counts and mean score are always recomputed from the raw rows;
 * declared summaries are never trusted.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { canonicalJson, sha256Hex } from "../../credibility/src/manifest.ts";

/* ------------------------------------------------------------------ schema */

export const P73_RAW_BUNDLE_SCHEMA = "cortex/p73-raw-bundle@1" as const;

export interface RawItemRow {
  trackId: string;
  arm: string;
  queryId: string;
  clusterId: string;
  budget: number;
  trial: number;
  status: "pass" | "fail" | "skip" | "timeout" | "unavailable";
  score: number;
  latencyMs: number;
  serializedTokens?: number;
  totalTokens?: number;
  artifactDigest?: string;
  metadata?: Record<string, unknown>;
}

export interface RawShardInput {
  shardIndex: number;
  totalShards: number;
  suiteId: string;
  trackId: string;
  arm: string;
  candidateTree: string;
  splitHash: string;
  datasetSha256: string;
  argv: readonly string[];
  cacheOff: boolean;
  modelRevisions: Record<string, string>;
  rows: readonly RawItemRow[];
}

export interface RawBundleBuildInput {
  bundleId: string;
  expectedCandidateTree: string;
  expectedPackageDigest: string;
  referenceTreeDigests: Record<string, string>;
  shards: readonly RawShardInput[];
  summaryOnlyRejected?: boolean;
}

export interface RawTrackProvenance {
  trackId: string;
  suiteId: string;
  splitHash: string;
  datasetSha256: string;
  expectedShards: number;
  receivedShards: number;
  uniqueQueryIds: string[];
  duplicateQueryIds: string[];
  counts: {
    pass: number;
    fail: number;
    skip: number;
    timeout: number;
    unavailable: number;
    total: number;
  };
  meanScore: number;
  rawArtifactSha256: string;
}

export interface RawBundleBuildResult {
  schema: typeof P73_RAW_BUNDLE_SCHEMA;
  ok: boolean;
  bundleId: string;
  candidateTree: string;
  packageDigest: string;
  tracks: Record<string, RawTrackProvenance>;
  errors: Array<{ code: string; trackId?: string; message: string }>;
  manifestSha256: string;
}

type BundleError = { code: string; trackId?: string; message: string };

const RAW_STATUSES = [
  "pass",
  "fail",
  "skip",
  "timeout",
  "unavailable",
] as const;
type RawStatus = (typeof RAW_STATUSES)[number];
const RAW_STATUS_SET = new Set<string>(RAW_STATUSES);

const ERROR_CODES = {
  noShards: "no_shards",
  invalidShard: "invalid_shard",
  invalidTotalShards: "invalid_total_shards",
  invalidShardIndex: "invalid_shard_index",
  inconsistentTotalShards: "inconsistent_total_shards",
  staleCandidateTree: "stale_candidate_tree",
  missingShard: "missing_shard",
  duplicateShard: "duplicate_shard",
  invalidShardMetadata: "invalid_shard_metadata",
  inconsistentTrackMetadata: "inconsistent_track_metadata",
  duplicateQueryId: "duplicate_query_id",
  summaryOnly: "summary_only",
  summaryOnlyEmptyRows: "summary_only",
  summaryOnlyPlaceholderId: "summary_only",
  invalidRow: "invalid_row",
  rowShardMismatch: "row_shard_mismatch",
  invalidBundleInput: "invalid_bundle_input",
} as const;

const SUMMARY_PLACEHOLDER_EXACT = new Set([
  "suite",
  "suites",
  "suite-summary",
  "suite_summary",
  "suitessummary",
  "suite-level",
  "suite_level",
  "suitelevel",
  "summary",
  "summaries",
  "total",
  "totals",
  "aggregate",
  "aggregated",
  "overall",
  "all",
  "all-queries",
  "all_queries",
  "allqueries",
  "placeholder",
  "placeholder-id",
  "placeholder_id",
  "rollup",
  "roll-up",
  "roll_up",
  "receipt",
  "result",
  "results",
  "mean",
  "average",
  "avg",
  "score",
  "scores",
  "unknown",
  "null",
  "undefined",
  "n/a",
  "na",
]);

/* ----------------------------------------------------------------- helpers */

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function makeError(
  code: string,
  message: string,
  trackId?: string,
): BundleError {
  return trackId !== undefined
    ? { code, trackId, message }
    : { code, message };
}

function safeCanonical(value: unknown): string {
  try {
    return canonicalJson(value);
  } catch {
    try {
      return JSON.stringify(value) ?? "null";
    } catch {
      return "null";
    }
  }
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function sortRowsForArtifact(rows: readonly RawItemRow[]): RawItemRow[] {
  return [...rows].sort((left, right) => {
    const leftRow = left as unknown;
    const rightRow = right as unknown;
    const leftQuery = isRecord(leftRow) ? safeString(leftRow.queryId) : "";
    const rightQuery = isRecord(rightRow) ? safeString(rightRow.queryId) : "";
    const byQuery = compareStrings(leftQuery, rightQuery);
    if (byQuery !== 0) return byQuery;
    return compareStrings(safeCanonical(leftRow), safeCanonical(rightRow));
  });
}

function safeFileStem(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return cleaned.length > 0 ? cleaned : "track";
}

/**
 * Detects suite-level ids that stand in for whole-suite summaries rather than
 * per-item identities (for example `suite:ladder`, `summary`, or the suite id
 * itself).
 */
function isSuiteLevelPlaceholderId(
  queryId: string,
  context: { suiteId: string; trackId: string; arm: string },
): boolean {
  const trimmed = queryId.trim();
  if (trimmed.length === 0) return true;
  const lower = trimmed.toLowerCase();
  const suite = context.suiteId.trim().toLowerCase();
  const track = context.trackId.trim().toLowerCase();
  const arm = context.arm.trim().toLowerCase();

  if (suite.length > 0 && lower === suite) return true;
  if (track.length > 0 && lower === track) return true;
  if (arm.length > 0 && lower === arm) return true;

  if (SUMMARY_PLACEHOLDER_EXACT.has(lower)) return true;
  const stripped = lower.replace(/^[_\-.:/]+|[_\-.:/]+$/gu, "");
  if (SUMMARY_PLACEHOLDER_EXACT.has(stripped)) return true;

  if (/^suite[_\-/.]?level(?:$|[:_\-/.])/u.test(lower)) return true;
  if (
    /^(?:suite|summary|total|totals|aggregate|overall|placeholder|rollup)(?:[:_\-/.]|$)/u.test(
      lower,
    )
  ) {
    return true;
  }
  if (
    /(?:^|[:_\-/.])(?:summary|summaries|placeholder|aggregate|overall|rollup)(?:[:_\-/.]|$)/u.test(
      lower,
    )
  ) {
    return true;
  }
  if (
    /(?:^|[:_\-/.])(?:total|totals|mean|average|avg)(?:$|[:_\-/.])/u.test(lower)
  ) {
    return true;
  }
  if (suite.length > 0) {
    for (const separator of [":", "/", "."]) {
      if (lower.startsWith(`${suite}${separator}`)) {
        const rest = lower.slice(suite.length + 1);
        if (
          rest.length === 0 ||
          SUMMARY_PLACEHOLDER_EXACT.has(rest) ||
          /^(?:summary|total|totals|aggregate|overall|all|suite|rollup|rows?)(?:$|[:_\-/.])/u.test(
            rest,
          )
        ) {
          return true;
        }
      }
    }
    if (
      lower === `${suite}-summary` ||
      lower === `${suite}_summary` ||
      lower === `${suite}-total` ||
      lower === `${suite}_total` ||
      lower === `${suite}-aggregate` ||
      lower === `${suite}_aggregate`
    ) {
      return true;
    }
  }
  return false;
}

/* ------------------------------------------------------- completeness check */

export function verifyRawShardCompleteness(
  shards: readonly RawShardInput[],
  expectedTree: string,
): { ok: boolean; errors: Array<{ code: string; trackId?: string; message: string }> } {
  const errors: BundleError[] = [];
  if (!Array.isArray(shards) || shards.length === 0) {
    return {
      ok: false,
      errors: [makeError(ERROR_CODES.noShards, "no raw shards supplied")],
    };
  }

  interface GroupEntry {
    shard: RawShardInput;
    order: number;
  }
  const groups = new Map<
    string,
    { trackId: string; arm: string; entries: GroupEntry[] }
  >();

  shards.forEach((rawShard, order) => {
    const shard = rawShard as unknown;
    if (!isRecord(shard)) {
      errors.push(
        makeError(
          ERROR_CODES.invalidShard,
          `shard at position ${order} is not an object`,
        ),
      );
      return;
    }
    const trackId = safeString(shard.trackId).trim();
    const arm = safeString(shard.arm).trim();
    if (trackId.length === 0) {
      errors.push(
        makeError(
          ERROR_CODES.invalidShard,
          `shard at position ${order} is missing a non-empty trackId`,
        ),
      );
    }
    if (arm.length === 0) {
      errors.push(
        makeError(
          ERROR_CODES.invalidShard,
          `shard at position ${order} is missing a non-empty arm`,
          trackId.length > 0 ? trackId : undefined,
        ),
      );
    }
    const typed = rawShard as RawShardInput;
    const key = JSON.stringify([trackId, arm]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        trackId: trackId.length > 0 ? trackId : "",
        arm: arm.length > 0 ? arm : "",
        entries: [{ shard: typed, order }],
      });
    } else {
      group.entries.push({ shard: typed, order });
    }
  });

  const groupKeys = [...groups.keys()].sort(compareStrings);
  for (const key of groupKeys) {
    const group = groups.get(key)!;
    const trackId =
      group.trackId.length > 0 ? group.trackId : undefined;
    const label =
      group.trackId.length > 0 || group.arm.length > 0
        ? `${group.trackId || "<unknown>"}/${group.arm || "<unknown>"}`
        : "<unknown>";

    const entries = [...group.entries].sort((left, right) => {
      const leftShard = left.shard as unknown as Record<string, unknown>;
      const rightShard = right.shard as unknown as Record<string, unknown>;
      const leftIndex = isFiniteNumber(leftShard.shardIndex)
        ? leftShard.shardIndex
        : Number.MAX_SAFE_INTEGER;
      const rightIndex = isFiniteNumber(rightShard.shardIndex)
        ? rightShard.shardIndex
        : Number.MAX_SAFE_INTEGER;
      if (leftIndex !== rightIndex) return leftIndex - rightIndex;
      return left.order - right.order;
    });

    const validTotals = new Set<number>();
    const seenIndices = new Map<number, number>();
    for (const entry of entries) {
      const shard = entry.shard as unknown as Record<string, unknown>;
      const totalShards = shard.totalShards;
      const shardIndex = shard.shardIndex;
      const candidateTree = safeString(shard.candidateTree);

      if (candidateTree !== expectedTree) {
        errors.push(
          makeError(
            ERROR_CODES.staleCandidateTree,
            `${label} shard at position ${entry.order} has stale candidateTree ${JSON.stringify(
              candidateTree,
            )}; expected ${JSON.stringify(expectedTree)}`,
            trackId,
          ),
        );
      }

      const totalValid =
        isFiniteNumber(totalShards) &&
        Number.isInteger(totalShards) &&
        totalShards > 0;
      if (!totalValid) {
        errors.push(
          makeError(
            ERROR_CODES.invalidTotalShards,
            `${label} shard at position ${entry.order} has invalid totalShards ${JSON.stringify(
              totalShards,
            )}`,
            trackId,
          ),
        );
      } else {
        validTotals.add(totalShards as number);
      }

      const indexValid =
        isFiniteNumber(shardIndex) &&
        Number.isInteger(shardIndex) &&
        shardIndex >= 0 &&
        (totalValid ? shardIndex < (totalShards as number) : true);
      if (!indexValid) {
        errors.push(
          makeError(
            ERROR_CODES.invalidShardIndex,
            `${label} shard at position ${entry.order} has invalid shardIndex ${JSON.stringify(
              shardIndex,
            )} for totalShards ${JSON.stringify(totalShards)}`,
            trackId,
          ),
        );
        continue;
      }
      const indexNumber = shardIndex as number;
      const previous = seenIndices.get(indexNumber) ?? 0;
      seenIndices.set(indexNumber, previous + 1);
      if (previous > 0) {
        errors.push(
          makeError(
            ERROR_CODES.duplicateShard,
            `${label} has duplicate shardIndex ${indexNumber} (seen ${
              previous + 1
            } times)`,
            trackId,
          ),
        );
      }
    }

    if (validTotals.size > 1) {
      const totals = [...validTotals].sort((a, b) => a - b);
      errors.push(
        makeError(
          ERROR_CODES.inconsistentTotalShards,
          `${label} shards disagree on totalShards: ${totals.join(", ")}`,
          trackId,
        ),
      );
    }
    if (validTotals.size > 0) {
      const expectedTotal = Math.max(...validTotals);
      for (let index = 0; index < expectedTotal; index += 1) {
        if (!seenIndices.has(index)) {
          errors.push(
            makeError(
              ERROR_CODES.missingShard,
              `${label} is missing shardIndex ${index} of ${expectedTotal}`,
              trackId,
            ),
          );
        }
      }
    }

    // Row-level completeness: raw item rows must exist (not summary-only),
    // use per-item identities, and never repeat a queryId inside track+arm.
    const seenQueryIdsByArm = new Map<string, Map<string, number>>();
    for (const entry of entries) {
      const shardRaw = entry.shard as unknown as Record<string, unknown>;
      const arm = safeString(shardRaw.arm);
      const suiteId = safeString(shardRaw.suiteId);
      const shardTrackId = safeString(shardRaw.trackId);
      const rows = Array.isArray(shardRaw.rows) ? shardRaw.rows : [];
      if (rows.length === 0) {
        errors.push(
          makeError(
            ERROR_CODES.summaryOnly,
            `${label} shard at position ${entry.order} has no raw rows (summary-only input)`,
            trackId,
          ),
        );
      }
      for (const rawRow of rows) {
        if (!isRecord(rawRow)) continue;
        const queryId = isNonEmptyString(rawRow.queryId)
          ? rawRow.queryId.trim()
          : "";
        if (queryId.length === 0) continue;
        if (
          isSuiteLevelPlaceholderId(queryId, {
            suiteId: suiteId.length > 0 ? suiteId : group.trackId,
            trackId: shardTrackId.length > 0 ? shardTrackId : group.trackId,
            arm,
          })
        ) {
          errors.push(
            makeError(
              ERROR_CODES.summaryOnly,
              `${label} has suite-level placeholder queryId ${JSON.stringify(
                queryId,
              )} (summary-only input)`,
              trackId,
            ),
          );
        }
        let perArm = seenQueryIdsByArm.get(arm);
        if (perArm === undefined) {
          perArm = new Map<string, number>();
          seenQueryIdsByArm.set(arm, perArm);
        }
        perArm.set(queryId, (perArm.get(queryId) ?? 0) + 1);
      }
    }
    const sortedArms = [...seenQueryIdsByArm.keys()].sort(compareStrings);
    for (const arm of sortedArms) {
      const perArm = seenQueryIdsByArm.get(arm)!;
      const queryIds = [...perArm.keys()].sort(compareStrings);
      for (const queryId of queryIds) {
        const occurrences = perArm.get(queryId) ?? 0;
        if (occurrences > 1) {
          errors.push(
            makeError(
              ERROR_CODES.duplicateQueryId,
              `${label} arm ${arm || "<unknown>"} has duplicate queryId ${JSON.stringify(
                queryId,
              )} (${occurrences} occurrences)`,
              trackId,
            ),
          );
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/* ---------------------------------------------------------------- build */

interface RawArtifactData {
  relPath: string;
  json: string;
}

function validateShardMetadataFields(
  shard: RawShardInput,
  label: string,
  trackId: string,
  errors: BundleError[],
): void {
  const raw = shard as unknown as Record<string, unknown>;
  const problems: string[] = [];
  for (const field of ["suiteId", "splitHash", "datasetSha256", "candidateTree"] as const) {
    if (!isNonEmptyString(raw[field])) {
      problems.push(`${field} must be a non-empty string`);
    }
  }
  if (!Array.isArray(raw.argv) || !raw.argv.every((entry) => typeof entry === "string")) {
    problems.push("argv must be a string array");
  }
  if (typeof raw.cacheOff !== "boolean") {
    problems.push("cacheOff must be a boolean");
  }
  if (
    !isRecord(raw.modelRevisions) ||
    !Object.values(raw.modelRevisions).every((entry) => typeof entry === "string")
  ) {
    problems.push("modelRevisions must be a string map");
  }
  if (problems.length > 0) {
    errors.push(
      makeError(
        ERROR_CODES.invalidShardMetadata,
        `${label}: ${problems.join("; ")}`,
        trackId,
      ),
    );
  }
}

export function buildRawLinkedBundle(
  input: RawBundleBuildInput,
  options?: { outDir?: string },
): RawBundleBuildResult {
  const errors: BundleError[] = [];
  const shards: readonly RawShardInput[] = Array.isArray(input.shards)
    ? input.shards
    : [];
  const expectedCandidateTree = isNonEmptyString(input.expectedCandidateTree)
    ? input.expectedCandidateTree
    : "";
  const expectedPackageDigest = isNonEmptyString(input.expectedPackageDigest)
    ? input.expectedPackageDigest
    : "";

  if (!isNonEmptyString(input.bundleId)) {
    errors.push(
      makeError(
        ERROR_CODES.invalidBundleInput,
        "bundleId must be a non-empty string",
      ),
    );
  }
  if (expectedCandidateTree.length === 0) {
    errors.push(
      makeError(
        ERROR_CODES.invalidBundleInput,
        "expectedCandidateTree must be a non-empty string",
      ),
    );
  }
  if (expectedPackageDigest.length === 0) {
    errors.push(
      makeError(
        ERROR_CODES.invalidBundleInput,
        "expectedPackageDigest must be a non-empty string",
      ),
    );
  }
  if (input.summaryOnlyRejected === true) {
    errors.push(
      makeError(
        ERROR_CODES.summaryOnly,
        "summary-only bundle input rejected",
      ),
    );
  }

  const completeness = verifyRawShardCompleteness(
    shards,
    expectedCandidateTree,
  );
  errors.push(...completeness.errors);

  interface TrackEntry {
    shard: RawShardInput;
    order: number;
  }
  const trackShards = new Map<string, TrackEntry[]>();
  shards.forEach((rawShard, order) => {
    const shard = rawShard as unknown;
    if (!isRecord(shard)) return;
    const trackId = safeString(shard.trackId);
    if (trackId.length === 0) return;
    const entry = trackShards.get(trackId);
    if (entry === undefined) {
      trackShards.set(trackId, [{ shard: rawShard as RawShardInput, order }]);
    } else {
      entry.push({ shard: rawShard as RawShardInput, order });
    }
  });

  const tracks: Record<string, RawTrackProvenance> = {};
  const rawArtifactsData = new Map<string, RawArtifactData>();
  const rawArtifactsManifest: Record<string, { path: string; sha256: string }> = {};
  const usedPaths = new Set<string>();

  const sortedTrackIds = [...trackShards.keys()].sort(compareStrings);
  for (const trackId of sortedTrackIds) {
    const entries = [...trackShards.get(trackId)!].sort((left, right) => {
      const leftShard = left.shard as unknown as Record<string, unknown>;
      const rightShard = right.shard as unknown as Record<string, unknown>;
      const byArm = compareStrings(
        safeString(leftShard.arm),
        safeString(rightShard.arm),
      );
      if (byArm !== 0) return byArm;
      const leftIndex = isFiniteNumber(leftShard.shardIndex)
        ? leftShard.shardIndex
        : Number.MAX_SAFE_INTEGER;
      const rightIndex = isFiniteNumber(rightShard.shardIndex)
        ? rightShard.shardIndex
        : Number.MAX_SAFE_INTEGER;
      if (leftIndex !== rightIndex) return leftIndex - rightIndex;
      return left.order - right.order;
    });

    const first = entries[0]!.shard;
    const firstRaw = first as unknown as Record<string, unknown>;
    const firstSuiteId = safeString(firstRaw.suiteId);
    const firstSplitHash = safeString(firstRaw.splitHash);
    const firstDatasetSha256 = safeString(firstRaw.datasetSha256);

    for (const entry of entries) {
      validateShardMetadataFields(
        entry.shard,
        `track ${trackId}/${safeString((entry.shard as unknown as Record<string, unknown>).arm) || "<unknown>"} shard ${entry.order}`,
        trackId,
        errors,
      );
    }

    const mismatchedFields: string[] = [];
    for (const entry of entries) {
      const raw = entry.shard as unknown as Record<string, unknown>;
      if (safeString(raw.suiteId) !== firstSuiteId) mismatchedFields.push("suiteId");
      if (safeString(raw.splitHash) !== firstSplitHash) mismatchedFields.push("splitHash");
      if (safeString(raw.datasetSha256) !== firstDatasetSha256) {
        mismatchedFields.push("datasetSha256");
      }
    }
    if (mismatchedFields.length > 0) {
      const fields = [...new Set(mismatchedFields)].sort(compareStrings);
      errors.push(
        makeError(
          ERROR_CODES.inconsistentTrackMetadata,
          `track ${trackId} shards disagree on ${fields.join(", ")}`,
          trackId,
        ),
      );
    }

    const expectedByArm = new Map<string, number>();
    for (const entry of entries) {
      const raw = entry.shard as unknown as Record<string, unknown>;
      const arm = safeString(raw.arm);
      const totalShards = raw.totalShards;
      if (
        isFiniteNumber(totalShards) &&
        Number.isInteger(totalShards) &&
        totalShards > 0
      ) {
        const previous = expectedByArm.get(arm) ?? 0;
        if ((totalShards as number) > previous) {
          expectedByArm.set(arm, totalShards as number);
        }
      }
    }
    let expectedShards = 0;
    for (const total of expectedByArm.values()) expectedShards += total;

    const counts: RawTrackProvenance["counts"] = {
      pass: 0,
      fail: 0,
      skip: 0,
      timeout: 0,
      unavailable: 0,
      total: 0,
    };
    let scoredCount = 0;
    let scoreSum = 0;
    const allQueryIds = new Set<string>();
    const armSeen = new Map<string, Map<string, number>>();
    const duplicateIds = new Set<string>();

    for (const entry of entries) {
      const shard = entry.shard;
      const shardRaw = shard as unknown as Record<string, unknown>;
      const shardTrackId = safeString(shardRaw.trackId);
      const shardArm = safeString(shardRaw.arm);
      const shardSuiteId = safeString(shardRaw.suiteId);
      const shardIndex = isFiniteNumber(shardRaw.shardIndex)
        ? shardRaw.shardIndex
        : entry.order;
      const rows: readonly unknown[] = Array.isArray(shardRaw.rows)
        ? (shardRaw.rows as readonly unknown[])
        : [];
      if (rows.length === 0) {
        errors.push(
          makeError(
            ERROR_CODES.summaryOnlyEmptyRows,
            `track ${trackId}/${shardArm || "<unknown>"} shard ${shardIndex} has no raw rows (summary-only input)`,
            trackId,
          ),
        );
      }

      rows.forEach((rawRow, rowIndex) => {
        counts.total += 1;
        const label = `track ${trackId}/${shardArm || "<unknown>"} shard ${shardIndex} row ${rowIndex}`;
        if (!isRecord(rawRow)) {
          errors.push(
            makeError(
              ERROR_CODES.invalidRow,
              `${label} is not an object`,
              trackId,
            ),
          );
          return;
        }
        const rowProblems: string[] = [];

        const rowTrackId = rawRow.trackId;
        if (!isNonEmptyString(rowTrackId)) {
          rowProblems.push("trackId must be a non-empty string");
        } else if (rowTrackId !== shardTrackId) {
          errors.push(
            makeError(
              ERROR_CODES.rowShardMismatch,
              `${label} row trackId ${JSON.stringify(rowTrackId)} differs from shard trackId ${JSON.stringify(shardTrackId)}`,
              trackId,
            ),
          );
        }

        const rowArm = rawRow.arm;
        if (!isNonEmptyString(rowArm)) {
          rowProblems.push("arm must be a non-empty string");
        } else if (rowArm !== shardArm) {
          errors.push(
            makeError(
              ERROR_CODES.rowShardMismatch,
              `${label} row arm ${JSON.stringify(rowArm)} differs from shard arm ${JSON.stringify(shardArm)}`,
              trackId,
            ),
          );
        }

        const queryIdRaw = rawRow.queryId;
        const queryId = isNonEmptyString(queryIdRaw)
          ? queryIdRaw.trim()
          : "";
        if (queryId.length === 0) {
          rowProblems.push("queryId must be a non-empty string");
        } else {
          if (
            isSuiteLevelPlaceholderId(queryId, {
              suiteId: shardSuiteId.length > 0 ? shardSuiteId : firstSuiteId,
              trackId: shardTrackId.length > 0 ? shardTrackId : trackId,
              arm: shardArm,
            })
          ) {
            errors.push(
              makeError(
                ERROR_CODES.summaryOnlyPlaceholderId,
                `${label} has suite-level placeholder queryId ${JSON.stringify(queryId)} (summary-only input)`,
                trackId,
              ),
            );
          }
          allQueryIds.add(queryId);
          let perArm = armSeen.get(shardArm);
          if (perArm === undefined) {
            perArm = new Map<string, number>();
            armSeen.set(shardArm, perArm);
          }
          const occurrence = (perArm.get(queryId) ?? 0) + 1;
          perArm.set(queryId, occurrence);
          if (occurrence > 1) duplicateIds.add(queryId);
        }

        if (!isNonEmptyString(rawRow.clusterId)) {
          rowProblems.push("clusterId must be a non-empty string");
        }
        if (!isFiniteNumber(rawRow.budget) || rawRow.budget < 0) {
          rowProblems.push("budget must be a non-negative finite number");
        }
        if (!isNonNegativeInteger(rawRow.trial)) {
          rowProblems.push("trial must be a non-negative integer");
        }
        const status = rawRow.status;
        const statusValid =
          typeof status === "string" && RAW_STATUS_SET.has(status);
        if (!statusValid) {
          rowProblems.push(`status must be one of ${RAW_STATUSES.join(", ")}`);
        }
        if (!isFiniteNumber(rawRow.score)) {
          rowProblems.push("score must be a finite number");
        }
        if (!isFiniteNumber(rawRow.latencyMs) || rawRow.latencyMs < 0) {
          rowProblems.push("latencyMs must be a non-negative finite number");
        }
        for (const field of ["serializedTokens", "totalTokens"] as const) {
          const value = rawRow[field];
          if (
            value !== undefined &&
            (!isFiniteNumber(value) || value < 0)
          ) {
            rowProblems.push(
              `${field} must be a non-negative finite number when present`,
            );
          }
        }
        if (
          rawRow.artifactDigest !== undefined &&
          !isNonEmptyString(rawRow.artifactDigest)
        ) {
          rowProblems.push("artifactDigest must be a non-empty string when present");
        }
        if (rawRow.metadata !== undefined && !isRecord(rawRow.metadata)) {
          rowProblems.push("metadata must be an object when present");
        }

        if (rowProblems.length > 0) {
          errors.push(
            makeError(
              ERROR_CODES.invalidRow,
              `${label}: ${rowProblems.join("; ")}`,
              trackId,
            ),
          );
        }

        if (statusValid) {
          counts[status as RawStatus] += 1;
          if (
            (status === "pass" || status === "fail") &&
            isFiniteNumber(rawRow.score)
          ) {
            scoreSum += rawRow.score;
            scoredCount += 1;
          }
        }
      });
    }

    const duplicateQueryIds = [...duplicateIds].sort(compareStrings);
    for (const queryId of duplicateQueryIds) {
      const arms = [...armSeen.entries()]
        .filter(([, ids]) => (ids.get(queryId) ?? 0) > 1)
        .map(([arm]) => arm || "<unknown>")
        .sort(compareStrings);
      errors.push(
        makeError(
          ERROR_CODES.duplicateQueryId,
          `track ${trackId} arm(s) ${arms.join(", ")} duplicate queryId ${JSON.stringify(
            queryId,
          )}`,
          trackId,
        ),
      );
    }

    const rawPayload = {
      trackId,
      suiteId: firstSuiteId,
      splitHash: firstSplitHash,
      datasetSha256: firstDatasetSha256,
      shards: entries.map((entry) => {
        const raw = entry.shard as unknown as Record<string, unknown>;
        const rows = Array.isArray(raw.rows)
          ? (raw.rows as RawItemRow[])
          : [];
        return {
          shardIndex: entry.shard.shardIndex,
          totalShards: entry.shard.totalShards,
          suiteId: safeString(raw.suiteId),
          trackId: safeString(raw.trackId),
          arm: safeString(raw.arm),
          candidateTree: safeString(raw.candidateTree),
          splitHash: safeString(raw.splitHash),
          datasetSha256: safeString(raw.datasetSha256),
          argv: Array.isArray(raw.argv)
            ? (raw.argv as unknown[]).filter(
                (item): item is string => typeof item === "string",
              )
            : [],
          cacheOff: raw.cacheOff === true,
          modelRevisions: isRecord(raw.modelRevisions)
            ? raw.modelRevisions
            : {},
          rows: sortRowsForArtifact(rows),
        };
      }),
    };
    const rawJson = safeCanonical(rawPayload);
    const rawArtifactSha256 = sha256Hex(rawJson);

    const provenance: RawTrackProvenance = {
      trackId,
      suiteId: firstSuiteId,
      splitHash: firstSplitHash,
      datasetSha256: firstDatasetSha256,
      expectedShards,
      receivedShards: entries.length,
      uniqueQueryIds: [...allQueryIds].sort(compareStrings),
      duplicateQueryIds,
      counts,
      meanScore: scoredCount > 0 ? scoreSum / scoredCount : 0,
      rawArtifactSha256,
    };
    tracks[trackId] = provenance;

    let relPath = `raw/${safeFileStem(trackId)}.json`;
    let suffix = 1;
    while (usedPaths.has(relPath)) {
      relPath = `raw/${safeFileStem(trackId)}-${suffix}.json`;
      suffix += 1;
    }
    usedPaths.add(relPath);
    rawArtifactsData.set(trackId, { relPath, json: rawJson });
    rawArtifactsManifest[trackId] = {
      path: relPath,
      sha256: rawArtifactSha256,
    };
  }

  const ok = errors.length === 0;
  const manifestBody = {
    schema: P73_RAW_BUNDLE_SCHEMA,
    bundleId: input.bundleId,
    candidateTree: expectedCandidateTree,
    packageDigest: expectedPackageDigest,
    referenceTreeDigests: isRecord(input.referenceTreeDigests)
      ? input.referenceTreeDigests
      : {},
    tracks,
    rawArtifacts: rawArtifactsManifest,
    errors,
    ok,
  };
  const manifestSha256 = sha256Hex(safeCanonical(manifestBody));

  if (ok && options?.outDir !== undefined) {
    const outDir = options.outDir;
    mkdirSync(join(outDir, "raw"), { recursive: true });
    for (const trackId of sortedTrackIds) {
      const artifact = rawArtifactsData.get(trackId);
      if (artifact === undefined) continue;
      writeFileSync(join(outDir, artifact.relPath), artifact.json);
    }
    const manifestWithDigest = {
      ...manifestBody,
      manifestSha256,
    };
    writeFileSync(
      join(outDir, "manifest.json"),
      `${JSON.stringify(manifestWithDigest, null, 2)}\n`,
    );
  }

  return {
    schema: P73_RAW_BUNDLE_SCHEMA,
    ok,
    bundleId: input.bundleId,
    candidateTree: expectedCandidateTree,
    packageDigest: expectedPackageDigest,
    tracks,
    errors,
    manifestSha256,
  };
}
