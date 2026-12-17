/**
 * Cross-lingual rank-inversion and stored-vector drift diagnostics.
 *
 * Wave 45 (Group B-07) causal forensics for the `crosslingual_semantic`
 * composite drop between the Dec 11 (`2f7e6bd`) and Dec 17 (`d2bcf9f`) ladder
 * receipts:
 *
 *  - `analyzeRankInversions(beforeRecords, afterRecords, suiteFilter?)` pairs
 *    two `queries.json` dumps on exact `(suite, queryId)` keys and detects
 *    exact rank-1↔2 inversions (e.g. a gold `:en` passage displaced by its
 *    same-topic `:de` distractor). It separates Tier C from Tier D, records
 *    whether Recall@5 stayed 100%, correlates each inversion with the router
 *    route (`routed_fast` vs `escalated`), and renders a public-safe Markdown
 *    report.
 *
 *  - `inspectCrosslingualVectors(beforeSqlitePath, afterSqlitePath)` opens two
 *    archived SQLite snapshots strictly read-only and compares the stored
 *    `evidence_vectors` (the dedicated table when present, otherwise the
 *    `vectors` table filtered to `owner_type = 'evidence'`) for identical
 *    `evidence.id` rows. It reports byte identity, cosine similarity, L2 /
 *    max-coordinate drift, embedder/dim mismatches and evidence content-hash
 *    mismatches so upstream embedding nondeterminism is separated from a
 *    query-time ranking regression.
 *
 * CLI:
 *   bun run evals/tier-ladder/src/crosslingual-diag.ts \
 *     --before-queries <p> --after-queries <p> \
 *     [--before-sqlite <p> --after-sqlite <p>] \
 *     [--suite crosslingual_semantic|all|<suiteField>] \
 *     [--out <p>] [--json]
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { findLeaks } from "./report.ts";
import {
  TIER_ORDER,
  parseSuiteField,
  type QueryDumpRecord,
  type Route,
  type TierId,
} from "./reconcile-history.ts";

/* ---------------------------------------------------------------- constants */

