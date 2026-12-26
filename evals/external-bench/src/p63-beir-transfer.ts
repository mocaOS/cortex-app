/**
 * Multi-corpus official BEIR transfer evaluation.
 *
 * Contract:
 *   - Loads ANY official BEIR corpus directory (`corpus.jsonl`,
 *     `queries.jsonl`, `qrels/test.tsv`) — SciFact, NFCorpus, and any unseen
 *     third transfer corpus (FiQA, ArguAna, TREC-COVID, CQADupStack, or an
 *     arbitrary corpus id with the official layout). Never falls back to
 *     fixtures: an absent or incomplete corpus is explicitly `unmeasured`
 *     with a reason code, human-readable reason, and missing file list.
 *   - Computes complete per-arm stage attribution: `nDCG@10`, `Recall@10`,
 *     `Recall@100`, `MRR@10`, `zeroHitAt10Count`, `zeroHitAt100Count`, plus
 *     per-pair `bothZeroCount` against a comparator.
 *   - Decomposes every paired nDCG@10 delta additively and exactly into:
 *       discoveryGain  — new relevant documents entering candidate top 10
 *                        minus relevant documents lost from baseline top 10;
 *       rerankingGain  — within-positive reranking of documents already in
 *                        both top 10s (including high-qrel promotions).
 *     For each query: nDCG delta = discoveryGain + rerankingGain.
 *   - Computes exact paired query-level wins/losses/ties, exact two-sided
 *     sign-test p, and a seeded paired bootstrap 95% CI (`seed: 42`,
 *     `resamples: 2000`) between any two arms (e.g. Candidate vs BM25,
 *     Candidate vs B0, Candidate vs B1).
 *   - Records per-arm latency telemetry (wall time plus optional reported
 *     per-query latency quantiles and token usage).
 *
 * Official nDCG@10 uses linear qrels gain by default (matching NIST
 * trec_eval / pytrec_eval / BEIR `EvaluateRetrieval`); exponential gain is
 * available via `ndcgGainMode: "exponential"`. The module is deterministic
 * for fixed inputs, seed and resamples (wall-clock latency aside).
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import {
  BEIR_DATASETS,
  BEIR_DEFAULT_BOOTSTRAP_RESAMPLES,
  BEIR_DEFAULT_BOOTSTRAP_SEED,
  CQADUPSTACK_SUBFORUMS,
  compareBeirPairedScores,
  computeBeirMetrics,
  computeBm25Rankings,
  exactTwoSidedSignTestP,
  isBeirDatasetId,
  loadBeirDataset,
  type BeirAccessStatus,
  type BeirCorpusDocument,
  type BeirDatasetId,
  type BeirDatasetUnit,
  type BeirNdcgGainMode,
  type BeirQuery,
  type BeirQrel,
  type BeirQrelsInput,
  type BeirRankingsInput,
  type BeirSplit,
  type LoadedBeirDataset,
} from "./beir.ts";

/* ------------------------------------------------------------------------- */
/* Constants and schemas                                                     */
/* ------------------------------------------------------------------------- */

export const P63_BEIR_TRANSFER_SCHEMA = "cortex/beir-transfer@1" as const;
export const P63_DEFAULT_BOOTSTRAP_SEED = BEIR_DEFAULT_BOOTSTRAP_SEED;
export const P63_DEFAULT_BOOTSTRAP_RESAMPLES = BEIR_DEFAULT_BOOTSTRAP_RESAMPLES;
export const P63_DEFAULT_RANKING_DEPTH = 100;
export const P63_NDCG_CUTOFF = 10;

export const P63_PRIMARY_BEIR_CORPUS = "scifact" as const;
export const P63_SECONDARY_BEIR_CORPUS = "nfcorpus" as const;
/** Default unseen third transfer corpus; any official BEIR corpus may replace it. */
export const P63_DEFAULT_THIRD_BEIR_CORPUS = "fiqa" as const;

export const P63_DEFAULT_TRANSFER_CORPORA = [
  { corpusId: P63_PRIMARY_BEIR_CORPUS, role: "primary" },
  { corpusId: P63_SECONDARY_BEIR_CORPUS, role: "secondary" },
  { corpusId: P63_DEFAULT_THIRD_BEIR_CORPUS, role: "unseen_transfer" },
] as const;

export const P63_TRANSFER_ARM_IDS = {
  bm25: "bm25",
  b0: "B0",
  b1: "B1",
  candidate: "candidate",
} as const;

export type P63CorpusRole = "primary" | "secondary" | "unseen_transfer";

export type P63CorpusUnmeasuredReasonCode =
  | "missing_corpus_directory"
  | "corpus_path_not_directory"
  | "missing_corpus_files"
  | "invalid_corpus"
  | "empty_corpus"
  | "no_judged_queries"
  | "official_count_mismatch"
  | "arm_execution_failed";

export type P63ArmPairComparison = {
  baselineArm: string;
  candidateArm: string;
  n: number;
  wins: number;
  losses: number;
  ties: number;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  signTestP: number;
  bootstrapCi95: [number, number];
  bootstrap: { seed: number; resamples: number };
  tolerance: number;
  bothZeroCount: number;
  zeroHitAt10: P63ZeroHitComparison;
  zeroHitAt100: P63ZeroHitComparison;
  decomposition: P63NdcgDeltaDecomposition;
};