const DELTA_EPSILON = 1e-6;
const DEFAULT_SUITE_FILTER = "crosslingual_semantic";
const MACHINE_PATH_PATTERN = /(?:^|[\s"'`(=])(?:\/(?:home|Users|root|tmp)\/|[A-Za-z]:\\)/mu;

export type InversionKind = "exact_rank1_rank2_swap" | "gold_rank1_to_rank2";
export type RouteClass = "routed_fast" | "escalated" | "unknown";
export type CrosslingualVerdict = "no_inversions" | "rank_inversion_only" | "recall_loss" | "no_pairs";

/* -------------------------------------------------------------- query types */

export interface RouteCounts {
  routedFast: number;
  escalated: number;
  unknown: number;
}

export interface CrosslingualInversionFinding {
  tier: TierId;
  suite: string;
  /** Raw `<tierId>/<suiteId>` field from the paired dumps. */
  suiteField: string;
  queryId: string;
  beforeScore: number;
  afterScore: number;
  scoreDelta: number;
  beforeTopIds: string[];
  afterTopIds: string[];
  goldIds: string[];
  /** 1-based rank of the first gold id, or null when it is absent from topIds. */
  beforeGoldRank: number | null;
  afterGoldRank: number | null;
  /** The new rank-1 id when it is not gold. */
  promotedId: string | null;
  /** The previous rank-1 id when it was displaced. */
  demotedId: string | null;
  inversionKind: InversionKind;
  /** True when the promoted id is a same-topic counterpart of the gold id (e.g. `:en` -> `:de`). */
  sameTopicDistractor: boolean;
  goldSuffix: string | null;
  promotedSuffix: string | null;
  recallAt5Before: number;
  recallAt5After: number;
  /** True when Recall@5 is 100 % both before and after for this query. */
  recallAt5StayedFull: boolean;
  goldStillInTop5: boolean;
  beforeRoute: Route | null;
  afterRoute: Route | null;
  routeClass: RouteClass;
}

export interface TierInversionSummary {
  tier: TierId;
  paired: number;
  goldQueries: number;
  inversions: number;
  exactRank1Rank2Swaps: number;
  goldRank1ToRank2Inversions: number;
  sameTopicDistractors: number;
  recallAt5BeforeMean: number;
  recallAt5AfterMean: number;
  recallAt5BeforeFull: boolean;
  recallAt5AfterFull: boolean;
  recallAt5StayedFull: boolean;
  recallAt5DroppedQueries: number;
  recallAt5RegressedQueries: number;
  recallAt5DroppedFromFullQueries: number;
  routeCounts: RouteCounts;
  invertedQueryIds: string[];
}

export interface CrosslingualAnalysisSummary {
  paired: number;
  goldQueries: number;
  inversions: number;
  exactRank1Rank2Swaps: number;
  goldRank1ToRank2Inversions: number;
  sameTopicDistractors: number;
  recallAt5BeforeMean: number;
  recallAt5AfterMean: number;
  recallAt5BeforeFull: boolean;
  recallAt5AfterFull: boolean;
  recallAt5StayedFull: boolean;
  recallAt5DroppedQueries: number;
  recallAt5RegressedQueries: number;
  recallAt5DroppedFromFullQueries: number;
  routeCounts: RouteCounts;
  meanInversionScoreDelta: number | null;
}

export interface CrosslingualAnalysisResult {
  suiteFilter: string | null;
  records: {
    before: number;
    after: number;
    matched: number;
    filteredOutBefore: number;
    filteredOutAfter: number;
    missingInAfter: number;
    missingInBefore: number;
  };
  verdict: CrosslingualVerdict;
  verdictRationale: string;
  summary: CrosslingualAnalysisSummary;
  byTier: TierInversionSummary[];
  inversions: CrosslingualInversionFinding[];
}

/* ------------------------------------------------------------- vector types */

export interface VectorDriftRow {
  evidenceId: string;
  beforeEmbedderId: string | null;
  afterEmbedderId: string | null;
  beforeDim: number;
  afterDim: number;
  floatBytesEqual: boolean;
  binaryBytesEqual: boolean | null;
  int8BytesEqual: boolean | null;
  cosine: number;
  l2Distance: number;
  maxAbsDiff: number;
  beforeNorm: number;
  afterNorm: number;
}

export type VectorDriftStatus =
  | "byte-identical"
  | "drifted"
  | "embedder-mismatch"
  | "dim-mismatch"
  | "no-common-vectors";

export interface CrosslingualVectorReport {
  status: VectorDriftStatus;
  vectorTable: string;
  commonVectors: number;
  onlyBefore: number;
  onlyAfter: number;
  byteIdenticalRows: number;
  driftedRows: number;
  embedderMismatchRows: number;
  dimMismatchRows: number;
  minCosine: number | null;
  medianCosine: number | null;
  meanCosine: number | null;
  maxCosineDrift: number | null;
  maxL2Distance: number | null;
  maxAbsDiff: number | null;
  evidenceCommonIds: number;
  evidenceContentHashMismatches: number;
  drifted: VectorDriftRow[];
}

/* --------------------------------------------------------------- utilities */

function round9(value: number): number {
  return Number(value.toFixed(9));
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function emptyRouteCounts(): RouteCounts {
  return { routedFast: 0, escalated: 0, unknown: 0 };
}

function routeClassOf(before: Route | null, after: Route | null): RouteClass {
  const effective = after ?? before;
  if (effective === "routed_fast") return "routed_fast";
  if (effective === "escalated") return "escalated";
  return "unknown";
}

function incrementRoute(counts: RouteCounts, routeClass: RouteClass): void {
  if (routeClass === "routed_fast") counts.routedFast += 1;
  else if (routeClass === "escalated") counts.escalated += 1;
  else counts.unknown += 1;
}

function firstGoldRank(topIds: readonly string[], goldIds: readonly string[]): number | null {
  if (goldIds.length === 0) return null;
  const gold = new Set(goldIds);
  for (let index = 0; index < topIds.length; index += 1) {
    const id = topIds[index];
    if (id !== undefined && gold.has(id)) return index + 1;
  }
  return null;
}

function recallAt5(topIds: readonly string[], goldIds: readonly string[]): number {
  if (goldIds.length === 0) return 1;
  const top5 = new Set(topIds.slice(0, 5));
  let hits = 0;
  for (const gold of new Set(goldIds)) {
    if (top5.has(gold)) hits += 1;
  }
  const uniqueGold = new Set(goldIds).size;
  return uniqueGold === 0 ? 1 : hits / uniqueGold;
}

function splitIdSuffix(id: string | null): { base: string; suffix: string } | null {
  if (id === null) return null;
  const index = id.lastIndexOf(":");
  if (index <= 0 || index === id.length - 1) return null;
  return { base: id.slice(0, index), suffix: id.slice(index + 1) };
}

function isSameTopicCounterpart(
  promotedId: string | null,
  goldIds: readonly string[],
): boolean {
  const promoted = splitIdSuffix(promotedId);
  if (!promoted) return false;
  for (const goldId of goldIds) {
    const gold = splitIdSuffix(goldId);
    if (!gold) continue;
    if (gold.base === promoted.base && gold.suffix !== promoted.suffix) return true;
  }
  return false;
}

function matchesSuiteFilter(rawSuite: string, parsedSuite: string, filter: string | null): boolean {
  if (filter === null || filter.length === 0 || filter === "all" || filter === "*") return true;
  return rawSuite === filter || parsedSuite === filter;
}

function normalizeSuiteFilter(
  filter: string | null | undefined,
  fallback: string | null,
): string | null {
  if (filter === undefined) return fallback;
  if (filter === null) return null;
  const trimmed = filter.trim();
  if (trimmed.length === 0 || trimmed === "all" || trimmed === "*") return null;
  return trimmed;
}

/* -------------------------------------------------------- rank inversion API */

interface IndexedRecord {
  rawSuite: string;
  tier: TierId;
  suite: string;
  record: QueryDumpRecord;
}

function indexQueryRecords(
  records: readonly QueryDumpRecord[],
  label: string,
  filter: string | null,
): { index: Map<string, IndexedRecord>; filteredOut: number } {
  const index = new Map<string, IndexedRecord>();
  let filteredOut = 0;
  const parsedCache = new Map<string, { tier: TierId; suite: string }>();
  for (const record of records) {
    if (record === null || typeof record !== "object") {
      throw new Error(`${label}: record must be an object`);
    }
    if (typeof record.queryId !== "string" || record.queryId.length === 0) {
      throw new Error(`${label}: record is missing a non-empty queryId`);
    }
    if (typeof record.suite !== "string" || record.suite.length === 0) {
      throw new Error(`${label}: record ${record.queryId} is missing a non-empty suite`);
    }
    if (typeof record.score !== "number" || !Number.isFinite(record.score)) {
      throw new Error(
        `${label}: record (${record.suite}, ${record.queryId}) has a non-finite score`,
      );
    }
    let parsed = parsedCache.get(record.suite);
    if (!parsed) {
      parsed = parseSuiteField(record.suite);
      parsedCache.set(record.suite, parsed);
    }
    if (!matchesSuiteFilter(record.suite, parsed.suite, filter)) {
      filteredOut += 1;
      continue;
    }
    const key = `${record.suite}\u0000${record.queryId}`;
    if (index.has(key)) {
      throw new Error(`${label}: duplicate (suite, queryId) key "${record.suite}::${record.queryId}"`);
    }
    index.set(key, {
      rawSuite: record.suite,
      tier: parsed.tier,
      suite: parsed.suite,
      record,
    });
  }
  return { index, filteredOut };
}

function buildFinding(
  beforeEntry: IndexedRecord,
  afterEntry: IndexedRecord,
): CrosslingualInversionFinding | null {
  const before = beforeEntry.record;
  const after = afterEntry.record;
  const beforeTopIds = [...(before.topIds ?? [])];
  const afterTopIds = [...(after.topIds ?? [])];
  const goldIds =
    before.goldIds !== undefined && before.goldIds.length > 0
      ? [...before.goldIds]
      : [...(after.goldIds ?? [])];
  const beforeGoldRank = firstGoldRank(beforeTopIds, goldIds);
  const afterGoldRank = firstGoldRank(afterTopIds, goldIds);

  const beforeTop1 = beforeTopIds[0] ?? null;
  const beforeTop2 = beforeTopIds[1] ?? null;
  const afterTop1 = afterTopIds[0] ?? null;
  const afterTop2 = afterTopIds[1] ?? null;
  const goldTop2 = new Set<string>(goldIds);
  const goldInTop2Before = beforeTopIds.slice(0, 2).some((id) => goldTop2.has(id));
  const goldInTop2After = afterTopIds.slice(0, 2).some((id) => goldTop2.has(id));
  const exactSwap =
    beforeTop1 !== null &&
    beforeTop2 !== null &&
    afterTop1 === beforeTop2 &&
    afterTop2 === beforeTop1 &&
    beforeTop1 !== afterTop1 &&
    (goldInTop2Before || goldInTop2After);
  const goldRank1To2 = beforeGoldRank === 1 && afterGoldRank === 2;
  if (!exactSwap && !goldRank1To2) return null;

  const promotedId = afterTop1 !== null && afterTop1 !== beforeTop1 ? afterTop1 : null;
  const demotedId = beforeTop1 !== null && beforeTop1 !== afterTop1 ? beforeTop1 : null;
  const goldSuffix = splitIdSuffix(goldIds[0] ?? null)?.suffix ?? null;
  const promotedSuffix = splitIdSuffix(promotedId)?.suffix ?? null;
  const beforeRecall = recallAt5(beforeTopIds, goldIds);
  const afterRecall = recallAt5(afterTopIds, goldIds);
  const afterRoute = after.route ?? null;
  const beforeRoute = before.route ?? null;

  return {
    tier: beforeEntry.tier,
    suite: beforeEntry.suite,
    suiteField: beforeEntry.rawSuite,
    queryId: before.queryId,
    beforeScore: round6(before.score),
    afterScore: round6(after.score),
    scoreDelta: round6(after.score - before.score),
    beforeTopIds,
    afterTopIds,
    goldIds,
    beforeGoldRank,
    afterGoldRank,
    promotedId,
    demotedId,
    inversionKind: exactSwap ? "exact_rank1_rank2_swap" : "gold_rank1_to_rank2",
    sameTopicDistractor: isSameTopicCounterpart(promotedId, goldIds),
    goldSuffix,
    promotedSuffix,
    recallAt5Before: beforeRecall,
    recallAt5After: afterRecall,
    recallAt5StayedFull: beforeRecall >= 1 - DELTA_EPSILON && afterRecall >= 1 - DELTA_EPSILON,
    goldStillInTop5: afterGoldRank !== null && afterGoldRank <= 5,
    beforeRoute,
    afterRoute,
    routeClass: routeClassOf(beforeRoute, afterRoute),
  };
}

function summarizeGroup(
  pairs: ReadonlyArray<{ beforeEntry: IndexedRecord; afterEntry: IndexedRecord }>,
  inversions: readonly CrosslingualInversionFinding[],
): Omit<TierInversionSummary, "tier"> {
  let goldQueries = 0;
  const recallBefore: number[] = [];
  const recallAfter: number[] = [];
  let dropped = 0;
  let regressed = 0;
  let droppedFromFull = 0;
  for (const pair of pairs) {
    const before = pair.beforeEntry.record;
    const after = pair.afterEntry.record;
    const goldIds =
      before.goldIds !== undefined && before.goldIds.length > 0
        ? before.goldIds
        : (after.goldIds ?? []);
    if (goldIds.length === 0) continue;
    goldQueries += 1;
    const beforeRecall = recallAt5(before.topIds ?? [], goldIds);
    const afterRecall = recallAt5(after.topIds ?? [], goldIds);
    recallBefore.push(beforeRecall);
    recallAfter.push(afterRecall);
    if (afterRecall < 1 - DELTA_EPSILON) dropped += 1;
    if (afterRecall < beforeRecall - DELTA_EPSILON) regressed += 1;
    if (beforeRecall >= 1 - DELTA_EPSILON && afterRecall < 1 - DELTA_EPSILON) {
      droppedFromFull += 1;
    }
  }
  const beforeMean = goldQueries === 0 ? 1 : mean(recallBefore);
  const afterMean = goldQueries === 0 ? 1 : mean(recallAfter);
  const beforeFull = recallBefore.every((value) => value >= 1 - DELTA_EPSILON);
  const afterFull = recallAfter.every((value) => value >= 1 - DELTA_EPSILON);
  const routeCounts = emptyRouteCounts();
  let exactSwaps = 0;
  let goldMoves = 0;
  let sameTopic = 0;
  for (const finding of inversions) {
    if (finding.inversionKind === "exact_rank1_rank2_swap") exactSwaps += 1;
    if (finding.beforeGoldRank === 1 && finding.afterGoldRank === 2) goldMoves += 1;
    if (finding.sameTopicDistractor) sameTopic += 1;
    incrementRoute(routeCounts, finding.routeClass);
  }
  return {
    paired: pairs.length,
    goldQueries,
    inversions: inversions.length,
    exactRank1Rank2Swaps: exactSwaps,
    goldRank1ToRank2Inversions: goldMoves,
    sameTopicDistractors: sameTopic,
    recallAt5BeforeMean: round6(beforeMean),
    recallAt5AfterMean: round6(afterMean),
    recallAt5BeforeFull: beforeFull,
    recallAt5AfterFull: afterFull,
    recallAt5StayedFull: beforeFull && afterFull,
    recallAt5DroppedQueries: dropped,
    recallAt5RegressedQueries: regressed,
    recallAt5DroppedFromFullQueries: droppedFromFull,
    routeCounts,
    invertedQueryIds: inversions.map((finding) => finding.queryId),
  };
}

function classifyAnalysisVerdict(
  paired: number,
  inversions: number,
  recallStayedFull: boolean,
  recallPreserved: boolean,
): { verdict: CrosslingualVerdict; rationale: string } {
  if (paired === 0) {
    return {
      verdict: "no_pairs",
      rationale: "No matched query pairs remained after the suite filter.",
    };
  }
  if (!recallPreserved) {
    return {
      verdict: "recall_loss",
      rationale:
        `${inversions} rank inversion(s) across ${paired} paired queries and Recall@5 fell below 100% ` +
        "or regressed for at least one query: the change includes a genuine recall loss.",
    };
  }
  if (inversions === 0) {
    return {
      verdict: "no_inversions",
      rationale: `No rank-1↔2 inversion or gold rank-1→2 displacement across ${paired} paired queries.`,
    };
  }
  return {
    verdict: "rank_inversion_only",
    rationale:
      `${inversions} rank inversion(s) across ${paired} paired queries, while ` +
      (recallStayedFull
        ? "Recall@5 stayed 100% before and after"
        : "no query lost Recall@5 versus before (some baselines were already below 100%)") +
      ": the drop is top-rank ordering, not leg separation or recall loss.",
  };
}

/**
 * Detect exact rank-1↔2 inversions between two query dumps and separate them
 * by tier, Recall@5 preservation and router route.
 */
export function analyzeRankInversions(
  beforeRecords: readonly QueryDumpRecord[],
  afterRecords: readonly QueryDumpRecord[],
  suiteFilter?: string,
): CrosslingualAnalysisResult {
  const filter = normalizeSuiteFilter(suiteFilter, null);
  const beforeIndexed = indexQueryRecords(beforeRecords, "before", filter);
  const afterIndexed = indexQueryRecords(afterRecords, "after", filter);

  const beforeKeys = [...beforeIndexed.index.keys()].sort();
  const afterKeys = [...afterIndexed.index.keys()].sort();
  const missingInAfter = beforeKeys.filter((key) => !afterIndexed.index.has(key));
  const missingInBefore = afterKeys.filter((key) => !beforeIndexed.index.has(key));

  const pairs = beforeKeys
    .filter((key) => afterIndexed.index.has(key))
    .map((key) => ({
      key,
      beforeEntry: beforeIndexed.index.get(key) as IndexedRecord,
      afterEntry: afterIndexed.index.get(key) as IndexedRecord,
    }));
  pairs.sort(
    (left, right) =>
      TIER_ORDER.indexOf(left.beforeEntry.tier) - TIER_ORDER.indexOf(right.beforeEntry.tier) ||
      left.beforeEntry.suite.localeCompare(right.beforeEntry.suite) ||
      left.beforeEntry.record.queryId.localeCompare(right.beforeEntry.record.queryId),
  );

  const inversions: CrosslingualInversionFinding[] = [];
  for (const pair of pairs) {
    const finding = buildFinding(pair.beforeEntry, pair.afterEntry);
    if (finding) inversions.push(finding);
  }
  inversions.sort(
    (left, right) =>
      TIER_ORDER.indexOf(left.tier) - TIER_ORDER.indexOf(right.tier) ||
      left.suite.localeCompare(right.suite) ||
      left.queryId.localeCompare(right.queryId),
  );

  const tiersPresent = TIER_ORDER.filter((tier) =>
    pairs.some((pair) => pair.beforeEntry.tier === tier),
  );
  const byTier: TierInversionSummary[] = [];
  for (const tier of tiersPresent) {
    const tierPairs = pairs.filter((pair) => pair.beforeEntry.tier === tier);
    const tierInversions = inversions.filter((finding) => finding.tier === tier);
    byTier.push({
      tier,
      ...summarizeGroup(tierPairs, tierInversions),
    });
  }

  const overall = summarizeGroup(pairs, inversions);
  const recallPreserved =
    overall.recallAt5RegressedQueries === 0 && overall.recallAt5DroppedFromFullQueries === 0;
  const { verdict, rationale } = classifyAnalysisVerdict(
    pairs.length,
    inversions.length,
    overall.recallAt5StayedFull,
    recallPreserved,
  );
  const deltas = inversions.map((finding) => finding.scoreDelta);

  return {
    suiteFilter: filter,
    records: {
      before: beforeIndexed.index.size,
      after: afterIndexed.index.size,
      matched: pairs.length,
      filteredOutBefore: beforeIndexed.filteredOut,
      filteredOutAfter: afterIndexed.filteredOut,
      missingInAfter: missingInAfter.length,
      missingInBefore: missingInBefore.length,
    },
    verdict,
    verdictRationale: rationale,
    summary: {
      ...overall,
      meanInversionScoreDelta:
        deltas.length === 0 ? null : round6(mean(deltas)),
    },
    byTier,
    inversions,
  };
}

/* ------------------------------------------------------- vector inspection */

interface RawVectorRow {
  id: string;
  embedderId: string | null;
  dim: number;
  floatBytes: Uint8Array | null;
  binaryBytes: Uint8Array | null;
  int8Bytes: Uint8Array | null;
}

interface LoadedVectorSnapshot {
  table: "evidence_vectors" | "vectors";
  rows: Map<string, RawVectorRow>;
  evidenceIds: Set<string> | null;
  contentHashes: Map<string, string> | null;
}

interface TableInfoRow {
  name?: unknown;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/gu, '""')}"`;
}

function listTables(db: Database): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as TableInfoRow[];
  const names = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") names.add(row.name);
  }
  return names;
}

function tableColumns(db: Database, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as TableInfoRow[];
  const names = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") names.add(row.name);
  }
  return names;
}

function blobBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value) && value.every((entry) => typeof entry === "number")) {
    return Uint8Array.from(value as number[]);
  }
  return null;
}

function bytesEqual(left: Uint8Array | null, right: Uint8Array | null): boolean {
  if (left === null || right === null) return left === right;
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function nullableBytesEqual(left: Uint8Array | null, right: Uint8Array | null): boolean | null {
  if (left === null && right === null) return null;
  return bytesEqual(left, right);
}

function decodeFloatBytes(bytes: Uint8Array | null, dim: number): number[] {
  if (bytes === null || bytes.byteLength < 4) return [];
  const available = Math.floor(bytes.byteLength / 4);
  const count = dim > 0 ? Math.min(dim, available) : available;
  const out = new Array<number>(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < count; index += 1) {
    out[index] = view.getFloat32(index * 4, true);
  }
  return out;
}

function vectorNorm(vector: readonly number[]): number {
  let sum = 0;
  for (const value of vector) {
    if (Number.isFinite(value)) sum += value * value;
  }
  return Math.sqrt(sum);
}

function safeCosine(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  if (length === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  const value = dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

function vectorL2Distance(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let sum = 0;
  for (let index = 0; index < length; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (Number.isFinite(delta)) sum += delta * delta;
  }
  return Math.sqrt(sum);
}

function vectorMaxAbsDiff(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let max = 0;
  for (let index = 0; index < length; index += 1) {
    const delta = Math.abs((left[index] ?? 0) - (right[index] ?? 0));
    if (Number.isFinite(delta) && delta > max) max = delta;
  }
  return max;
}

function loadEvidenceVectorSnapshot(db: Database): LoadedVectorSnapshot {
  const tables = listTables(db);
  let table: "evidence_vectors" | "vectors" | null = null;
  if (tables.has("evidence_vectors")) table = "evidence_vectors";
  else if (tables.has("vectors")) table = "vectors";
  if (table === null) {
    throw new Error("snapshot has no evidence_vectors or vectors table");
  }
  const columns = tableColumns(db, table);
  const idColumn =
    (table === "evidence_vectors"
      ? columns.has("evidence_id")
        ? "evidence_id"
        : columns.has("id")
          ? "id"
          : columns.has("owner_id")
            ? "owner_id"
            : null
      : columns.has("owner_id")
        ? "owner_id"
        : columns.has("evidence_id")
          ? "evidence_id"
          : columns.has("id")
            ? "id"
            : null) ?? null;
  if (idColumn === null) {
    throw new Error(`${table} has no evidence/owner id column`);
  }
  const embedderColumn = columns.has("embedder_id") ? "embedder_id" : null;
  const dimColumn = columns.has("dim") ? "dim" : null;
  const floatColumn = columns.has("float")
    ? "float"
    : columns.has("vector")
      ? "vector"
      : columns.has("vec")
        ? "vec"
        : null;
  if (floatColumn === null) {
    throw new Error(`${table} has no float vector column`);
  }
  const binaryColumn = columns.has("binary") ? "binary" : null;
  const int8Column = columns.has("int8") ? "int8" : null;

  const selectColumns = [
    `${quoteIdentifier(idColumn)} AS id`,
    embedderColumn ? `${quoteIdentifier(embedderColumn)} AS embedder_id` : "NULL AS embedder_id",
    dimColumn ? `${quoteIdentifier(dimColumn)} AS dim` : "NULL AS dim",
    `${quoteIdentifier(floatColumn)} AS float_blob`,
    binaryColumn ? `${quoteIdentifier(binaryColumn)} AS binary_blob` : "NULL AS binary_blob",
    int8Column ? `${quoteIdentifier(int8Column)} AS int8_blob` : "NULL AS int8_blob",
  ];
  const whereClause =
    table === "vectors" && columns.has("owner_type") ? " WHERE owner_type = 'evidence'" : "";
  const rows = db
    .prepare(
      `SELECT ${selectColumns.join(", ")} FROM ${quoteIdentifier(table)}${whereClause}`,
    )
    .all() as Array<Record<string, unknown>>;

  const vectorRows = new Map<string, RawVectorRow>();
  for (const row of rows) {
    const id = row.id;
    if (typeof id !== "string" || id.length === 0) continue;
    const floatBytes = blobBytes(row.float_blob);
    const rawDim = typeof row.dim === "number" ? row.dim : Number(row.dim ?? 0);
    const dim =
      Number.isFinite(rawDim) && rawDim > 0
        ? Math.floor(rawDim)
        : floatBytes
          ? Math.floor(floatBytes.byteLength / 4)
          : 0;
    vectorRows.set(id, {
      id,
      embedderId: typeof row.embedder_id === "string" ? row.embedder_id : null,
      dim,
      floatBytes,
      binaryBytes: blobBytes(row.binary_blob),
      int8Bytes: blobBytes(row.int8_blob),
    });
  }

  let evidenceIds: Set<string> | null = null;
  let contentHashes: Map<string, string> | null = null;
  if (tables.has("evidence")) {
    const evidenceColumns = tableColumns(db, "evidence");
    if (evidenceColumns.has("id")) {
      const hasHash = evidenceColumns.has("content_hash");
      const evidenceRows = db
        .prepare(
          hasHash
            ? "SELECT id, content_hash FROM evidence"
            : "SELECT id, NULL AS content_hash FROM evidence",
        )
        .all() as Array<Record<string, unknown>>;
      const ids = new Set<string>();
      const hashes = new Map<string, string>();
      for (const row of evidenceRows) {
        if (typeof row.id !== "string" || row.id.length === 0) continue;
        ids.add(row.id);
        if (typeof row.content_hash === "string") hashes.set(row.id, row.content_hash);
      }
      evidenceIds = ids;
      contentHashes = hashes;
    }
  }

  return { table, rows: vectorRows, evidenceIds, contentHashes };
}

/**
 * Read-only SQLite comparison of stored evidence vectors across two archived
 * snapshots for identical `evidence.id` rows.
 */
export function inspectCrosslingualVectors(
  beforeSqlitePath: string,
  afterSqlitePath: string,
): CrosslingualVectorReport {
  if (!existsSync(beforeSqlitePath)) {
    throw new Error("before snapshot does not exist");
  }
  if (!existsSync(afterSqlitePath)) {
    throw new Error("after snapshot does not exist");
  }
  const beforeDb = new Database(beforeSqlitePath, { readonly: true });
  let afterDb: Database | undefined;
  try {
    afterDb = new Database(afterSqlitePath, { readonly: true });
    const before = loadEvidenceVectorSnapshot(beforeDb);
    const after = loadEvidenceVectorSnapshot(afterDb);

    const beforeIds = [...before.rows.keys()];
    const afterIds = [...after.rows.keys()];
    const afterLookup = new Set(afterIds);
    const beforeLookup = new Set(beforeIds);
    let commonIds = beforeIds.filter((id) => afterLookup.has(id)).sort();

    let evidenceCommonIds = commonIds.length;
    if (before.evidenceIds !== null && after.evidenceIds !== null) {
      const evidenceCommon = new Set<string>();
      for (const id of before.evidenceIds) {
        if (after.evidenceIds.has(id)) evidenceCommon.add(id);
      }
      evidenceCommonIds = evidenceCommon.size;
      commonIds = commonIds.filter((id) => evidenceCommon.has(id));
    }

    let evidenceContentHashMismatches = 0;
    if (before.contentHashes !== null && after.contentHashes !== null) {
      for (const id of commonIds) {
        const left = before.contentHashes.get(id);
        const right = after.contentHashes.get(id);
        if (left !== undefined && right !== undefined && left !== right) {
          evidenceContentHashMismatches += 1;
        }
      }
    }

    const drifted: VectorDriftRow[] = [];
    const cosines: number[] = [];
    let byteIdenticalRows = 0;
    let driftedRows = 0;
    let embedderMismatchRows = 0;
    let dimMismatchRows = 0;

    for (const id of commonIds) {
      const left = before.rows.get(id);
      const right = after.rows.get(id);
      if (!left || !right) continue;
      const floatBytesEqual = bytesEqual(left.floatBytes, right.floatBytes);
      const binaryBytesEqual = nullableBytesEqual(left.binaryBytes, right.binaryBytes);
      const int8BytesEqual = nullableBytesEqual(left.int8Bytes, right.int8Bytes);
      const dimEqual = left.dim === right.dim;
      const embedderEqual = left.embedderId === right.embedderId;
      const byteIdentical =
        dimEqual &&
        floatBytesEqual &&
        binaryBytesEqual !== false &&
        int8BytesEqual !== false;
      if (!dimEqual) dimMismatchRows += 1;
      if (!embedderEqual) embedderMismatchRows += 1;
      if (byteIdentical) byteIdenticalRows += 1;
      else driftedRows += 1;

      const leftVector = decodeFloatBytes(left.floatBytes, left.dim);
      const rightVector = decodeFloatBytes(right.floatBytes, right.dim);
      const cosine =
        leftVector.length > 0 && rightVector.length > 0
          ? safeCosine(leftVector, rightVector)
          : 0;
      const l2Distance =
        leftVector.length > 0 && rightVector.length > 0
          ? vectorL2Distance(leftVector, rightVector)
          : 0;
      const maxAbsDiff =
        leftVector.length > 0 && rightVector.length > 0
          ? vectorMaxAbsDiff(leftVector, rightVector)
          : 0;
      if (leftVector.length > 0 && rightVector.length > 0) cosines.push(cosine);
      if (!byteIdentical || !embedderEqual) {
        drifted.push({
          evidenceId: id,
          beforeEmbedderId: left.embedderId,
          afterEmbedderId: right.embedderId,
          beforeDim: left.dim,
          afterDim: right.dim,
          floatBytesEqual,
          binaryBytesEqual,
          int8BytesEqual,
          cosine: round9(cosine),
          l2Distance: round9(l2Distance),
          maxAbsDiff: round9(maxAbsDiff),
          beforeNorm: round9(vectorNorm(leftVector)),
          afterNorm: round9(vectorNorm(rightVector)),
        });
      }
    }
    drifted.sort(
      (left, right) =>
        left.cosine - right.cosine || left.evidenceId.localeCompare(right.evidenceId),
    );

    const commonVectors = commonIds.length;
    const onlyBefore = beforeIds.filter((id) => !afterLookup.has(id)).length;
    const onlyAfter = afterIds.filter((id) => !beforeLookup.has(id)).length;
    const minCosine = cosines.length === 0 ? null : Math.min(...cosines);
    const medianCosine = cosines.length === 0 ? null : median(cosines);
    const meanCosine = cosines.length === 0 ? null : mean(cosines);
    const maxL2Distance = drifted.length === 0 ? 0 : Math.max(...drifted.map((row) => row.l2Distance));
    const maxAbsDiff = drifted.length === 0 ? 0 : Math.max(...drifted.map((row) => row.maxAbsDiff));

    let status: VectorDriftStatus;
    if (commonVectors === 0) status = "no-common-vectors";
    else if (dimMismatchRows > 0) status = "dim-mismatch";
    else if (embedderMismatchRows > 0) status = "embedder-mismatch";
    else if (driftedRows > 0) status = "drifted";
    else status = "byte-identical";

    return {
      status,
      vectorTable:
        before.table === after.table ? before.table : `${before.table}/${after.table}`,
      commonVectors,
      onlyBefore,
      onlyAfter,
      byteIdenticalRows,
      driftedRows,
      embedderMismatchRows,
      dimMismatchRows,
      minCosine: minCosine === null ? null : round9(minCosine),
      medianCosine: medianCosine === null ? null : round9(medianCosine),
      meanCosine: meanCosine === null ? null : round9(meanCosine),
      maxCosineDrift: minCosine === null ? null : round9(Math.max(0, 1 - minCosine)),
      maxL2Distance: commonVectors === 0 ? null : round9(maxL2Distance),
      maxAbsDiff: commonVectors === 0 ? null : round9(maxAbsDiff),
      evidenceCommonIds,
      evidenceContentHashMismatches,
      drifted,
    };
  } finally {
    beforeDb.close();
    afterDb?.close();
  }
}

/* --------------------------------------------------------------- rendering */

function fmtNumber(value: number | null, digits = 4): string {
  return value === null ? "—" : value.toFixed(digits);
}

function fmtDelta(value: number | null, digits = 4): string {
  if (value === null) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(digits)}`;
}

function fmtRoute(route: Route | null): string {
  return route ?? "—";
}

function fmtPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function fmtIdList(ids: readonly string[], limit = 10): string {
  if (ids.length === 0) return "(none)";
  const head = ids.slice(0, limit).join(", ");
  return ids.length > limit ? `${head}, … (+${ids.length - limit})` : head;
}

function renderRouteCounts(counts: RouteCounts): string {
  return (
    `routed_fast ${counts.routedFast} · escalated ${counts.escalated} · unknown ${counts.unknown}`
  );
}

export function renderCrosslingualVectorMarkdown(report: CrosslingualVectorReport): string {
  const lines: string[] = [];
  lines.push("## Stored evidence-vector comparison");
  lines.push("");
  lines.push(
    `Status: **${report.status}** — table \`${report.vectorTable}\`, ${report.commonVectors} ` +
      `common evidence vector row(s), ${report.byteIdenticalRows} byte-identical, ` +
      `${report.driftedRows} drifted, ${report.embedderMismatchRows} embedder mismatch(es), ` +
      `${report.dimMismatchRows} dimension mismatch(es).`,
  );
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Common evidence vector rows | ${report.commonVectors} |`);
  lines.push(`| Only before | ${report.onlyBefore} |`);
  lines.push(`| Only after | ${report.onlyAfter} |`);
  lines.push(`| Byte-identical rows | ${report.byteIdenticalRows} |`);
  lines.push(`| Drifted vector rows | ${report.driftedRows} |`);
  lines.push(`| Embedder mismatch rows | ${report.embedderMismatchRows} |`);
  lines.push(`| Dimension mismatch rows | ${report.dimMismatchRows} |`);
  lines.push(`| Min cosine | ${fmtNumber(report.minCosine, 6)} |`);
  lines.push(`| Median cosine | ${fmtNumber(report.medianCosine, 6)} |`);
  lines.push(`| Mean cosine | ${fmtNumber(report.meanCosine, 6)} |`);
  lines.push(`| Max cosine drift (1 − min cosine) | ${fmtNumber(report.maxCosineDrift, 6)} |`);
  lines.push(`| Max L2 distance | ${fmtNumber(report.maxL2Distance, 6)} |`);
  lines.push(`| Max |Δ| coordinate | ${fmtNumber(report.maxAbsDiff, 6)} |`);
  lines.push(`| Evidence rows compared | ${report.evidenceCommonIds} |`);
  lines.push(`| Evidence content-hash mismatches | ${report.evidenceContentHashMismatches} |`);
  lines.push("");
  if (report.drifted.length === 0) {
    lines.push(
      "All compared evidence vectors are byte-identical; no upstream embedding drift was detected.",
    );
    lines.push("");
  } else {
    lines.push("### Largest vector drifts");
    lines.push("");
    lines.push(
      "| Evidence id | Cosine | L2 | Max |Δ| | Before dim | After dim | Before embedder | After embedder |",
    );
    lines.push("|---|---|---|---|---|---|---|---|");
    const shown = report.drifted.slice(0, 12);
    for (const row of shown) {
      lines.push(
        `| \`${row.evidenceId}\` | ${row.cosine.toFixed(6)} | ${row.l2Distance.toFixed(6)} | ` +
          `${row.maxAbsDiff.toFixed(6)} | ${row.beforeDim} | ${row.afterDim} | ` +
          `${row.beforeEmbedderId ?? "—"} | ${row.afterEmbedderId ?? "—"} |`,
      );
    }
    if (report.drifted.length > shown.length) {
      lines.push("");
      lines.push(`_(${report.drifted.length - shown.length} more drifted row(s) in the JSON output.)_`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Public-safe Markdown rendering of an inversion analysis plus an optional
 * stored-vector comparison. No machine paths, URLs or credentials are emitted.
 */
export function renderCrosslingualDiagnosticsMarkdown(
  result: CrosslingualAnalysisResult,
  vectors?: CrosslingualVectorReport,
): string {
  const lines: string[] = [];
  lines.push("# Cross-Lingual Rank-Inversion Diagnostics");
  lines.push("");
  lines.push(
    `Suite filter: \`${result.suiteFilter ?? "all"}\`. Paired on exact \`(suite, queryId)\` keys: ` +
      `${result.records.matched} matched pairs from ${result.records.before} filtered before records ` +
      `(${result.records.filteredOutBefore} filtered out) and ${result.records.after} filtered after ` +
      `records (${result.records.filteredOutAfter} filtered out); ` +
      `${result.records.missingInAfter} missing from after, ${result.records.missingInBefore} missing from before.`,
  );
  lines.push("");
  lines.push("## Verdict");
  lines.push("");
  lines.push(`**${result.verdict}** — ${result.verdictRationale}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Paired queries | ${result.summary.paired} |`);
  lines.push(`| Queries with gold ids | ${result.summary.goldQueries} |`);
  lines.push(`| Rank-1↔2 inversions | ${result.summary.inversions} |`);
  lines.push(`| Exact top-2 swaps | ${result.summary.exactRank1Rank2Swaps} |`);
  lines.push(`| Gold rank 1 → 2 moves | ${result.summary.goldRank1ToRank2Inversions} |`);
  lines.push(`| Same-topic distractor inversions | ${result.summary.sameTopicDistractors} |`);
  lines.push(
    `| Recall@5 stayed 100% | ${result.summary.recallAt5StayedFull ? "yes" : "NO"} ` +
      `(before ${fmtPercent(result.summary.recallAt5BeforeMean)}, after ${fmtPercent(result.summary.recallAt5AfterMean)}; ` +
      `${result.summary.recallAt5DroppedQueries} below 100% after, ` +
      `${result.summary.recallAt5DroppedFromFullQueries} dropped from 100%, ` +
      `${result.summary.recallAt5RegressedQueries} regressed) |`,
  );
  lines.push(`| Router route (inversions) | ${renderRouteCounts(result.summary.routeCounts)} |`);
  lines.push(
    `| Mean inversion score Δ | ${fmtDelta(result.summary.meanInversionScoreDelta, 6)} |`,
  );
  lines.push("");
  lines.push("## Per-tier inversion summary");
  lines.push("");
  lines.push(
    "| Tier | Paired | Inversions | Exact top-2 swaps | Gold 1→2 moves | Same-topic distractors | " +
      "Recall@5 before → after | Recall@5 stayed 100% | Route correlation |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const tier of result.byTier) {
    lines.push(
      `| **${tier.tier}** | ${tier.paired} | ${tier.inversions} | ${tier.exactRank1Rank2Swaps} | ` +
        `${tier.goldRank1ToRank2Inversions} | ${tier.sameTopicDistractors} | ` +
        `${fmtPercent(tier.recallAt5BeforeMean)} → ${fmtPercent(tier.recallAt5AfterMean)} | ` +
        `${tier.recallAt5StayedFull ? "yes" : "NO"} | ${renderRouteCounts(tier.routeCounts)} |`,
    );
  }
  lines.push("");
  lines.push("## Detected rank inversions");
  lines.push("");
  if (result.inversions.length === 0) {
    lines.push("- No rank-1↔2 inversions detected.");
    lines.push("");
  } else {
    for (const tier of result.byTier) {
      if (tier.inversions === 0) continue;
      const suitesInTier = [
        ...new Set(
          result.inversions
            .filter((entry) => entry.tier === tier.tier)
            .map((entry) => entry.suite),
        ),
      ].join(", ");
      lines.push(
        `### Tier ${tier.tier} · ${suitesInTier} — ${tier.inversions} inversion(s), Recall@5 stayed 100%: ` +
          `${tier.recallAt5StayedFull ? "yes" : "NO"}, route ${renderRouteCounts(tier.routeCounts)}`,
      );
      lines.push("");
      for (const finding of result.inversions.filter((entry) => entry.tier === tier.tier)) {
        lines.push(
          `- \`${finding.queryId}\`: ${finding.beforeScore.toFixed(6)} → ${finding.afterScore.toFixed(6)} ` +
            `(Δ ${fmtDelta(finding.scoreDelta, 6)}); gold rank ` +
            `${finding.beforeGoldRank ?? "—"} → ${finding.afterGoldRank ?? "—"}; kind ` +
            `\`${finding.inversionKind}\`; same-topic distractor ` +
            `${finding.sameTopicDistractor ? "yes" : "no"}` +
            `${
              finding.promotedId
                ? ` (promoted \`${finding.promotedId}\`${finding.promotedSuffix ? ` :${finding.promotedSuffix}` : ""} vs gold ${finding.goldSuffix ? `:${finding.goldSuffix}` : "id"})`
                : ""
            }; Recall@5 stayed 100%: ${finding.recallAt5StayedFull ? "yes" : "NO"} ` +
            `(gold still top-5: ${finding.goldStillInTop5 ? "yes" : "no"}); route ` +
            `${fmtRoute(finding.beforeRoute)} → ${fmtRoute(finding.afterRoute)} ` +
            `(${finding.routeClass}); beforeTopIds [${fmtIdList(finding.beforeTopIds)}]; ` +
            `afterTopIds [${fmtIdList(finding.afterTopIds)}]; goldIds [${fmtIdList(finding.goldIds)}]`,
        );
      }
      lines.push("");
    }
  }
  if (vectors) {
    lines.push(renderCrosslingualVectorMarkdown(vectors));
  }
  lines.push("## Notes");
  lines.push("");
  lines.push(
    "- An inversion is either an exact top-2 swap (`after[0] == before[1]` and `after[1] == before[0]`) " +
      "or a gold id moving from rank 1 to rank 2.",
  );
  lines.push(
    "- Router route correlation uses `after.route ?? before.route`; a dump without route telemetry " +
      "is classified `unknown`.",
  );
  lines.push(
    "- Same-topic distractor detection compares the id prefix before the final `:` segment and the " +
      "trailing suffix (e.g. `xl:antibiotic:en` vs `xl:antibiotic:de`).",
  );
  lines.push("- No machine paths are embedded in this report.");
  lines.push("");
  return lines.join("\n");
}

/* ------------------------------------------------------------------- CLI */

export interface CrosslingualDiagCliOptions {
  beforeQueries?: string;
  afterQueries?: string;
  beforeSqlite?: string;
  afterSqlite?: string;
  suite: string | null;
  out?: string;
  json: boolean;
}

export interface CrosslingualDiagCliResult {
  analysis?: CrosslingualAnalysisResult;
  vectors?: CrosslingualVectorReport;
  markdown: string;
  json: string;
  written?: { jsonPath: string; markdownPath: string };
}

export function parseCrosslingualCliArgs(argv: readonly string[]): CrosslingualDiagCliOptions {
  const values = new Map<string, string>();
  let json = false;
  const valueFlags = new Set([
    "--before-queries",
    "--after-queries",
    "--before-sqlite",
    "--after-sqlite",
    "--suite",
    "--out",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (!valueFlags.has(arg)) {
      throw new Error(`Unknown argument "${arg}"`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Flag "${arg}" requires a value`);
    }
    values.set(arg, value);
    index += 1;
  }
  const beforeQueries = values.get("--before-queries");
  const afterQueries = values.get("--after-queries");
  const beforeSqlite = values.get("--before-sqlite");
  const afterSqlite = values.get("--after-sqlite");
  const hasQueries = beforeQueries !== undefined || afterQueries !== undefined;
  const hasSqlite = beforeSqlite !== undefined || afterSqlite !== undefined;
  if (!hasQueries && !hasSqlite) {
    throw new Error(
      "Usage: crosslingual-diag.ts [--before-queries <p> --after-queries <p>] " +
        "[--before-sqlite <p> --after-sqlite <p>] [--suite <suite>] [--out <p>] [--json]",
    );
  }
  if (hasQueries && (beforeQueries === undefined || afterQueries === undefined)) {
    throw new Error("--before-queries and --after-queries must be supplied together");
  }
  if (hasSqlite && (beforeSqlite === undefined || afterSqlite === undefined)) {
    throw new Error("--before-sqlite and --after-sqlite must be supplied together");
  }
  const options: CrosslingualDiagCliOptions = {
    suite: normalizeSuiteFilter(values.get("--suite"), DEFAULT_SUITE_FILTER),
    json,
  };
  if (beforeQueries !== undefined) options.beforeQueries = beforeQueries;
  if (afterQueries !== undefined) options.afterQueries = afterQueries;
  if (beforeSqlite !== undefined) options.beforeSqlite = beforeSqlite;
  if (afterSqlite !== undefined) options.afterSqlite = afterSqlite;
  const out = values.get("--out");
  if (out !== undefined) options.out = out;
  return options;
}

function readJsonFile(path: string): unknown {
  const text = readFileSync(path, "utf8");
  return JSON.parse(text) as unknown;
}

function parseQueryDumpFile(path: string): QueryDumpRecord[] {
  const raw = readJsonFile(path);
  if (Array.isArray(raw)) return raw as QueryDumpRecord[];
  if (raw !== null && typeof raw === "object") {
    const record = raw as { records?: unknown; queries?: unknown };
    if (Array.isArray(record.records)) return record.records as QueryDumpRecord[];
    if (Array.isArray(record.queries)) return record.queries as QueryDumpRecord[];
  }
  throw new Error("query dumps must be JSON arrays of QueryDumpRecord");
}

function resolveOutPaths(out: string): { jsonPath: string; markdownPath: string } {
  if (out.endsWith(".json")) {
    return { jsonPath: out, markdownPath: out.replace(/\.json$/u, ".md") };
  }
  if (out.endsWith(".md")) {
    return { jsonPath: out.replace(/\.md$/u, ".json"), markdownPath: out };
  }
  return { jsonPath: `${out}.json`, markdownPath: `${out}.md` };
}

export function runCrosslingualDiagCli(argv: readonly string[]): CrosslingualDiagCliResult {
  const options = parseCrosslingualCliArgs(argv);
  const result: CrosslingualDiagCliResult = {
    markdown: "",
    json: "",
  };
  if (options.beforeQueries !== undefined && options.afterQueries !== undefined) {
    const beforeRecords = parseQueryDumpFile(options.beforeQueries);
    const afterRecords = parseQueryDumpFile(options.afterQueries);
    result.analysis = analyzeRankInversions(
      beforeRecords,
      afterRecords,
      options.suite ?? undefined,
    );
  }
  if (options.beforeSqlite !== undefined && options.afterSqlite !== undefined) {
    result.vectors = inspectCrosslingualVectors(options.beforeSqlite, options.afterSqlite);
  }
  if (result.analysis !== undefined) {
    result.markdown = renderCrosslingualDiagnosticsMarkdown(result.analysis, result.vectors);
  } else if (result.vectors !== undefined) {
    result.markdown = [
      "# Cross-Lingual Rank-Inversion Diagnostics",
      "",
      renderCrosslingualVectorMarkdown(result.vectors),
    ].join("\n");
  }
  const payload = {
    ...(result.analysis !== undefined ? { analysis: result.analysis } : {}),
    ...(result.vectors !== undefined ? { vectors: result.vectors } : {}),
  };
  result.json = `${JSON.stringify(payload, null, 2)}\n`;
  const leaks = [...new Set([...findLeaks(result.json), ...findLeaks(result.markdown)])];
  if (leaks.length > 0) {
    throw new Error(`Public-safety leak guard rejected output: ${leaks.join(", ")}`);
  }
  if (MACHINE_PATH_PATTERN.test(result.json) || MACHINE_PATH_PATTERN.test(result.markdown)) {
    throw new Error("Public-safety guard rejected a machine-specific path in the output");
  }
  if (options.out !== undefined) {
    const paths = resolveOutPaths(options.out);
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    mkdirSync(dirname(paths.markdownPath), { recursive: true });
    writeFileSync(paths.jsonPath, result.json, "utf8");
    writeFileSync(paths.markdownPath, result.markdown, "utf8");
    result.written = paths;
  }
  return result;
}

function main(): void {
  const output = runCrosslingualDiagCli(process.argv.slice(2));
  if (process.argv.includes("--json")) process.stdout.write(output.json);
  else process.stdout.write(output.markdown);
}

if (import.meta.main) {
  main();
}