/* ------------------------------------------------------------------------- */
/* Small utilities                                                           */
/* ------------------------------------------------------------------------- */

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function roundMs(value: number): number {
  return Number(value.toFixed(6));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function quantileSorted(sorted: readonly number[], probability: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sorted[lower] ?? 0;
  const upperValue = sorted[upper] ?? lowerValue;
  if (lower === upper) return lowerValue;
  return lowerValue + (upperValue - lowerValue) * (position - lower);
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function defaultRoleForCorpus(corpusId: string): P63CorpusRole {
  if (corpusId === P63_PRIMARY_BEIR_CORPUS) return "primary";
  if (corpusId === P63_SECONDARY_BEIR_CORPUS) return "secondary";
  return "unseen_transfer";
}

/* ------------------------------------------------------------------------- */
/* Corpus location, inspection and loading                                   */
/* ------------------------------------------------------------------------- */

export interface P63CorpusLocation {
  corpusId: string;
  /** Explicit directory of an official BEIR corpus. */
  datasetDir?: string;
  /** Cache root containing `<corpusId>/`; defaults to CORTEX_BENCH_CACHE_DIR or ~/.local/state/cortex-bench-cache. */
  cacheRoot?: string;
  env?: Record<string, string | undefined>;
  split?: BeirSplit;
  requireOfficialCounts?: boolean;
  requireAllCqadupstackSubforums?: boolean;
}

export interface P63CorpusCounts {
  documents: number;
  /** Number of judged queries evaluated (queries present in qrels). */
  queries: number;
  /** Number of query rows in queries.jsonl. */
  queryRows: number;
  qrels: number;
}

export interface P63OfficialCorpusMetadata {
  knownDatasetId: BeirDatasetId | null;
  name: string | null;
  accessStatus: BeirAccessStatus | null;
  expectedDocuments: number | null;
  expectedQueries: number | null;
  /** Null for unknown ids; otherwise exact match of document + judged query counts. */
  countsMatchOfficial: boolean | null;
}

export interface P63CorpusLoadBase {
  corpusId: string;
  split: BeirSplit;
  requestedDir: string;
  datasetDir: string | null;
  origin: "external";
  fixtureFallbackUsed: false;
}

export interface P63MeasuredBeirCorpus extends P63CorpusLoadBase {
  status: "measured";
  reasonCode: null;
  reason: null;
  missingFiles: string[];
  loaded: LoadedBeirDataset;
  counts: P63CorpusCounts;
  officialMetadata: P63OfficialCorpusMetadata;
}

export interface P63UnmeasuredBeirCorpus extends P63CorpusLoadBase {
  status: "unmeasured";
  reasonCode: P63CorpusUnmeasuredReasonCode;
  reason: string;
  missingFiles: string[];
  loaded: null;
  counts: P63CorpusCounts | null;
  officialMetadata: P63OfficialCorpusMetadata;
}

export type P63BeirCorpusLoadResult =
  | P63MeasuredBeirCorpus
  | P63UnmeasuredBeirCorpus;

export function resolveBeirTransferCacheRoot(
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.CORTEX_BENCH_CACHE_DIR?.trim();
  if (override && override.length > 0) return resolve(override);
  return resolve(join(homedir(), ".local", "state", "cortex-bench-cache"));
}

export function resolveBeirTransferCorpusDir(input: P63CorpusLocation): string {
  if (typeof input.datasetDir === "string" && input.datasetDir.trim().length > 0) {
    return resolve(input.datasetDir);
  }
  const cacheRoot =
    typeof input.cacheRoot === "string" && input.cacheRoot.trim().length > 0
      ? resolve(input.cacheRoot)
      : resolveBeirTransferCacheRoot(input.env ?? process.env);
  return join(cacheRoot, input.corpusId);
}

function officialMetadataFor(
  corpusId: string,
  counts: Pick<P63CorpusCounts, "documents" | "queries"> | null,
): P63OfficialCorpusMetadata {
  const metadata = isBeirDatasetId(corpusId) ? BEIR_DATASETS[corpusId] : null;
  if (metadata === null) {
    return {
      knownDatasetId: null,
      name: null,
      accessStatus: null,
      expectedDocuments: null,
      expectedQueries: null,
      countsMatchOfficial: null,
    };
  }
  const countsMatchOfficial =
    counts === null
      ? null
      : counts.documents === metadata.nDocuments &&
        counts.queries === metadata.nQueries;
  return {
    knownDatasetId: metadata.id,
    name: metadata.name,
    accessStatus: metadata.accessStatus,
    expectedDocuments: metadata.nDocuments,
    expectedQueries: metadata.nQueries,
    countsMatchOfficial,
  };
}

function standardRootCandidates(dir: string, corpusId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [dir, join(dir, basename(dir)), join(dir, corpusId)]) {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function inspectStandardCandidate(
  dir: string,
  split: BeirSplit,
): { missing: string[]; present: number } {
  const missing: string[] = [];
  let present = 0;
  if (isRegularFile(join(dir, "corpus.jsonl"))) present += 1;
  else missing.push("corpus.jsonl");
  if (isRegularFile(join(dir, "queries.jsonl"))) present += 1;
  else missing.push("queries.jsonl");
  const hasQrels =
    isRegularFile(join(dir, "qrels", `${split}.tsv`)) ||
    isRegularFile(join(dir, "qrels", `${split}.txt`));
  if (hasQrels) present += 1;
  else missing.push(`qrels/${split}.tsv`);
  return { missing, present };
}

function inspectStandardDirectory(
  dir: string,
  corpusId: string,
  split: BeirSplit,
): { rootDir: string; missingFiles: string[]; presentCount: number } {
  let best:
    | { rootDir: string; missingFiles: string[]; presentCount: number }
    | null = null;
  for (const candidate of standardRootCandidates(dir, corpusId)) {
    if (!isDirectoryPath(candidate)) continue;
    const check = inspectStandardCandidate(candidate, split);
    if (best === null || check.present > best.presentCount) {
      best = {
        rootDir: candidate,
        missingFiles: check.missing,
        presentCount: check.present,
      };
    }
    if (check.present === 3) break;
  }
  if (best !== null) return best;
  return {
    rootDir: dir,
    missingFiles: ["corpus.jsonl", "queries.jsonl", `qrels/${split}.tsv`],
    presentCount: 0,
  };
}

function looksLikeCqadupstackRoot(root: string): boolean {
  return CQADUPSTACK_SUBFORUMS.every((subforum) =>
    isDirectoryPath(join(root, subforum)),
  );
}

function findCqadupstackAttemptRoot(
  dir: string,
  corpusId: string,
): string | null {
  const candidates = [dir, join(dir, "cqadupstack"), join(dir, "cqadupstack", "cqadupstack")];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (!isDirectoryPath(resolved)) continue;
    if (looksLikeCqadupstackRoot(resolved)) return resolved;
  }
  if (corpusId === "cqadupstack" || basename(dir) === "cqadupstack") {
    return dir;
  }
  return null;
}

function inspectCqadupstackCandidate(
  root: string,
  split: BeirSplit,
  requireAll: boolean,
): string[] {
  const missing: string[] = [];
  let completeUnits = 0;
  for (const subforum of CQADUPSTACK_SUBFORUMS) {
    const unitDir = join(root, subforum);
    if (!isDirectoryPath(unitDir)) {
      if (requireAll) {
        missing.push(
          `${subforum}/corpus.jsonl`,
          `${subforum}/queries.jsonl`,
          `${subforum}/qrels/${split}.tsv`,
        );
      }
      continue;
    }
    let unitComplete = true;
    if (!isRegularFile(join(unitDir, "corpus.jsonl"))) {
      missing.push(`${subforum}/corpus.jsonl`);
      unitComplete = false;
    }
    if (!isRegularFile(join(unitDir, "queries.jsonl"))) {
      missing.push(`${subforum}/queries.jsonl`);
      unitComplete = false;
    }
    const hasQrels =
      isRegularFile(join(unitDir, "qrels", `${split}.tsv`)) ||
      isRegularFile(join(unitDir, "qrels", `${split}.txt`));
    if (!hasQrels) {
      missing.push(`${subforum}/qrels/${split}.tsv`);
      unitComplete = false;
    }
    if (unitComplete) completeUnits += 1;
  }
  if (!requireAll && completeUnits === 0 && missing.length === 0) {
    missing.push(`qrels/${split}.tsv`);
  }
  return missing;
}

export async function loadBeirTransferCorpus(
  input: P63CorpusLocation,
): Promise<P63BeirCorpusLoadResult> {
  if (!isRecord(input) || typeof input.corpusId !== "string" || input.corpusId.trim().length === 0) {
    throw new Error("loadBeirTransferCorpus: corpusId must be a non-empty string");
  }
  const corpusId = input.corpusId.trim();
  const split = input.split ?? "test";
  const requestedDir = resolveBeirTransferCorpusDir({ ...input, corpusId });

  const unmeasured = (
    reasonCode: P63CorpusUnmeasuredReasonCode,
    reason: string,
    missingFiles: readonly string[],
    counts: P63CorpusCounts | null = null,
  ): P63UnmeasuredBeirCorpus => ({
    corpusId,
    split,
    requestedDir,
    datasetDir: null,
    origin: "external",
    fixtureFallbackUsed: false,
    status: "unmeasured",
    reasonCode,
    reason,
    missingFiles: [...missingFiles],
    loaded: null,
    counts,
    officialMetadata: officialMetadataFor(corpusId, counts),
  });

  if (!existsSync(requestedDir)) {
    return unmeasured(
      "missing_corpus_directory",
      `missing_corpus_directory: official BEIR corpus directory does not exist: ${requestedDir}`,
      ["corpus.jsonl", "queries.jsonl", `qrels/${split}.tsv`],
    );
  }
  if (!isDirectoryPath(requestedDir)) {
    return unmeasured(
      "corpus_path_not_directory",
      `corpus_path_not_directory: official BEIR corpus path is not a directory: ${requestedDir}`,
      ["corpus.jsonl", "queries.jsonl", `qrels/${split}.tsv`],
    );
  }

  const requireAllSubforums = input.requireAllCqadupstackSubforums !== false;
  const cqadupstackRoot = findCqadupstackAttemptRoot(requestedDir, corpusId);
  let loaded: LoadedBeirDataset;

  if (cqadupstackRoot !== null) {
    const missing = inspectCqadupstackCandidate(
      cqadupstackRoot,
      split,
      requireAllSubforums,
    );
    if (missing.length > 0) {
      return unmeasured(
        "missing_corpus_files",
        `missing_corpus_files: official BEIR CQADupStack corpus at ${cqadupstackRoot} is missing: ${missing.join(", ")}`,
        missing,
      );
    }
    try {
      loaded = await loadBeirDataset(cqadupstackRoot, {
        split,
        datasetId: "cqadupstack",
        requireAllCqadupstackSubforums: requireAllSubforums,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return unmeasured(
        "invalid_corpus",
        `invalid_corpus: failed to load CQADupStack at ${cqadupstackRoot}: ${message}`,
        [],
      );
    }
  } else {
    const layout = inspectStandardDirectory(requestedDir, corpusId, split);
    if (layout.missingFiles.length > 0) {
      return unmeasured(
        "missing_corpus_files",
        `missing_corpus_files: official BEIR corpus at ${layout.rootDir} is missing: ${layout.missingFiles.join(", ")}`,
        layout.missingFiles,
      );
    }
    try {
      loaded = await loadBeirDataset(layout.rootDir, {
        split,
        datasetId: corpusId,
        requireAllCqadupstackSubforums: requireAllSubforums,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return unmeasured(
        "invalid_corpus",
        `invalid_corpus: failed to load BEIR corpus at ${layout.rootDir}: ${message}`,
        [],
      );
    }
  }

  if (loaded.corpus.length === 0) {
    return unmeasured(
      "empty_corpus",
      `empty_corpus: ${loaded.datasetDir} corpus.jsonl contains 0 documents`,
      [],
    );
  }
  if (loaded.judgedQueryIds.length === 0) {
    return unmeasured(
      "no_judged_queries",
      `no_judged_queries: ${loaded.datasetDir} has no qrels rows whose query-id appears in queries.jsonl`,
      [],
    );
  }

  const counts: P63CorpusCounts = {
    documents: loaded.nDocuments,
    queries: loaded.nQueries,
    queryRows: loaded.nQueryRows,
    qrels: loaded.nQrels,
  };
  const officialMetadata = officialMetadataFor(corpusId, counts);
  if (
    input.requireOfficialCounts === true &&
    officialMetadata.knownDatasetId !== null &&
    officialMetadata.countsMatchOfficial === false
  ) {
    return unmeasured(
      "official_count_mismatch",
      `official_count_mismatch: ${corpusId} expected ${officialMetadata.expectedDocuments} documents / ${officialMetadata.expectedQueries} judged queries, got ${counts.documents} / ${counts.queries}`,
      [],
    );
  }

  return {
    corpusId,
    split,
    requestedDir,
    datasetDir: loaded.datasetDir,
    origin: "external",
    fixtureFallbackUsed: false,
    status: "measured",
    reasonCode: null,
    reason: null,
    missingFiles: [],
    loaded,
    counts,
    officialMetadata,
  };
}

/* ------------------------------------------------------------------------- */
/* Ranking normalization and stage attribution                               */
/* ------------------------------------------------------------------------- */

export interface P63MetricOptions {
  ndcgGainMode?: BeirNdcgGainMode;
  ignoreIdenticalIds?: boolean;
}

function normalizeQrelsMap(
  input: BeirQrelsInput,
): Map<string, Map<string, number>> {
  const byQuery = new Map<string, Map<string, number>>();
  const ensure = (queryId: string): Map<string, number> => {
    let map = byQuery.get(queryId);
    if (map === undefined) {
      map = new Map<string, number>();
      byQuery.set(queryId, map);
    }
    return map;
  };
  const upsert = (queryId: string, docId: string, relevance: number): void => {
    const map = ensure(queryId);
    if (!Number.isFinite(relevance) || relevance <= 0) return;
    map.set(docId, Math.max(map.get(docId) ?? 0, relevance));
  };
  if (Array.isArray(input)) {
    for (const row of input as readonly BeirQrel[]) {
      upsert(row.queryId, row.docId, row.relevance);
    }
    return byQuery;
  }
  if (input instanceof Map) {
    const mapInput = input as ReadonlyMap<string, ReadonlyMap<string, number>>;
    for (const [queryId, docs] of mapInput) {
      for (const [docId, relevance] of docs) upsert(queryId, docId, relevance);
    }
    return byQuery;
  }
  const recordInput = input as Readonly<
    Record<string, Readonly<Record<string, number>>>
  >;
  for (const [queryId, docs] of Object.entries(recordInput)) {
    for (const [docId, rawRelevance] of Object.entries(docs)) {
      upsert(queryId, docId, Number(rawRelevance));
    }
  }
  return byQuery;
}

function normalizeRankingsMap(
  input: BeirRankingsInput,
): Map<string, string[]> {
  const byQuery = new Map<string, string[]>();
  if (Array.isArray(input)) {
    for (const row of input as readonly { queryId: string; docIds: readonly string[] }[]) {
      byQuery.set(row.queryId, [...row.docIds]);
    }
    return byQuery;
  }
  if (input instanceof Map) {
    const mapInput = input as ReadonlyMap<string, readonly string[]>;
    for (const [queryId, docIds] of mapInput) {
      byQuery.set(queryId, [...docIds]);
    }
    return byQuery;
  }
  const recordInput = input as Readonly<Record<string, readonly string[]>>;
  for (const [queryId, docIds] of Object.entries(recordInput)) {
    byQuery.set(queryId, [...docIds]);
  }
  return byQuery;
}

function dedupeRankingList(
  queryId: string,
  docIds: readonly string[],
  ignoreIdenticalIds: boolean,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of docIds) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (ignoreIdenticalIds && raw === queryId) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function gainForNdcg(relevance: number, mode: BeirNdcgGainMode): number {
  if (relevance <= 0) return 0;
  return mode === "exponential" ? Math.pow(2, relevance) - 1 : relevance;
}

export interface P63ArmStageAttribution {
  n: number;
  ndcgAt10: number;
  recallAt10: number;
  recallAt100: number;
  mrrAt10: number;
  zeroHitAt10Count: number;
  zeroHitAt100Count: number;
  zeroHitAt10Rate: number;
  zeroHitAt100Rate: number;
  queriesWithoutPositiveQrels: number;
  ndcgGainMode: BeirNdcgGainMode;
}

export function computeArmStageAttribution(
  qrelsInput: BeirQrelsInput,
  rankingsInput: BeirRankingsInput,
  options: P63MetricOptions = {},
): P63ArmStageAttribution {
  const ndcgGainMode = options.ndcgGainMode ?? "linear";
  const ignoreIdenticalIds = options.ignoreIdenticalIds !== false;
  const metrics = computeBeirMetrics(qrelsInput, rankingsInput, {
    seed: P63_DEFAULT_BOOTSTRAP_SEED,
    resamples: 1,
    ndcgGainMode,
    ignoreIdenticalIds,
  });
  let zeroHitAt10Count = 0;
  let zeroHitAt100Count = 0;
  let queriesWithoutPositiveQrels = 0;
  for (const queryId of metrics.queryIds) {
    const row = metrics.perQuery[queryId];
    if (row === undefined) continue;
    if (row.relevantCount === 0) queriesWithoutPositiveQrels += 1;
    if (row.recall_10 === 0) zeroHitAt10Count += 1;
    if (row.recall_100 === 0) zeroHitAt100Count += 1;
  }
  const n = metrics.n;
  return {
    n,
    ndcgAt10: metrics.ndcg_cut_10,
    recallAt10: metrics.recall_10,
    recallAt100: metrics.recall_100,
    mrrAt10: metrics.mrr_10,
    zeroHitAt10Count,
    zeroHitAt100Count,
    zeroHitAt10Rate: n === 0 ? 0 : zeroHitAt10Count / n,
    zeroHitAt100Rate: n === 0 ? 0 : zeroHitAt100Count / n,
    queriesWithoutPositiveQrels,
    ndcgGainMode,
  };
}

/* ------------------------------------------------------------------------- */
/* Discovery vs within-positive reranking decomposition                      */
/* ------------------------------------------------------------------------- */

export interface P63QueryNdcgDecomposition {
  queryId: string;
  baselineNdcgAt10: number;
  candidateNdcgAt10: number;
  delta: number;
  discoveryGain: number;
  rerankingGain: number;
  newRelevantDocIds: string[];
  lostRelevantDocIds: string[];
  rerankedCommonRelevantDocIds: string[];
  newRelevantEnteringCount: number;
  lostRelevantCount: number;
  rerankedCommonRelevantCount: number;
  baselineZeroHitAt10: boolean;
  candidateZeroHitAt10: boolean;
}

export interface P63NdcgDeltaDecomposition {
  n: number;
  ndcgGainMode: BeirNdcgGainMode;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  totalDelta: number;
  discoveryGain: number;
  /** Within-positive reranking gain: reordering among already-found common docs. */
  rerankingGain: number;
  withinPositiveRerankingGain: number;
  decompositionError: number;
  queriesWithNewRelevantDocs: number;
  queriesWithLostRelevantDocs: number;
  queriesWithRerankedCommonDocs: number;
  perQuery: P63QueryNdcgDecomposition[];
}

interface QueryDecompositionInternal extends P63QueryNdcgDecomposition {
  absoluteError: number;
}

function decomposeSingleQuery(
  queryId: string,
  relevance: ReadonlyMap<string, number>,
  baselineRanked: readonly string[],
  candidateRanked: readonly string[],
  ignoreIdenticalIds: boolean,
  gainMode: BeirNdcgGainMode,
): QueryDecompositionInternal {
  const baseline = dedupeRankingList(queryId, baselineRanked, ignoreIdenticalIds);
  const candidate = dedupeRankingList(queryId, candidateRanked, ignoreIdenticalIds);
  const baselineTop = baseline.slice(0, P63_NDCG_CUTOFF);
  const candidateTop = candidate.slice(0, P63_NDCG_CUTOFF);

  const idealValues = [...relevance.values()]
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((left, right) => right - left)
    .slice(0, P63_NDCG_CUTOFF);
  let idcg = 0;
  idealValues.forEach((rel, index) => {
    idcg += gainForNdcg(rel, gainMode) / Math.log2(index + 2);
  });

  let baselineDcg = 0;
  const baselinePositions = new Map<string, number>();
  baselineTop.forEach((docId, index) => {
    baselinePositions.set(docId, index);
    const rel = relevance.get(docId) ?? 0;
    if (rel > 0) {
      baselineDcg += gainForNdcg(rel, gainMode) / Math.log2(index + 2);
    }
  });
  let candidateDcg = 0;
  const candidatePositions = new Map<string, number>();
  candidateTop.forEach((docId, index) => {
    candidatePositions.set(docId, index);
    const rel = relevance.get(docId) ?? 0;
    if (rel > 0) {
      candidateDcg += gainForNdcg(rel, gainMode) / Math.log2(index + 2);
    }
  });

  let discoveryDcg = 0;
  let rerankDcg = 0;
  const newRelevantDocIds: string[] = [];
  const lostRelevantDocIds: string[] = [];
  const rerankedCommonRelevantDocIds: string[] = [];

  for (const [docId, candidateIndex] of candidatePositions) {
    const rel = relevance.get(docId) ?? 0;
    if (rel <= 0) continue;
    const gainAtCandidate =
      gainForNdcg(rel, gainMode) / Math.log2(candidateIndex + 2);
    const baselineIndex = baselinePositions.get(docId);
    if (baselineIndex === undefined) {
      discoveryDcg += gainAtCandidate;
      newRelevantDocIds.push(docId);
    } else {
      const gainAtBaseline =
        gainForNdcg(rel, gainMode) / Math.log2(baselineIndex + 2);
      rerankDcg += gainAtCandidate - gainAtBaseline;
      if (candidateIndex !== baselineIndex) {
        rerankedCommonRelevantDocIds.push(docId);
      }
    }
  }
  for (const [docId, baselineIndex] of baselinePositions) {
    if (candidatePositions.has(docId)) continue;
    const rel = relevance.get(docId) ?? 0;
    if (rel <= 0) continue;
    discoveryDcg -= gainForNdcg(rel, gainMode) / Math.log2(baselineIndex + 2);
    lostRelevantDocIds.push(docId);
  }

  const baselineNdcgAt10 = idcg === 0 ? 0 : baselineDcg / idcg;
  const candidateNdcgAt10 = idcg === 0 ? 0 : candidateDcg / idcg;
  const discoveryGain = idcg === 0 ? 0 : discoveryDcg / idcg;
  const rerankingGain = idcg === 0 ? 0 : rerankDcg / idcg;
  const delta = candidateNdcgAt10 - baselineNdcgAt10;
  return {
    queryId,
    baselineNdcgAt10,
    candidateNdcgAt10,
    delta,
    discoveryGain,
    rerankingGain,
    newRelevantDocIds,
    lostRelevantDocIds,
    rerankedCommonRelevantDocIds,
    newRelevantEnteringCount: newRelevantDocIds.length,
    lostRelevantCount: lostRelevantDocIds.length,
    rerankedCommonRelevantCount: rerankedCommonRelevantDocIds.length,
    baselineZeroHitAt10: baselineTop.every((docId) => (relevance.get(docId) ?? 0) <= 0),
    candidateZeroHitAt10: candidateTop.every((docId) => (relevance.get(docId) ?? 0) <= 0),
    absoluteError: Math.abs(delta - (discoveryGain + rerankingGain)),
  };
}

export function decomposeNdcg10Delta(
  qrelsInput: BeirQrelsInput,
  baselineRankingsInput: BeirRankingsInput,
  candidateRankingsInput: BeirRankingsInput,
  options: P63MetricOptions = {},
): P63NdcgDeltaDecomposition {
  const gainMode = options.ndcgGainMode ?? "linear";
  const ignoreIdenticalIds = options.ignoreIdenticalIds !== false;
  const qrels = normalizeQrelsMap(qrelsInput);
  const baselineRankings = normalizeRankingsMap(baselineRankingsInput);
  const candidateRankings = normalizeRankingsMap(candidateRankingsInput);
  const queryIds = [...qrels.keys()].sort(compareStrings);

  const perQueryInternal: QueryDecompositionInternal[] = [];
  for (const queryId of queryIds) {
    const relevance = qrels.get(queryId) ?? new Map<string, number>();
    perQueryInternal.push(
      decomposeSingleQuery(
        queryId,
        relevance,
        baselineRankings.get(queryId) ?? [],
        candidateRankings.get(queryId) ?? [],
        ignoreIdenticalIds,
        gainMode,
      ),
    );
  }
  const n = perQueryInternal.length;
  const baselineMean = mean(perQueryInternal.map((row) => row.baselineNdcgAt10));
  const candidateMean = mean(perQueryInternal.map((row) => row.candidateNdcgAt10));
  const totalDelta = mean(perQueryInternal.map((row) => row.delta));
  const discoveryGain = mean(perQueryInternal.map((row) => row.discoveryGain));
  const rerankingGain = mean(perQueryInternal.map((row) => row.rerankingGain));
  let decompositionError = Math.abs(totalDelta - (discoveryGain + rerankingGain));
  for (const row of perQueryInternal) {
    if (row.absoluteError > decompositionError) {
      decompositionError = row.absoluteError;
    }
  }
  const perQuery: P63QueryNdcgDecomposition[] = perQueryInternal.map(
    ({ absoluteError: _absoluteError, ...row }) => row,
  );
  return {
    n,
    ndcgGainMode: gainMode,
    baselineMean,
    candidateMean,
    meanDelta: totalDelta,
    totalDelta,
    discoveryGain,
    rerankingGain,
    withinPositiveRerankingGain: rerankingGain,
    decompositionError,
    queriesWithNewRelevantDocs: perQuery.filter((row) => row.newRelevantEnteringCount > 0).length,
    queriesWithLostRelevantDocs: perQuery.filter((row) => row.lostRelevantCount > 0).length,
    queriesWithRerankedCommonDocs: perQuery.filter((row) => row.rerankedCommonRelevantCount > 0).length,
    perQuery,
  };
}

export const decomposeNdcgDelta = decomposeNdcg10Delta;

/* ------------------------------------------------------------------------- */
/* Paired comparison and zero-hit stage attribution                          */
/* ------------------------------------------------------------------------- */

export interface P63ZeroHitComparison {
  baselineCount: number;
  candidateCount: number;
  bothZeroCount: number;
  /** Baseline zero-hit, candidate hit: new discovery on a previously failed query. */
  baselineZeroCandidateHitCount: number;
  /** Baseline hit, candidate zero-hit: regression to zero discovery. */
  baselineHitCandidateZeroCount: number;
}

export interface CompareBeirTransferArmsInput extends P63MetricOptions {
  qrels: BeirQrelsInput;
  baselineRankings: BeirRankingsInput;
  candidateRankings: BeirRankingsInput;
  baselineArm?: string;
  candidateArm?: string;
  seed?: number;
  resamples?: number;
  tolerance?: number;
}

function hasRelevantHit(
  queryId: string,
  ranked: readonly string[],
  relevance: ReadonlyMap<string, number>,
  cutoff: number,
  ignoreIdenticalIds: boolean,
): boolean {
  const list = dedupeRankingList(queryId, ranked, ignoreIdenticalIds).slice(0, cutoff);
  for (const docId of list) {
    if ((relevance.get(docId) ?? 0) > 0) return true;
  }
  return false;
}

function computeZeroHitComparison(
  qrels: ReadonlyMap<string, ReadonlyMap<string, number>>,
  baselineRankings: ReadonlyMap<string, readonly string[]>,
  candidateRankings: ReadonlyMap<string, readonly string[]>,
  queryIds: readonly string[],
  cutoff: number,
  ignoreIdenticalIds: boolean,
): P63ZeroHitComparison {
  let baselineCount = 0;
  let candidateCount = 0;
  let bothZeroCount = 0;
  let baselineZeroCandidateHitCount = 0;
  let baselineHitCandidateZeroCount = 0;
  for (const queryId of queryIds) {
    const relevance = qrels.get(queryId) ?? new Map<string, number>();
    const baselineHit = hasRelevantHit(
      queryId,
      baselineRankings.get(queryId) ?? [],
      relevance,
      cutoff,
      ignoreIdenticalIds,
    );
    const candidateHit = hasRelevantHit(
      queryId,
      candidateRankings.get(queryId) ?? [],
      relevance,
      cutoff,
      ignoreIdenticalIds,
    );
    if (!baselineHit) baselineCount += 1;
    if (!candidateHit) candidateCount += 1;
    if (!baselineHit && !candidateHit) bothZeroCount += 1;
    if (!baselineHit && candidateHit) baselineZeroCandidateHitCount += 1;
    if (baselineHit && !candidateHit) baselineHitCandidateZeroCount += 1;
  }
  return {
    baselineCount,
    candidateCount,
    bothZeroCount,
    baselineZeroCandidateHitCount,
    baselineHitCandidateZeroCount,
  };
}

export function compareBeirTransferArms(
  input: CompareBeirTransferArmsInput,
): P63ArmPairComparison {
  const baselineArm = input.baselineArm ?? "baseline";
  const candidateArm = input.candidateArm ?? "candidate";
  const seed = input.seed ?? P63_DEFAULT_BOOTSTRAP_SEED;
  const resamples = Math.max(
    1,
    Math.trunc(input.resamples ?? P63_DEFAULT_BOOTSTRAP_RESAMPLES),
  );
  const tolerance = input.tolerance ?? 1e-12;
  const ndcgGainMode = input.ndcgGainMode ?? "linear";
  const ignoreIdenticalIds = input.ignoreIdenticalIds !== false;

  const decomposition = decomposeNdcg10Delta(
    input.qrels,
    input.baselineRankings,
    input.candidateRankings,
    { ndcgGainMode, ignoreIdenticalIds },
  );
  const baselineScores: Record<string, number> = {};
  const candidateScores: Record<string, number> = {};
  for (const row of decomposition.perQuery) {
    baselineScores[row.queryId] = row.baselineNdcgAt10;
    candidateScores[row.queryId] = row.candidateNdcgAt10;
  }
  const paired = compareBeirPairedScores(baselineScores, candidateScores, {
    seed,
    resamples,
    tolerance,
  });

  const qrels = normalizeQrelsMap(input.qrels);
  const baselineRankings = normalizeRankingsMap(input.baselineRankings);
  const candidateRankings = normalizeRankingsMap(input.candidateRankings);
  const queryIds = [...qrels.keys()].sort(compareStrings);
  const zeroHitAt10 = computeZeroHitComparison(
    qrels,
    baselineRankings,
    candidateRankings,
    queryIds,
    P63_NDCG_CUTOFF,
    ignoreIdenticalIds,
  );
  const zeroHitAt100 = computeZeroHitComparison(
    qrels,
    baselineRankings,
    candidateRankings,
    queryIds,
    P63_DEFAULT_RANKING_DEPTH,
    ignoreIdenticalIds,
  );

  return {
    baselineArm,
    candidateArm,
    n: paired.n,
    wins: paired.wins,
    losses: paired.losses,
    ties: paired.ties,
    baselineMean: paired.baselineMean,
    candidateMean: paired.candidateMean,
    meanDelta: paired.meanDelta,
    signTestP: paired.signTestP,
    bootstrapCi95: paired.bootstrapCi95,
    bootstrap: paired.bootstrap,
    tolerance,
    bothZeroCount: zeroHitAt10.bothZeroCount,
    zeroHitAt10,
    zeroHitAt100,
    decomposition,
  };
}

/* ------------------------------------------------------------------------- */
/* Arms, latency telemetry and per-corpus evaluation                         */
/* ------------------------------------------------------------------------- */

export interface P63QueryLatencySample {
  queryId: string;
  latencyMs: number;
}

export interface P63ArmRunOutput {
  rankings: BeirRankingsInput;
  /** Optional per-query timings in ms keyed by query id or as sample rows. */
  queryLatencyMs?:
    | Readonly<Record<string, number>>
    | readonly P63QueryLatencySample[];
  tokensUsed?: number;
}

export type P63ArmRunResult = BeirRankingsInput | P63ArmRunOutput;

/** Blind dataset projection: only datasetId, corpus and queries reach arms. */
export interface P63BlindBeirDataset {
  datasetId: string;
  corpus: BeirCorpusDocument[];
  queries: BeirQuery[];
}

/** Blind unit projection: no qrels, judgedQueryIds or relevance labels. */
export interface P63BlindBeirUnit {
  id: string;
  corpus: BeirCorpusDocument[];
  queries: BeirQuery[];
}

export interface P63ArmRankContext {
  corpusId: string;
  role: P63CorpusRole;
  split: BeirSplit;
  dataset: P63BlindBeirDataset;
  unit: P63BlindBeirUnit;
  topK: number;
}

function sanitizeBlindCorpus(
  corpus: readonly BeirCorpusDocument[],
): BeirCorpusDocument[] {
  return corpus.map((document) => ({
    id: document.id,
    title: document.title,
    text: document.text,
  }));
}

function sanitizeBlindQueries(queries: readonly BeirQuery[]): BeirQuery[] {
  return queries.map((query) => ({ id: query.id, text: query.text }));
}

function buildBlindArmRankContext(params: {
  corpusId: string;
  role: P63CorpusRole;
  split: BeirSplit;
  dataset: LoadedBeirDataset;
  unit: BeirDatasetUnit;
  topK: number;
}): P63ArmRankContext {
  return {
    corpusId: params.corpusId,
    role: params.role,
    split: params.split,
    dataset: {
      datasetId: params.dataset.datasetId,
      corpus: sanitizeBlindCorpus(params.dataset.corpus),
      queries: sanitizeBlindQueries(params.dataset.queries),
    },
    unit: {
      id: params.unit.id,
      corpus: sanitizeBlindCorpus(params.unit.corpus),
      queries: sanitizeBlindQueries(params.unit.queries),
    },
    topK: params.topK,
  };
}

export interface P63TransferArm {
  armId: string;
  description?: string;
  rank?: (ctx: P63ArmRankContext) => P63ArmRunResult | Promise<P63ArmRunResult>;
}

export interface P63Bm25TransferArmOptions {
  armId?: string;
  k1?: number;
  b?: number;
}

export function createBm25TransferArm(
  options: P63Bm25TransferArmOptions = {},
): P63TransferArm {
  const armId = options.armId ?? P63_TRANSFER_ARM_IDS.bm25;
  return {
    armId,
    description: "Okapi BM25 (keyless lexical baseline)",
    rank: (ctx) => {
      return computeBm25Rankings(ctx.unit.corpus, ctx.unit.queries, {
        ...(options.k1 !== undefined ? { k1: options.k1 } : {}),
        ...(options.b !== undefined ? { b: options.b } : {}),
        topK: ctx.topK,
      });
    },
  };
}

export interface P63LatencyTelemetry {
  source: "reported_per_query" | "measured_wall";
  wallMs: number;
  n: number;
  timedQueryCount: number;
  meanQueryMs: number | null;
  p50QueryMs: number | null;
  p95QueryMs: number | null;
  maxQueryMs: number | null;
  tokensUsed: number | null;
}

function isRankingsInputLike(value: unknown): boolean {
  if (value instanceof Map || Array.isArray(value)) return true;
  if (!isRecord(value)) return false;
  for (const entry of Object.values(value)) {
    if (Array.isArray(entry)) {
      if (entry.some((item) => typeof item !== "string")) return false;
    }
  }
  return true;
}

function isArmRunOutput(value: unknown): value is P63ArmRunOutput {
  if (!isRecord(value)) return false;
  if (!("rankings" in value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set(["rankings", "queryLatencyMs", "tokensUsed"]);
  if (!keys.every((key) => allowed.has(key))) return false;
  return isRankingsInputLike(value.rankings);
}

function parseQueryLatencyMap(
  raw: P63ArmRunOutput["queryLatencyMs"],
  label: string,
): Map<string, number> {
  const result = new Map<string, number>();
  if (raw === undefined) return result;
  const add = (queryId: string, latencyMs: number): void => {
    if (queryId.trim().length === 0) {
      throw new Error(`${label}: queryLatencyMs contains an empty queryId`);
    }
    if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) {
      throw new Error(`${label}: queryLatencyMs[${queryId}] must be a finite non-negative number`);
    }
    result.set(queryId, latencyMs);
  };
  if (Array.isArray(raw)) {
    for (const sample of raw as readonly P63QueryLatencySample[]) {
      if (!isRecord(sample)) {
        throw new Error(`${label}: queryLatencyMs sample must be an object`);
      }
      add(String(sample.queryId ?? ""), sample.latencyMs as number);
    }
    return result;
  }
  if (!isRecord(raw)) {
    throw new Error(`${label}: queryLatencyMs must be an object or array`);
  }
  for (const [queryId, latencyMs] of Object.entries(raw)) {
    add(queryId, latencyMs as number);
  }
  return result;
}

function normalizeArmRunResult(
  raw: unknown,
  label: string,
): { rankings: BeirRankingsInput; latency: Map<string, number>; tokensUsed: number | null } {
  if (raw === null || raw === undefined) {
    throw new Error(`${label}: ranker returned ${String(raw)}`);
  }
  if (isArmRunOutput(raw)) {
    let tokensUsed: number | null = null;
    if (raw.tokensUsed !== undefined) {
      if (
        typeof raw.tokensUsed !== "number" ||
        !Number.isFinite(raw.tokensUsed) ||
        raw.tokensUsed < 0
      ) {
        throw new Error(`${label}: tokensUsed must be a finite non-negative number`);
      }
      tokensUsed = raw.tokensUsed;
    }
    return {
      rankings: raw.rankings,
      latency: parseQueryLatencyMap(raw.queryLatencyMs, label),
      tokensUsed,
    };
  }
  return { rankings: raw as BeirRankingsInput, latency: new Map(), tokensUsed: null };
}

function buildLatencyTelemetry(params: {
  wallMs: number;
  n: number;
  reported: readonly number[];
  tokensUsed: number | null;
}): P63LatencyTelemetry {
  if (params.reported.length === 0) {
    return {
      source: "measured_wall",
      wallMs: roundMs(params.wallMs),
      n: params.n,
      timedQueryCount: 0,
      meanQueryMs: null,
      p50QueryMs: null,
      p95QueryMs: null,
      maxQueryMs: null,
      tokensUsed: params.tokensUsed,
    };
  }
  const sorted = [...params.reported].sort((left, right) => left - right);
  return {
    source: "reported_per_query",
    wallMs: roundMs(params.wallMs),
    n: params.n,
    timedQueryCount: params.reported.length,
    meanQueryMs: roundMs(mean(params.reported)),
    p50QueryMs: roundMs(quantileSorted(sorted, 0.5)),
    p95QueryMs: roundMs(quantileSorted(sorted, 0.95)),
    maxQueryMs: roundMs(sorted[sorted.length - 1] ?? 0),
    tokensUsed: params.tokensUsed,
  };
}

export interface P63ArmUnitStageResult {
  unitId: string;
  stage: P63ArmStageAttribution;
}

export interface P63ArmStageResult extends P63ArmStageAttribution {
  armId: string;
  unitCount: number;
  perUnit: P63ArmUnitStageResult[];
  latency: P63LatencyTelemetry;
}

export interface P63CorpusDatasetSummary {
  datasetId: string;
  split: BeirSplit;
  isCqadupstack: boolean;
  unitIds: string[];
  nDocuments: number;
  nQueries: number;
  queryRows: number;
  nQrels: number;
  contentSha256: string;
  splitHash: string;
}

export interface P63ComparisonPair {
  baselineArm: string;
  candidateArm: string;
}

export interface EvaluateBeirTransferCorpusInput extends P63CorpusLocation {
  role?: P63CorpusRole;
  /** Preloaded dataset; bypasses directory loading while keeping explicit corpus metadata. */
  dataset?: LoadedBeirDataset;
  arms?: readonly P63TransferArm[];
  baselineArm?: string;
  candidateArm?: string;
  /** Explicit pairs; default compares candidateArm against every other arm. */
  comparisonPairs?: readonly P63ComparisonPair[];
  topK?: number;
  seed?: number;
  resamples?: number;
  ndcgGainMode?: BeirNdcgGainMode;
  ignoreIdenticalIds?: boolean;
  tolerance?: number;
  bm25?: { k1?: number; b?: number };
}

export interface P63CorpusTransferResult {
  schema: typeof P63_BEIR_TRANSFER_SCHEMA;
  corpusId: string;
  role: P63CorpusRole;
  status: "measured" | "unmeasured";
  reasonCode: P63CorpusUnmeasuredReasonCode | null;
  reason: string | null;
  requestedDir: string;
  datasetDir: string | null;
  split: BeirSplit;
  origin: "external";
  fixtureFallbackUsed: false;
  missingFiles: string[];
  counts: P63CorpusCounts | null;
  officialMetadata: P63OfficialCorpusMetadata;
  dataset: P63CorpusDatasetSummary | null;
  armOrder: string[];
  baselineArm: string | null;
  candidateArm: string | null;
  arms: Record<string, P63ArmStageResult>;
  comparisons: P63ArmPairComparison[];
  topK: number;
  bootstrap: { seed: number; resamples: number };
  ndcgGainMode: BeirNdcgGainMode;
}

interface InternalArm {
  armId: string;
  stage: P63ArmStageAttribution;
  perUnit: P63ArmUnitStageResult[];
  latency: P63LatencyTelemetry;
  rankingsFlat: Record<string, string[]>;
  qrelsFlat: Record<string, Record<string, number>>;
}

function resolveTransferArms(
  rawArms: readonly P63TransferArm[] | undefined,
  bm25: { k1?: number; b?: number } | undefined,
): { arms: Array<{ armId: string; rank: (ctx: P63ArmRankContext) => P63ArmRunResult | Promise<P63ArmRunResult> }>; armOrder: string[] } {
  const source =
    rawArms !== undefined && rawArms.length > 0
      ? [...rawArms]
      : [createBm25TransferArm(bm25 ?? {})];
  const seen = new Set<string>();
  const arms = source.map((arm) => {
    if (!isRecord(arm) || typeof arm.armId !== "string" || arm.armId.trim().length === 0) {
      throw new Error("BEIR transfer arm needs a non-empty armId");
    }
    const armId = arm.armId.trim();
    if (seen.has(armId)) throw new Error(`duplicate BEIR transfer arm "${armId}"`);
    seen.add(armId);
    let rankFn = arm.rank;
    if (rankFn === undefined) {
      if (armId === P63_TRANSFER_ARM_IDS.bm25) {
        rankFn = createBm25TransferArm(bm25 ?? {}).rank;
      } else {
        throw new Error(`BEIR transfer arm "${armId}" needs a rank provider`);
      }
    }
    if (typeof rankFn !== "function") {
      throw new Error(`BEIR transfer arm "${armId}" rank provider must be a function`);
    }
    const rank = rankFn;
    return { armId, rank };
  });
  return { arms, armOrder: arms.map((arm) => arm.armId) };
}

function resolveBaselineAndCandidate(
  armOrder: readonly string[],
  baselineOption: string | undefined,
  candidateOption: string | undefined,
): { baselineArm: string; candidateArm: string } {
  const hasArm = (id: string): boolean => armOrder.includes(id);
  let baselineArm = baselineOption;
  if (baselineArm === undefined) {
    baselineArm = hasArm(P63_TRANSFER_ARM_IDS.bm25)
      ? P63_TRANSFER_ARM_IDS.bm25
      : (armOrder[0] ?? "");
  }
  if (!hasArm(baselineArm)) {
    throw new Error(`BEIR transfer baselineArm "${baselineArm}" is not in the requested arms`);
  }
  let candidateArm = candidateOption;
  if (candidateArm === undefined) {
    if (hasArm("candidate")) candidateArm = "candidate";
    else {
      const nonBaseline = armOrder.find((armId) => armId !== baselineArm);
      candidateArm = nonBaseline ?? baselineArm;
    }
  }
  if (!hasArm(candidateArm)) {
    throw new Error(`BEIR transfer candidateArm "${candidateArm}" is not in the requested arms`);
  }
  return { baselineArm, candidateArm };
}

function resolveComparisonPairs(
  armOrder: readonly string[],
  baselineArm: string,
  candidateArm: string,
  explicit: readonly P63ComparisonPair[] | undefined,
): P63ComparisonPair[] {
  const hasArm = (id: string): boolean => armOrder.includes(id);
  if (explicit !== undefined && explicit.length > 0) {
    const seen = new Set<string>();
    const pairs: P63ComparisonPair[] = [];
    for (const pair of explicit) {
      if (!isRecord(pair) || typeof pair.baselineArm !== "string" || typeof pair.candidateArm !== "string") {
        throw new Error("BEIR transfer comparisonPair needs baselineArm and candidateArm");
      }
      if (!hasArm(pair.baselineArm)) {
        throw new Error(`BEIR transfer comparison baselineArm "${pair.baselineArm}" is not in the requested arms`);
      }
      if (!hasArm(pair.candidateArm)) {
        throw new Error(`BEIR transfer comparison candidateArm "${pair.candidateArm}" is not in the requested arms`);
      }
      if (pair.baselineArm === pair.candidateArm) {
        throw new Error(`BEIR transfer comparison pair must use two distinct arms (${pair.baselineArm})`);
      }
      const key = `${pair.baselineArm}\u0000${pair.candidateArm}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ baselineArm: pair.baselineArm, candidateArm: pair.candidateArm });
    }
    return pairs;
  }
  const pairs: P63ComparisonPair[] = [];
  if (armOrder.length < 2) return pairs;
  const baselines = armOrder.filter((armId) => armId !== candidateArm);
  baselines.sort((left, right) => {
    if (left === baselineArm) return -1;
    if (right === baselineArm) return 1;
    return armOrder.indexOf(left) - armOrder.indexOf(right);
  });
  for (const baseline of baselines) {
    pairs.push({ baselineArm: baseline, candidateArm });
  }
  return pairs;
}

function aggregateUnitStages(
  units: readonly P63ArmUnitStageResult[],
  ndcgGainMode: BeirNdcgGainMode,
): P63ArmStageAttribution {
  if (units.length === 1 && units[0] !== undefined) {
    return units[0].stage;
  }
  if (units.length === 0) {
    return {
      n: 0,
      ndcgAt10: 0,
      recallAt10: 0,
      recallAt100: 0,
      mrrAt10: 0,
      zeroHitAt10Count: 0,
      zeroHitAt100Count: 0,
      zeroHitAt10Rate: 0,
      zeroHitAt100Rate: 0,
      queriesWithoutPositiveQrels: 0,
      ndcgGainMode,
    };
  }
  const stages = units.map((unit) => unit.stage);
  const n = stages.reduce((sum, stage) => sum + stage.n, 0);
  const zeroHitAt10Count = stages.reduce((sum, stage) => sum + stage.zeroHitAt10Count, 0);
  const zeroHitAt100Count = stages.reduce((sum, stage) => sum + stage.zeroHitAt100Count, 0);
  return {
    n,
    ndcgAt10: mean(stages.map((stage) => stage.ndcgAt10)),
    recallAt10: mean(stages.map((stage) => stage.recallAt10)),
    recallAt100: mean(stages.map((stage) => stage.recallAt100)),
    mrrAt10: mean(stages.map((stage) => stage.mrrAt10)),
    zeroHitAt10Count,
    zeroHitAt100Count,
    zeroHitAt10Rate: n === 0 ? 0 : zeroHitAt10Count / n,
    zeroHitAt100Rate: n === 0 ? 0 : zeroHitAt100Count / n,
    queriesWithoutPositiveQrels: stages.reduce((sum, stage) => sum + stage.queriesWithoutPositiveQrels, 0),
    ndcgGainMode,
  };
}

function fixedArmUnitKeyPrefix(loaded: LoadedBeirDataset, unitId: string): string {
  return loaded.units.length > 1 ? `${unitId}/` : "";
}

function buildUnitQrelsRecord(
  unit: BeirDatasetUnit,
  keyPrefix: string,
): Record<string, Record<string, number>> {
  const record: Record<string, Record<string, number>> = {};
  const judged = new Set(unit.judgedQueryIds);
  for (const queryId of unit.judgedQueryIds) {
    record[`${keyPrefix}${queryId}`] = {};
  }
  for (const qrel of unit.qrels) {
    if (!judged.has(qrel.queryId)) continue;
    const key = `${keyPrefix}${qrel.queryId}`;
    const docs = record[key] ?? {};
    docs[qrel.docId] = Math.max(docs[qrel.docId] ?? 0, qrel.relevance);
    record[key] = docs;
  }
  return record;
}

function summarizeDataset(loaded: LoadedBeirDataset): P63CorpusDatasetSummary {
  return {
    datasetId: loaded.datasetId,
    split: loaded.split,
    isCqadupstack: loaded.isCqadupstack,
    unitIds: loaded.units.map((unit) => unit.id),
    nDocuments: loaded.nDocuments,
    nQueries: loaded.nQueries,
    queryRows: loaded.nQueryRows,
    nQrels: loaded.nQrels,
    contentSha256: loaded.contentSha256,
    splitHash: loaded.splitHash,
  };
}

export async function evaluateBeirTransferCorpus(
  input: EvaluateBeirTransferCorpusInput,
): Promise<P63CorpusTransferResult> {
  if (!isRecord(input) || typeof input.corpusId !== "string" || input.corpusId.trim().length === 0) {
    throw new Error("evaluateBeirTransferCorpus: corpusId must be a non-empty string");
  }
  const corpusId = input.corpusId.trim();
  const role = input.role ?? defaultRoleForCorpus(corpusId);
  const split = input.split ?? input.dataset?.split ?? "test";
  const seed = input.seed ?? P63_DEFAULT_BOOTSTRAP_SEED;
  const resamples = Math.max(
    1,
    Math.trunc(input.resamples ?? P63_DEFAULT_BOOTSTRAP_RESAMPLES),
  );
  const topK = Math.max(
    P63_DEFAULT_RANKING_DEPTH,
    Math.trunc(input.topK ?? P63_DEFAULT_RANKING_DEPTH),
  );
  const ndcgGainMode = input.ndcgGainMode ?? "linear";
  const ignoreIdenticalIds = input.ignoreIdenticalIds !== false;
  const tolerance = input.tolerance ?? 1e-12;

  const resolvedArms = resolveTransferArms(input.arms, input.bm25);
  const { baselineArm, candidateArm } = resolveBaselineAndCandidate(
    resolvedArms.armOrder,
    input.baselineArm,
    input.candidateArm,
  );
  const pairPlan = resolveComparisonPairs(
    resolvedArms.armOrder,
    baselineArm,
    candidateArm,
    input.comparisonPairs,
  );

  let loadResult: P63BeirCorpusLoadResult;
  if (input.dataset !== undefined) {
    const loaded = input.dataset;
    const counts: P63CorpusCounts = {
      documents: loaded.nDocuments,
      queries: loaded.nQueries,
      queryRows: loaded.nQueryRows,
      qrels: loaded.nQrels,
    };
    loadResult = {
      corpusId,
      split: loaded.split,
      requestedDir: resolveBeirTransferCorpusDir({ ...input, corpusId }),
      datasetDir: loaded.datasetDir,
      origin: "external",
      fixtureFallbackUsed: false,
      status: "measured",
      reasonCode: null,
      reason: null,
      missingFiles: [],
      loaded,
      counts,
      officialMetadata: officialMetadataFor(corpusId, counts),
    };
  } else {
    loadResult = await loadBeirTransferCorpus({ ...input, corpusId, split });
  }

  const baseResult = (
    load: P63BeirCorpusLoadResult,
  ): P63CorpusTransferResult => ({
    schema: P63_BEIR_TRANSFER_SCHEMA,
    corpusId,
    role,
    status: load.status,
    reasonCode: load.reasonCode,
    reason: load.reason,
    requestedDir: load.requestedDir,
    datasetDir: load.datasetDir,
    split: load.split,
    origin: "external",
    fixtureFallbackUsed: false,
    missingFiles: load.missingFiles,
    counts: load.counts,
    officialMetadata: load.officialMetadata,
    dataset: load.status === "measured" ? summarizeDataset(load.loaded) : null,
    armOrder: resolvedArms.armOrder,
    baselineArm,
    candidateArm,
    arms: {},
    comparisons: [],
    topK,
    bootstrap: { seed, resamples },
    ndcgGainMode,
  });

  if (loadResult.status === "unmeasured") {
    return baseResult(loadResult);
  }
  const loaded = loadResult.loaded;

  const armInternals = new Map<string, InternalArm>();

  try {
    for (const arm of resolvedArms.arms) {
      const perUnitResults: P63ArmUnitStageResult[] = [];
      const rankingsFlat: Record<string, string[]> = {};
      const qrelsFlat: Record<string, Record<string, number>> = {};
      let wallMsTotal = 0;
      const reportedLatencies: number[] = [];
      let tokensTotal: number | null = null;

      for (const unit of loaded.units) {
        const keyPrefix = fixedArmUnitKeyPrefix(loaded, unit.id);
        const qrelsRecord = buildUnitQrelsRecord(unit, keyPrefix);
        Object.assign(qrelsFlat, qrelsRecord);

        const startedAt = performance.now();
        let raw: P63ArmRunResult;
        try {
          raw = await arm.rank(
            buildBlindArmRankContext({
              corpusId,
              role,
              split,
              dataset: loaded,
              unit,
              topK,
            }),
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${arm.armId}@${corpusId}: ${message}`);
        }
        const wallMs = performance.now() - startedAt;
        wallMsTotal += wallMs;
        const normalized = normalizeArmRunResult(raw, `${arm.armId}@${corpusId}`);
        const normalizedRankings = normalizeRankingsMap(normalized.rankings);

        const unitRankingsWeighted: Record<string, string[]> = {};
        for (const queryId of unit.judgedQueryIds) {
          const key = `${keyPrefix}${queryId}`;
          const deduped = dedupeRankingList(
            queryId,
            normalizedRankings.get(queryId) ?? [],
            ignoreIdenticalIds,
          ).slice(0, topK);
          unitRankingsWeighted[key] = deduped;
          rankingsFlat[key] = deduped;
        }

        const stage = computeArmStageAttribution(qrelsRecord, unitRankingsWeighted, {
          ndcgGainMode,
          ignoreIdenticalIds,
        });
        perUnitResults.push({ unitId: unit.id, stage });

        for (const queryId of unit.judgedQueryIds) {
          const reported = normalized.latency.get(queryId);
          if (reported !== undefined) reportedLatencies.push(reported);
        }
        if (normalized.tokensUsed !== null) {
          tokensTotal = (tokensTotal ?? 0) + normalized.tokensUsed;
        }
      }

      const stage = aggregateUnitStages(perUnitResults, ndcgGainMode);
      const latency = buildLatencyTelemetry({
        wallMs: wallMsTotal,
        n: stage.n,
        reported: reportedLatencies,
        tokensUsed: tokensTotal,
      });
      const internal: InternalArm = {
        armId: arm.armId,
        stage,
        perUnit: perUnitResults,
        latency,
        rankingsFlat,
        qrelsFlat,
      };
      armInternals.set(arm.armId, internal);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = baseResult(loadResult);
    return {
      ...failed,
      status: "unmeasured",
      reasonCode: "arm_execution_failed",
      reason: `arm_execution_failed: ${message}`,
      arms: {},
      comparisons: [],
    };
  }

  const publicArms: Record<string, P63ArmStageResult> = {};
  for (const armId of resolvedArms.armOrder) {
    const internal = armInternals.get(armId);
    if (internal === undefined) continue;
    publicArms[armId] = {
      armId,
      ...internal.stage,
      unitCount: internal.perUnit.length,
      perUnit: internal.perUnit,
      latency: internal.latency,
    };
  }

  const qrelsFlat: Record<string, Record<string, number>> = {};
  for (const unit of loaded.units) {
    const keyPrefix = fixedArmUnitKeyPrefix(loaded, unit.id);
    Object.assign(qrelsFlat, buildUnitQrelsRecord(unit, keyPrefix));
  }

  const comparisons: P63ArmPairComparison[] = [];
  for (const pair of pairPlan) {
    const baselineInternal = armInternals.get(pair.baselineArm);
    const candidateInternal = armInternals.get(pair.candidateArm);
    if (baselineInternal === undefined || candidateInternal === undefined) continue;
    const comparison = compareBeirTransferArms({
      qrels: qrelsFlat,
      baselineRankings: baselineInternal.rankingsFlat,
      candidateRankings: candidateInternal.rankingsFlat,
      baselineArm: pair.baselineArm,
      candidateArm: pair.candidateArm,
      seed,
      resamples,
      tolerance,
      ndcgGainMode,
      ignoreIdenticalIds,
    });
    comparisons.push(comparison);
  }

  const measured = baseResult(loadResult);
  return {
    ...measured,
    status: "measured",
    reasonCode: null,
    reason: null,
    arms: publicArms,
    comparisons,
  };
}

/* ------------------------------------------------------------------------- */
/* Multi-corpus transfer protocol                                            */
/* ------------------------------------------------------------------------- */

export interface P63TransferCorpusSpec {
  corpusId: string;
  role?: P63CorpusRole;
  datasetDir?: string;
  dataset?: LoadedBeirDataset;
  split?: BeirSplit;
  requireOfficialCounts?: boolean;
  requireAllCqadupstackSubforums?: boolean;
}

export type P63TransferCorpusInput = string | P63TransferCorpusSpec;

export interface RunBeirTransferProtocolInput {
  corpora?: readonly P63TransferCorpusInput[];
  cacheRoot?: string;
  env?: Record<string, string | undefined>;
  arms?: readonly P63TransferArm[];
  baselineArm?: string;
  candidateArm?: string;
  comparisonPairs?: readonly P63ComparisonPair[];
  topK?: number;
  seed?: number;
  resamples?: number;
  ndcgGainMode?: BeirNdcgGainMode;
  ignoreIdenticalIds?: boolean;
  tolerance?: number;
  bm25?: { k1?: number; b?: number };
  requireOfficialCounts?: boolean;
  requireAllCqadupstackSubforums?: boolean;
}

export interface P63UnmeasuredCorpusSummary {
  corpusId: string;
  role: P63CorpusRole;
  reasonCode: P63CorpusUnmeasuredReasonCode;
  reason: string;
  requestedDir: string;
  missingFiles: string[];
}

export interface P63ArmMacroSummary {
  armId: string;
  corpusCount: number;
  corpusIds: string[];
  n: number;
  ndcgAt10: number;
  recallAt10: number;
  recallAt100: number;
  mrrAt10: number;
  zeroHitAt10Count: number;
  zeroHitAt100Count: number;
}

export interface P63ComparisonMacroPerCorpus {
  corpusId: string;
  n: number;
  wins: number;
  losses: number;
  ties: number;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  discoveryGain: number;
  rerankingGain: number;
  signTestP: number;
  bootstrapCi95: [number, number];
  bothZeroCount: number;
}

export interface P63ComparisonMacroSummary {
  baselineArm: string;
  candidateArm: string;
  corpusCount: number;
  corpusIds: string[];
  n: number;
  wins: number;
  losses: number;
  ties: number;
  pooledSignTestP: number;
  baselineNdcgAt10: number;
  candidateNdcgAt10: number;
  meanDelta: number;
  discoveryGain: number;
  rerankingGain: number;
  perCorpus: P63ComparisonMacroPerCorpus[];
}

export interface P63TransferProtocolResult {
  schema: typeof P63_BEIR_TRANSFER_SCHEMA;
  status: "measured" | "partial" | "unmeasured";
  statusReason: string | null;
  fixtureFallbackUsed: false;
  seed: number;
  resamples: number;
  topK: number;
  ndcgGainMode: BeirNdcgGainMode;
  corporaRequested: number;
  corporaMeasured: number;
  measuredCorpusIds: string[];
  unmeasuredCorpusIds: string[];
  unmeasuredCorpora: P63UnmeasuredCorpusSummary[];
  corpora: P63CorpusTransferResult[];
  baselineArm: string | null;
  candidateArm: string | null;
  armMacro: Record<string, P63ArmMacroSummary>;
  comparisonMacro: P63ComparisonMacroSummary[];
}

export function normalizeTransferCorpusSpecs(
  inputs: readonly P63TransferCorpusInput[],
): Array<Required<Pick<P63TransferCorpusSpec, "corpusId" | "role">> & P63TransferCorpusSpec> {
  const seen = new Set<string>();
  const specs = inputs.map((input) => {
    if (typeof input === "string") {
      const corpusId = input.trim();
      if (corpusId.length === 0) throw new Error("BEIR transfer corpus id must be non-empty");
      if (seen.has(corpusId)) throw new Error(`duplicate BEIR transfer corpus "${corpusId}"`);
      seen.add(corpusId);
      return { corpusId, role: defaultRoleForCorpus(corpusId) };
    }
    if (!isRecord(input) || typeof input.corpusId !== "string" || input.corpusId.trim().length === 0) {
      throw new Error("BEIR transfer corpus spec needs a non-empty corpusId");
    }
    const corpusId = input.corpusId.trim();
    if (seen.has(corpusId)) throw new Error(`duplicate BEIR transfer corpus "${corpusId}"`);
    seen.add(corpusId);
    return {
      ...input,
      corpusId,
      role: input.role ?? defaultRoleForCorpus(corpusId),
    };
  });
  return specs;
}

export async function runBeirTransferProtocol(
  input: RunBeirTransferProtocolInput = {},
): Promise<P63TransferProtocolResult> {
  const corpusInputs: readonly P63TransferCorpusInput[] =
    input.corpora !== undefined && input.corpora.length > 0
      ? input.corpora
      : P63_DEFAULT_TRANSFER_CORPORA;
  const specs = normalizeTransferCorpusSpecs(corpusInputs);
  if (specs.length === 0) throw new Error("BEIR transfer protocol needs at least one corpus");
  const seed = input.seed ?? P63_DEFAULT_BOOTSTRAP_SEED;
  const resamples = Math.max(
    1,
    Math.trunc(input.resamples ?? P63_DEFAULT_BOOTSTRAP_RESAMPLES),
  );
  const topK = Math.max(
    P63_DEFAULT_RANKING_DEPTH,
    Math.trunc(input.topK ?? P63_DEFAULT_RANKING_DEPTH),
  );
  const ndcgGainMode = input.ndcgGainMode ?? "linear";
  const resolvedArms = resolveTransferArms(input.arms, input.bm25);

  const corpora: P63CorpusTransferResult[] = [];
  for (const spec of specs) {
    const result = await evaluateBeirTransferCorpus({
      corpusId: spec.corpusId,
      role: spec.role,
      ...(spec.datasetDir !== undefined ? { datasetDir: spec.datasetDir } : {}),
      ...(spec.dataset !== undefined ? { dataset: spec.dataset } : {}),
      ...(spec.split !== undefined ? { split: spec.split } : {}),
      ...(input.cacheRoot !== undefined ? { cacheRoot: input.cacheRoot } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(spec.requireOfficialCounts !== undefined
        ? { requireOfficialCounts: spec.requireOfficialCounts }
        : input.requireOfficialCounts !== undefined
          ? { requireOfficialCounts: input.requireOfficialCounts }
          : {}),
      ...(spec.requireAllCqadupstackSubforums !== undefined
        ? { requireAllCqadupstackSubforums: spec.requireAllCqadupstackSubforums }
        : input.requireAllCqadupstackSubforums !== undefined
          ? { requireAllCqadupstackSubforums: input.requireAllCqadupstackSubforums }
          : {}),
      arms: resolvedArms.arms,
      ...(input.baselineArm !== undefined ? { baselineArm: input.baselineArm } : {}),
      ...(input.candidateArm !== undefined ? { candidateArm: input.candidateArm } : {}),
      ...(input.comparisonPairs !== undefined
        ? { comparisonPairs: input.comparisonPairs }
        : {}),
      ...(input.bm25 !== undefined ? { bm25: input.bm25 } : {}),
      topK,
      seed,
      resamples,
      ndcgGainMode,
      ...(input.ignoreIdenticalIds !== undefined
        ? { ignoreIdenticalIds: input.ignoreIdenticalIds }
        : {}),
      ...(input.tolerance !== undefined ? { tolerance: input.tolerance } : {}),
    });
    corpora.push(result);
  }

  const measured = corpora.filter((corpus) => corpus.status === "measured");
  const unmeasured = corpora.filter((corpus) => corpus.status === "unmeasured");
  const measuredCorpusIds = measured.map((corpus) => corpus.corpusId);
  const unmeasuredCorpusIds = unmeasured.map((corpus) => corpus.corpusId);
  const unmeasuredCorpora: P63UnmeasuredCorpusSummary[] = unmeasured.map(
    (corpus) => ({
      corpusId: corpus.corpusId,
      role: corpus.role,
      reasonCode: corpus.reasonCode ?? "invalid_corpus",
      reason: corpus.reason ?? `unmeasured corpus ${corpus.corpusId}`,
      requestedDir: corpus.requestedDir,
      missingFiles: [...corpus.missingFiles],
    }),
  );

  const status: P63TransferProtocolResult["status"] =
    measured.length === corpora.length && corpora.length > 0
      ? "measured"
      : measured.length === 0
        ? "unmeasured"
        : "partial";
  const statusReason =
    status === "measured"
      ? null
      : unmeasuredCorpora
          .map((entry) => `${entry.corpusId}: ${entry.reason}`)
          .join("; ");

  const armOrder = resolvedArms.armOrder;
  const armMacro: Record<string, P63ArmMacroSummary> = {};
  for (const armId of armOrder) {
    const rows = measured
      .map((corpus) => ({ corpus, arm: corpus.arms[armId] }))
      .filter(
        (entry): entry is { corpus: P63CorpusTransferResult; arm: P63ArmStageResult } =>
          entry.arm !== undefined,
      );
    if (rows.length === 0) continue;
    armMacro[armId] = {
      armId,
      corpusCount: rows.length,
      corpusIds: rows.map((entry) => entry.corpus.corpusId),
      n: rows.reduce((sum, entry) => sum + entry.arm.n, 0),
      ndcgAt10: mean(rows.map((entry) => entry.arm.ndcgAt10)),
      recallAt10: mean(rows.map((entry) => entry.arm.recallAt10)),
      recallAt100: mean(rows.map((entry) => entry.arm.recallAt100)),
      mrrAt10: mean(rows.map((entry) => entry.arm.mrrAt10)),
      zeroHitAt10Count: rows.reduce((sum, entry) => sum + entry.arm.zeroHitAt10Count, 0),
      zeroHitAt100Count: rows.reduce((sum, entry) => sum + entry.arm.zeroHitAt100Count, 0),
    };
  }

  const comparisonGroups = new Map<
    string,
    {
      baselineArm: string;
      candidateArm: string;
      rows: Array<{ corpusId: string; comparison: P63ArmPairComparison }>;
    }
  >();
  const comparisonOrder: string[] = [];
  for (const corpus of measured) {
    for (const comparison of corpus.comparisons) {
      const key = `${comparison.candidateArm}\u0000${comparison.baselineArm}`;
      let group = comparisonGroups.get(key);
      if (group === undefined) {
        group = {
          baselineArm: comparison.baselineArm,
          candidateArm: comparison.candidateArm,
          rows: [],
        };
        comparisonGroups.set(key, group);
        comparisonOrder.push(key);
      }
      group.rows.push({ corpusId: corpus.corpusId, comparison });
    }
  }
  const comparisonMacro: P63ComparisonMacroSummary[] = comparisonOrder.map((key) => {
    const group = comparisonGroups.get(key);
    if (group === undefined) {
      return {
        baselineArm: "",
        candidateArm: "",
        corpusCount: 0,
        corpusIds: [],
        n: 0,
        wins: 0,
        losses: 0,
        ties: 0,
        pooledSignTestP: 1,
        baselineNdcgAt10: 0,
        candidateNdcgAt10: 0,
        meanDelta: 0,
        discoveryGain: 0,
        rerankingGain: 0,
        perCorpus: [],
      };
    }
    const rows = group.rows;
    const wins = rows.reduce((sum, row) => sum + row.comparison.wins, 0);
    const losses = rows.reduce((sum, row) => sum + row.comparison.losses, 0);
    const ties = rows.reduce((sum, row) => sum + row.comparison.ties, 0);
    return {
      baselineArm: group.baselineArm,
      candidateArm: group.candidateArm,
      corpusCount: rows.length,
      corpusIds: rows.map((row) => row.corpusId),
      n: rows.reduce((sum, row) => sum + row.comparison.n, 0),
      wins,
      losses,
      ties,
      pooledSignTestP: exactTwoSidedSignTestP(wins, losses),
      baselineNdcgAt10: mean(rows.map((row) => row.comparison.baselineMean)),
      candidateNdcgAt10: mean(rows.map((row) => row.comparison.candidateMean)),
      meanDelta: mean(rows.map((row) => row.comparison.meanDelta)),
      discoveryGain: mean(rows.map((row) => row.comparison.decomposition.discoveryGain)),
      rerankingGain: mean(rows.map((row) => row.comparison.decomposition.rerankingGain)),
      perCorpus: rows.map((row) => ({
        corpusId: row.corpusId,
        n: row.comparison.n,
        wins: row.comparison.wins,
        losses: row.comparison.losses,
        ties: row.comparison.ties,
        baselineMean: row.comparison.baselineMean,
        candidateMean: row.comparison.candidateMean,
        meanDelta: row.comparison.meanDelta,
        discoveryGain: row.comparison.decomposition.discoveryGain,
        rerankingGain: row.comparison.decomposition.rerankingGain,
        signTestP: row.comparison.signTestP,
        bootstrapCi95: row.comparison.bootstrapCi95,
        bothZeroCount: row.comparison.bothZeroCount,
      })),
    };
  });

  const firstMeasured = measured[0];
  return {
    schema: P63_BEIR_TRANSFER_SCHEMA,
    status,
    statusReason,
    fixtureFallbackUsed: false,
    seed,
    resamples,
    topK,
    ndcgGainMode,
    corporaRequested: corpora.length,
    corporaMeasured: measured.length,
    measuredCorpusIds,
    unmeasuredCorpusIds,
    unmeasuredCorpora,
    corpora,
    baselineArm: firstMeasured?.baselineArm ?? null,
    candidateArm: firstMeasured?.candidateArm ?? null,
    armMacro,
    comparisonMacro,
  };
}

/* ------------------------------------------------------------------------- */
/* Convenience lookup helpers                                                */
/* ------------------------------------------------------------------------- */

export function findTransferComparison(
  result: Pick<P63CorpusTransferResult, "comparisons">,
  baselineArm: string,
  candidateArm: string,
): P63ArmPairComparison | null {
  return (
    result.comparisons.find(
      (row) =>
        row.baselineArm === baselineArm && row.candidateArm === candidateArm,
    ) ?? null
  );
}

export function findCorpusTransferResult(
  result: Pick<P63TransferProtocolResult, "corpora">,
  corpusId: string,
): P63CorpusTransferResult | null {
  return result.corpora.find((corpus) => corpus.corpusId === corpusId) ?? null;
}
