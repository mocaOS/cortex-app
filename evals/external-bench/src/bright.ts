#!/usr/bin/env bun
/**
 * Full BRIGHT-12 reasoning-intensive retrieval adapter (Wave 48, Priority 1).
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 * Registry entry: `bright_full` (external, 12 datasets, 1,384 queries,
 * short-document setting).
 *
 * Protocol pins:
 *   - HuggingFace dataset `xlangai/BRIGHT`, config `examples` (queries) and
 *     `documents` (short documents; NOT `long_documents` / `gold_ids_long`).
 *   - Setting is pinned to `"short"`; the long-document setting is a different
 *     benchmark and must never be mixed into a short-document run.
 *   - An explicit `datasetRevision` pin (HF commit SHA / snapshot id) is
 *     REQUIRED because xlangai/BRIGHT labels were corrected on HuggingFace on
 *     2026-11-07 and again on 2026-11-18; `main`, `latest` and similar
 *     floating refs are refused.
 *   - Per-query `excluded_ids` are filtered OUT of the ranked candidates
 *     BEFORE computing nDCG@10 / Recall@10 / MRR@10. They are never silently
 *     scored.
 *   - Headline score is nDCG@10 macro-averaged equally across all 12 datasets
 *     (never a query-pooled average), with per-dataset n, mean and seeded
 *     bootstrap 95% CIs (`evals/credibility/src/stats.ts`).
 *   - Emits a verified `cortex/benchmark-manifest@1`.
 *
 * Fair baseline arms:
 *   - `bm25` (built-in deterministic Okapi BM25, k1=1.5, b=0.75)
 *   - `cortex_tier_a` (built-in Cortex Tier A offline stack: deterministic
 *     multilingual embedder + BM25/FTS proxy RRF fusion + CPU cross-feature
 *     reranker)
 *   - injectable `neural`, `rerank` and `cortex_tier_d` arms.
 *
 * Cache layout for the CLI (no downloads happen in unit tests):
 *   <cache-dir>/bright/<dataset>/examples.jsonl   (or queries.jsonl)
 *   <cache-dir>/bright/<dataset>/documents.jsonl  (or corpus.jsonl)
 *   ... or the same two files directly under <cache-dir>/<dataset>/.
 *
 * CLI:
 *   bun run evals/external-bench/src/bright.ts \
 *     --cache-dir <dir> --revision <hf-commit-sha> \
 *     --arms bm25,cortex_tier_a --out <out.json|out-dir>
 *
 * Zero new CORTEX_* environment variables are read or written.
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";

import type { Embedder, Reranker } from "@mocaos/cortex-core";
import {
  CpuCrossFeatureReranker,
  DeterministicMultilingualEmbedder,
} from "@mocaos/cortex-core";

import { mrrAtK, ndcgAtK, recallAtK } from "../../benchmarks/src/metrics.ts";
import {
  buildBenchmarkManifest,
  computeContentDigest,
  LOW_SAMPLE_N_THRESHOLD,
  sha256Hex,
  verifyBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type DatasetReceipt,
  type ModelRoleReceipt,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
} from "../../credibility/src/manifest.ts";
import {
  compositeBootstrapCi95,
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  meanBootstrapCi95,
  pairedContinuousCompare,
  type PairedContinuousResult,
} from "../../credibility/src/stats.ts";

/* ------------------------------------------------------------- constants */

export type BrightDatasetId =
  | "biology"
  | "earth_science"
  | "economics"
  | "psychology"
  | "robotics"
  | "stackoverflow"
  | "sustainable_living"
  | "pony"
  | "leetcode"
  | "aops"
  | "theoremqa_theorems"
  | "theoremqa_questions";

export type BrightSetting = "short";
/** The long-document setting is a distinct BRIGHT benchmark; never mix it. */
export type BrightLongSetting = "long";

export const BRIGHT_SETTING: BrightSetting = "short";
export const BRIGHT_LONG_SETTING: BrightLongSetting = "long";
export const BRIGHT_HF_DATASET = "xlangai/BRIGHT";
export const BRIGHT_OFFICIAL_TOTAL_QUERIES = 1384;
export const BRIGHT_TOP_K = 10;
export const BRIGHT_DEFAULT_CANDIDATE_DEPTH = 100;
export const BRIGHT_LICENSE = "CC BY 4.0 (xlangai/BRIGHT)";

/**
 * HuggingFace xlangai/BRIGHT label corrections that make a floating revision
 * pin non-reproducible. Pinning the exact HF revision is mandatory.
 */
export const BRIGHT_REVISION_HISTORY = [
  {
    date: "2026-11-07",
    note: "HuggingFace xlangai/BRIGHT label correction: gold/negative labels were revised on the HF dataset; unpinned pre-correction runs are not comparable.",
  },
  {
    date: "2026-11-18",
    note: "Second HuggingFace xlangai/BRIGHT label correction: pin the exact HF commit SHA so gold_ids and excluded_ids are reproducible.",
  },
] as const;

export interface BrightDatasetSpec {
  id: BrightDatasetId;
  /** HF `examples` split / config split name (identical to the dataset id). */
  split: BrightDatasetId;
  hfConfig: "examples";
  /** Short-document config (config `documents`). */
  documentConfig: "documents";
  /** Long-document config is a distinct benchmark and is never mixed in. */
  longDocumentConfig: "long_documents";
  setting: BrightSetting;
  /** Official query count on HuggingFace xlangai/BRIGHT `examples`. */
  queries: number;
  /** Whether the dataset's official protocol relies on per-query excluded_ids. */
  excludedIdsRequired: boolean;
  license: string;
}

/**
 * All 12 official BRIGHT datasets in canonical order. Query counts sum to the
 * official 1,384 (HuggingFace xlangai/BRIGHT `examples` config).
 */
export const BRIGHT_DATASETS: readonly BrightDatasetSpec[] = [
  { id: "biology", split: "biology", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 103, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "earth_science", split: "earth_science", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 116, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "economics", split: "economics", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 103, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "psychology", split: "psychology", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 101, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "robotics", split: "robotics", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 101, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "stackoverflow", split: "stackoverflow", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 117, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "sustainable_living", split: "sustainable_living", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 108, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "pony", split: "pony", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 112, excludedIdsRequired: false, license: BRIGHT_LICENSE },
  { id: "leetcode", split: "leetcode", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 142, excludedIdsRequired: true, license: BRIGHT_LICENSE },
  { id: "aops", split: "aops", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 111, excludedIdsRequired: true, license: BRIGHT_LICENSE },
  { id: "theoremqa_theorems", split: "theoremqa_theorems", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 76, excludedIdsRequired: true, license: BRIGHT_LICENSE },
  { id: "theoremqa_questions", split: "theoremqa_questions", hfConfig: "examples", documentConfig: "documents", longDocumentConfig: "long_documents", setting: "short", queries: 194, excludedIdsRequired: true, license: BRIGHT_LICENSE },
] as const;

export const BRIGHT_DATASET_IDS: readonly BrightDatasetId[] = BRIGHT_DATASETS.map(
  (dataset) => dataset.id,
);

const BRIGHT_DATASET_BY_ID = new Map<BrightDatasetId, BrightDatasetSpec>(
  BRIGHT_DATASETS.map((dataset) => [dataset.id, dataset]),
);

export function getBrightDatasetSpec(id: BrightDatasetId): BrightDatasetSpec {
  const spec = BRIGHT_DATASET_BY_ID.get(id);
  if (!spec) throw new Error(`unknown BRIGHT dataset id: ${String(id)}`);
  return spec;
}

/* -------------------------------------------------------- revision pinning */

const UNPINNED_REVISIONS = new Set([
  "",
  "main",
  "master",
  "latest",
  "head",
  "dev",
  "unpinned",
  "tbd",
  "unknown",
  "n/a",
  "na",
  "none",
  "null",
  "default",
  "stable",
  "mteb",
  "*",
]);

/**
 * Require an explicit, non-floating xlangai/BRIGHT datasetRevision pin.
 *
 * Rationale: HF label corrections on 2026-11-07 and 2026-11-18 changed the
 * gold/excluded labels, so `main`-style refs are not reproducible.
 */
export function validateBrightRevision(revision: unknown): string {
  if (typeof revision !== "string") {
    throw new Error(
      `BRIGHT requires an explicit datasetRevision pin (HuggingFace commit SHA or pinned snapshot id); got ${JSON.stringify(revision)}`,
    );
  }
  const trimmed = revision.trim();
  if (trimmed.length === 0 || UNPINNED_REVISIONS.has(trimmed.toLowerCase())) {
    throw new Error(
      `BRIGHT requires an explicit datasetRevision pin for ${BRIGHT_HF_DATASET} ` +
        `(refusing floating value ${JSON.stringify(revision)}): HuggingFace labels were corrected on ` +
        `${BRIGHT_REVISION_HISTORY[0].date} and ${BRIGHT_REVISION_HISTORY[1].date}, so only a pinned revision is reproducible`,
    );
  }
  return trimmed;
}

/* --------------------------------------------------------------- raw data */

export interface BrightRawDocument {
  id?: string | number;
  _id?: string | number;
  docid?: string | number;
  doc_id?: string | number;
  content?: string;
  text?: string;
  title?: string;
}

export interface BrightRawExample {
  id?: string | number;
  _id?: string | number;
  query?: string;
  question?: string;
  gold_ids?: readonly string[];
  goldIds?: readonly string[];
  gold_ids_long?: readonly string[];
  excluded_ids?: readonly string[] | string;
  excludedIds?: readonly string[] | string;
}

const SENTINEL_IDS = new Set(["", "n/a", "na", "none", "null"]);

function isSentinelId(value: string): boolean {
  return SENTINEL_IDS.has(value.trim().toLowerCase());
}

function normalizeIdList(raw: unknown): string[] {
  const items: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== "string" && typeof value !== "number") return;
    const trimmed = String(value).trim();
    if (isSentinelId(trimmed)) return;
    if (!items.includes(trimmed)) items.push(trimmed);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) push(item);
  } else {
    push(raw);
  }
  return items;
}

/**
 * Normalize BRIGHT `excluded_ids`, dropping the upstream `"N/A"` sentinel and
 * duplicates. Every remaining ID is filtered out of ranked candidates before
 * metric scoring.
 */
export function normalizeBrightExcludedIds(raw: unknown): string[] {
  return normalizeIdList(raw);
}

export function normalizeBrightGoldIds(raw: unknown): string[] {
  return normalizeIdList(raw);
}

export function parseBrightDocument(
  raw: BrightRawDocument,
  context = "BRIGHT document",
): BrightDocument {
  const rawId = raw.id ?? raw.docid ?? raw.doc_id ?? raw._id;
  const id = rawId === undefined || rawId === null ? "" : String(rawId).trim();
  if (id.length === 0) throw new Error(`${context}: missing document id`);
  let content = "";
  if (typeof raw.content === "string") content = raw.content;
  else if (typeof raw.text === "string") {
    content =
      typeof raw.title === "string" && raw.title.trim().length > 0
        ? `${raw.title}\n${raw.text}`
        : raw.text;
  } else if (typeof raw.title === "string") content = raw.title;
  return { id, content };
}

export interface ParseBrightExampleOptions {
  dataset?: BrightDatasetId;
  index?: number;
  setting?: BrightSetting;
}

export function parseBrightExample(
  raw: BrightRawExample,
  options: ParseBrightExampleOptions = {},
): BrightQuery {
  const setting = options.setting ?? BRIGHT_SETTING;
  if (setting !== BRIGHT_SETTING) {
    throw new Error(`BRIGHT adapter only supports the pinned short-document setting "${BRIGHT_SETTING}"`);
  }
  const label =
    options.dataset !== undefined
      ? `BRIGHT ${options.dataset} example${options.index !== undefined ? `[${options.index}]` : ""}`
      : `BRIGHT example${options.index !== undefined ? `[${options.index}]` : ""}`;
  const queryText = raw.query ?? raw.question;
  if (typeof queryText !== "string" || queryText.trim().length === 0) {
    throw new Error(`${label}: missing query text`);
  }
  const rawId = raw.id ?? raw._id;
  const id =
    rawId === undefined || rawId === null || String(rawId).trim().length === 0
      ? options.index !== undefined
        ? String(options.index)
        : "0"
      : String(rawId).trim();
  const goldIds = normalizeBrightGoldIds(raw.gold_ids ?? raw.goldIds ?? []);
  const excludedIds = normalizeBrightExcludedIds(raw.excluded_ids ?? raw.excludedIds ?? []);
  return { id, query: queryText, goldIds, excludedIds };
}

/* ----------------------------------------------------------- parsed types */

export interface BrightDocument {
  id: string;
  content: string;
}

export interface BrightQuery {
  id: string;
  query: string;
  /** Relevant (gold) short-document IDs for the short-document setting. */
  goldIds: readonly string[];
  /** Official per-query excluded IDs; filtered out before scoring. */
  excludedIds: readonly string[];
}

export interface BrightDatasetSlice {
  dataset: BrightDatasetId;
  documents: readonly BrightDocument[];
  queries: readonly BrightQuery[];
  /** Defaults to the pinned "short" setting; any other value is refused. */
  setting?: BrightSetting;
}

/* ----------------------------------------------------------- cache loading */

function readJsonlFile<T>(path: string): T[] {
  const raw = readFileSync(path, "utf8");
  const rows: T[] = [];
  const lines = raw.split(/\r?\n/u);
  lines.forEach((line, lineIndex) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    try {
      rows.push(JSON.parse(trimmed) as T);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${path}:${lineIndex + 1}: invalid JSON (${reason})`);
    }
  });
  return rows;
}

function firstExisting(paths: readonly string[]): string | null {
  for (const path of paths) {
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * Load one BRIGHT dataset from a local JSONL cache directory. No network access
 * and no downloads happen here.
 */
export function loadBrightDatasetFromDir(
  dataset: BrightDatasetId,
  dir: string,
): BrightDatasetSlice {
  const spec = getBrightDatasetSpec(dataset);
  const examplesPath = firstExisting([
    join(dir, "examples.jsonl"),
    join(dir, "queries.jsonl"),
  ]);
  const documentsPath = firstExisting([
    join(dir, "documents.jsonl"),
    join(dir, "corpus.jsonl"),
  ]);
  if (!examplesPath) {
    throw new Error(
      `BRIGHT ${dataset}: missing examples.jsonl (or queries.jsonl) under ${dir}`,
    );
  }
  if (!documentsPath) {
    throw new Error(
      `BRIGHT ${dataset}: missing documents.jsonl (or corpus.jsonl) under ${dir}`,
    );
  }
  const rawDocuments = readJsonlFile<BrightRawDocument>(documentsPath);
  const rawExamples = readJsonlFile<BrightRawExample>(examplesPath);
  const documents = rawDocuments.map((raw, index) =>
    parseBrightDocument(raw, `BRIGHT ${dataset} document[${index}]`),
  );
  const queries = rawExamples.map((raw, index) =>
    parseBrightExample(raw, { dataset, index, setting: BRIGHT_SETTING }),
  );
  if (queries.length === 0) throw new Error(`BRIGHT ${dataset}: no queries found in ${examplesPath}`);
  if (documents.length === 0) throw new Error(`BRIGHT ${dataset}: no documents found in ${documentsPath}`);
  return {
    dataset: spec.id,
    documents,
    queries,
    setting: BRIGHT_SETTING,
  };
}

export interface LoadBrightCacheOptions {
  /** Optional directory prefix; default `<cacheDir>/bright/<dataset>`. */
  datasetSubdir?: string;
}

/**
 * Load all 12 BRIGHT datasets from `<cache-dir>/bright/<dataset>/` (or directly
 * `<cache-dir>/<dataset>/`). Missing datasets are reported together.
 */
export function loadBrightSlicesFromCache(
  cacheDir: string,
  options: LoadBrightCacheOptions = {},
): BrightDatasetSlice[] {
  const slices: BrightDatasetSlice[] = [];
  const missing: string[] = [];
  for (const dataset of BRIGHT_DATASETS) {
    const candidates = [
      options.datasetSubdir
        ? join(cacheDir, options.datasetSubdir, dataset.id)
        : join(cacheDir, "bright", dataset.id),
      join(cacheDir, dataset.id),
    ];
    const dir = firstExistingDirectory(candidates);
    if (!dir) {
      missing.push(dataset.id);
      continue;
    }
    slices.push(loadBrightDatasetFromDir(dataset.id, dir));
  }
  if (missing.length > 0) {
    throw new Error(
      `BRIGHT cache under ${cacheDir} is missing datasets: ${missing.join(", ")}. ` +
        `Expected <cache-dir>/bright/<dataset>/{examples.jsonl,documents.jsonl} for all 12 datasets.`,
    );
  }
  return slices;
}

function firstExistingDirectory(paths: readonly string[]): string | null {
  for (const path of paths) {
    try {
      if (existsSync(path) && statSync(path).isDirectory()) return path;
    } catch {
      // Ignore unreadable paths and continue probing.
    }
  }
  return null;
}

/* ----------------------------------------------------------------- metrics */

export interface BrightBootstrapSummary {
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export interface BrightQueryScore {
  dataset: BrightDatasetId;
  queryId: string;
  ndcgAt10: number;
  recallAt10: number;
  mrrAt10: number;
  /** Number of excluded-id occurrences removed from ranked candidates. */
  excludedFiltered: number;
  /** Top-10 candidates AFTER excluded_ids filtering. */
  rankedTop10: string[];
}

/**
 * Remove every query `excluded_ids` entry from a ranked candidate list.
 * Always applied BEFORE computing nDCG@10 / Recall@10 / MRR@10.
 */
export function filterExcludedRanked(
  rankedIds: readonly string[],
  excludedIds: readonly string[],
): string[] {
  if (excludedIds.length === 0) return [...rankedIds];
  const excluded = new Set(excludedIds);
  return rankedIds.filter((id) => !excluded.has(id));
}

export interface ScoreBrightQueryInput {
  dataset: BrightDatasetId;
  query: BrightQuery;
  rankedIds: readonly string[];
  k?: number;
}

/**
 * Score one BRIGHT query: filter `excluded_ids` out of the ranking first, then
 * compute nDCG@10, Recall@10 and MRR@10 over the surviving candidates.
 */
export function scoreBrightQuery(input: ScoreBrightQueryInput): BrightQueryScore {
  const k = input.k ?? BRIGHT_TOP_K;
  const filtered = filterExcludedRanked(input.rankedIds, input.query.excludedIds);
  const excludedFiltered = input.rankedIds.length - filtered.length;
  const relevance = new Map<string, number>();
  for (const goldId of input.query.goldIds) {
    if (!relevance.has(goldId)) relevance.set(goldId, 1);
  }
  const goldSet = new Set(relevance.keys());
  const ndcg = ndcgAtK(filtered, relevance, k);
  const recall = recallAtK(filtered, goldSet, k);
  const mrr = mrrAtK(filtered, goldSet, k);
  return {
    dataset: input.dataset,
    queryId: input.query.id,
    ndcgAt10: ndcg,
    recallAt10: recall,
    mrrAt10: mrr,
    excludedFiltered,
    rankedTop10: filtered.slice(0, k),
  };
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function summarize(values: readonly number[], seed: number, resamples: number): BrightBootstrapSummary {
  const result = meanBootstrapCi95(values, { seed, resamples });
  return {
    n: result.n,
    mean: result.mean,
    ci95: result.ci95,
    lowSampleWarning: result.lowSampleWarning,
  };
}

/* ------------------------------------------------------------------- BM25 */

export const BM25_DEFAULT_K1 = 1.5;
export const BM25_DEFAULT_B = 0.75;

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

export function tokenizeBrightText(text: string): string[] {
  const source = String(text ?? "").normalize("NFKC").toLowerCase();
  return source.match(TOKEN_PATTERN) ?? [];
}

export interface Bm25Options {
  k1?: number;
  b?: number;
  tokenizer?: (text: string) => string[];
}

export interface Bm25ScoredDocument {
  id: string;
  score: number;
}

/**
 * Deterministic Okapi BM25 index over a BRIGHT document slice.
 */
export class Bm25Index {
  private readonly k1: number;
  private readonly b: number;
  private readonly documents: readonly BrightDocument[];
  private readonly termFrequencies: Array<Map<string, number>>;
  private readonly documentLengths: number[];
  private readonly documentFrequencies: Map<string, number>;
  private readonly averageDocumentLength: number;

  constructor(documents: readonly BrightDocument[], options: Bm25Options = {}) {
    this.k1 = options.k1 ?? BM25_DEFAULT_K1;
    this.b = options.b ?? BM25_DEFAULT_B;
    const tokenizer = options.tokenizer ?? tokenizeBrightText;
    this.documents = documents;
    this.termFrequencies = [];
    this.documentLengths = [];
    this.documentFrequencies = new Map<string, number>();
    let totalLength = 0;
    for (const document of documents) {
      const tokens = tokenizer(document.content);
      const tf = new Map<string, number>();
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
      this.termFrequencies.push(tf);
      this.documentLengths.push(tokens.length);
      totalLength += tokens.length;
      for (const term of tf.keys()) {
        this.documentFrequencies.set(term, (this.documentFrequencies.get(term) ?? 0) + 1);
      }
    }
    this.averageDocumentLength =
      documents.length > 0 ? totalLength / documents.length : 0;
  }

  scoreAll(query: string, tokenizer: (text: string) => string[] = tokenizeBrightText): Bm25ScoredDocument[] {
    const queryTokens = tokenizer(query);
    if (queryTokens.length === 0 || this.documents.length === 0) {
      return this.documents
        .map((document) => ({ id: document.id, score: 0 }))
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    }
    const queryTermCounts = new Map<string, number>();
    for (const token of queryTokens) {
      queryTermCounts.set(token, (queryTermCounts.get(token) ?? 0) + 1);
    }
    const n = this.documents.length;
    const avgdl = this.averageDocumentLength > 0 ? this.averageDocumentLength : 1;
    const idfByTerm = new Map<string, number>();
    for (const term of queryTermCounts.keys()) {
      const df = this.documentFrequencies.get(term) ?? 0;
      if (df === 0) continue;
      // Lucene-style BM25 IDF, always non-negative.
      idfByTerm.set(term, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
    }
    const scored: Bm25ScoredDocument[] = [];
    this.documents.forEach((document, index) => {
      const tfMap = this.termFrequencies[index];
      const length = this.documentLengths[index] ?? 0;
      if (!tfMap) {
        scored.push({ id: document.id, score: 0 });
        return;
      }
      let score = 0;
      for (const [term, queryCount] of queryTermCounts) {
        const idf = idfByTerm.get(term);
        if (idf === undefined) continue;
        const tf = tfMap.get(term) ?? 0;
        if (tf === 0) continue;
        const denominator = tf + this.k1 * (1 - this.b + (this.b * length) / avgdl);
        score += queryCount * idf * ((tf * (this.k1 + 1)) / denominator);
      }
      scored.push({ id: document.id, score });
    });
    scored.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    return scored;
  }

  search(query: string, topK: number): string[] {
    if (topK <= 0) return [];
    return this.scoreAll(query)
      .slice(0, topK)
      .map((row) => row.id);
  }
}

/* ------------------------------------------------------------- embeddings */

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`cosineSimilarity: dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function embedTextsForRetrieval(
  embedder: Embedder,
  texts: readonly string[],
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  if (typeof embedder.embedBatch === "function") {
    const vectors = await embedder.embedBatch([...texts]);
    if (vectors.length !== texts.length) {
      throw new Error(
        `embedder.embedBatch returned ${vectors.length} vectors for ${texts.length} texts`,
      );
    }
    return vectors;
  }
  const vectors: Float32Array[] = [];
  for (const text of texts) vectors.push(await embedder.embed(text));
  return vectors;
}

export async function embedQueryForRetrieval(
  embedder: Embedder,
  query: string,
): Promise<Float32Array> {
  if (typeof embedder.embedQuery === "function") return embedder.embedQuery(query);
  return embedder.embed(query);
}

function getCachedDocumentVectors(
  cache: WeakMap<object, Promise<Float32Array[]>>,
  embedder: Embedder,
  documents: readonly BrightDocument[],
): Promise<Float32Array[]> {
  let cached = cache.get(documents);
  if (!cached) {
    cached = embedTextsForRetrieval(
      embedder,
      documents.map((document) => document.content),
    );
    cache.set(documents, cached);
  }
  return cached;
}

function rankDocumentsByVectors(
  documents: readonly BrightDocument[],
  vectors: readonly Float32Array[],
  queryVector: Float32Array,
  topK: number,
): string[] {
  if (documents.length !== vectors.length) {
    throw new Error(
      `rankDocumentsByVectors: ${documents.length} documents but ${vectors.length} vectors`,
    );
  }
  if (topK <= 0) return [];
  const scored: BrightScoredDocument[] = [];
  for (let i = 0; i < documents.length; i += 1) {
    const document = documents[i];
    const vector = vectors[i];
    if (!document || !vector) continue;
    scored.push({ id: document.id, score: cosineSimilarity(queryVector, vector) });
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return scored.slice(0, topK).map((row) => row.id);
}

interface BrightScoredDocument {
  id: string;
  score: number;
}

export function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  k = 60,
): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    const seen = new Set<string>();
    ranking.forEach((id, index) => {
      if (seen.has(id)) return;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores.entries()]
    .sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1];
      return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
    })
    .map(([id]) => id);
}

/* --------------------------------------------------------------- arm types */

export interface BrightRetrievalArmEmbedder {
  model: string;
  dim: number;
  revision?: string;
}

export interface BrightRetrievalArmReranker {
  model: string;
  revision?: string;
}

export interface BrightRetrieveRequest {
  dataset: BrightDatasetId;
  query: BrightQuery;
  documents: readonly BrightDocument[];
  /** Number of ranked candidates requested (>= 10 by default). */
  candidateDepth: number;
}

export type BrightRetrieveFn = (
  request: BrightRetrieveRequest,
) => Promise<readonly string[]> | readonly string[];

export interface BrightRetrievalArm {
  id: string;
  kind: string;
  retrieve: BrightRetrieveFn;
  embedder?: BrightRetrievalArmEmbedder;
  reranker?: BrightRetrievalArmReranker;
  description?: string;
}

/* ----------------------------------------------------------- built-in arms */

export interface Bm25ArmOptions extends Bm25Options {
  id?: string;
}

/** Fair lexical baseline arm: deterministic Okapi BM25. */
export function createBm25Arm(options: Bm25ArmOptions = {}): BrightRetrievalArm {
  const indexCache = new WeakMap<object, Bm25Index>();
  const getIndex = (documents: readonly BrightDocument[]): Bm25Index => {
    let cached = indexCache.get(documents);
    if (!cached) {
      cached = new Bm25Index(documents, { k1: options.k1, b: options.b, tokenizer: options.tokenizer });
      indexCache.set(documents, cached);
    }
    return cached;
  };
  return {
    id: options.id ?? "bm25",
    kind: "bm25",
    description: "Deterministic Okapi BM25 lexical baseline (k1=1.5, b=0.75)",
    embedder: { model: "bm25", dim: 0 },
    retrieve(request) {
      return getIndex(request.documents).search(request.query.query, request.candidateDepth);
    },
  };
}

export interface NeuralArmOptions {
  id?: string;
  kind?: string;
}

/**
 * Injectable pure dense neural retrieval arm over any `Embedder`. Ranks
 * documents by cosine similarity only (no lexical/PPR/rerank fusion).
 */
export function createNeuralArm(
  embedder: Embedder,
  options: NeuralArmOptions = {},
): BrightRetrievalArm {
  const vectorCache = new WeakMap<object, Promise<Float32Array[]>>();
  return {
    id: options.id ?? `neural:${embedder.id}`,
    kind: options.kind ?? "neural",
    description: `Dense cosine retrieval over embedder ${embedder.id}`,
    embedder: { model: embedder.id, dim: embedder.dim },
    async retrieve(request) {
      const vectors = await getCachedDocumentVectors(
        vectorCache,
        embedder,
        request.documents,
      );
      const queryVector = await embedQueryForRetrieval(embedder, request.query.query);
      return rankDocumentsByVectors(
        request.documents,
        vectors,
        queryVector,
        request.candidateDepth,
      );
    },
  };
}

export interface CortexTierAArmOptions {
  id?: string;
  embedder?: Embedder;
  reranker?: Reranker;
  /** Candidates sent to the CPU reranker after RRF fusion (default 50). */
  candidatePool?: number;
  /** Reciprocal-rank-fusion smoothing constant (default 60). */
  rrfK?: number;
  bm25?: Bm25Options;
}

/**
 * Built-in Cortex Tier A offline arm: deterministic multilingual embedder
 * dense cosine + BM25/FTS-proxy lexical ranking fused with RRF, followed by the
 * Cortex CPU cross-feature reranker over the fused candidate pool.
 */
export function createCortexTierAArm(
  options: CortexTierAArmOptions = {},
): BrightRetrievalArm {
  const embedder = options.embedder ?? new DeterministicMultilingualEmbedder(256);
  const reranker = options.reranker ?? new CpuCrossFeatureReranker();
  const candidatePool = Math.max(1, options.candidatePool ?? 50);
  const rrfK = options.rrfK ?? 60;
  const vectorCache = new WeakMap<object, Promise<Float32Array[]>>();
  const indexCache = new WeakMap<object, Bm25Index>();
  const getIndex = (documents: readonly BrightDocument[]): Bm25Index => {
    let cached = indexCache.get(documents);
    if (!cached) {
      cached = new Bm25Index(documents, options.bm25);
      indexCache.set(documents, cached);
    }
    return cached;
  };
  return {
    id: options.id ?? "cortex_tier_a",
    kind: "cortex_tier_a",
    description:
      "Cortex Tier A offline stack: deterministic 256-d embedder + BM25/FTS-proxy RRF fusion + CPU cross-feature reranker",
    embedder: { model: embedder.id, dim: embedder.dim },
    reranker: { model: reranker.id },
    async retrieve(request) {
      const documents = request.documents;
      const candidateDepth = Math.max(1, request.candidateDepth);
      const poolLimit = Math.max(candidateDepth, candidatePool);
      const lexical = getIndex(documents).search(request.query.query, poolLimit);
      const vectors = await getCachedDocumentVectors(vectorCache, embedder, documents);
      const queryVector = await embedQueryForRetrieval(embedder, request.query.query);
      const dense = rankDocumentsByVectors(documents, vectors, queryVector, poolLimit);
      const fused = reciprocalRankFusion([lexical, dense], rrfK);
      if (fused.length === 0) return [];
      const byId = new Map<string, BrightDocument>();
      for (const document of documents) {
        if (!byId.has(document.id)) byId.set(document.id, document);
      }
      const rerankDepth = Math.max(candidateDepth, candidatePool);
      const poolIds = fused.slice(0, Math.min(rerankDepth, fused.length));
      const poolDocuments: BrightDocument[] = [];
      for (const id of poolIds) {
        const document = byId.get(id);
        if (document) poolDocuments.push(document);
      }
      let reranked: string[] = [];
      if (poolDocuments.length > 0) {
        const results = await reranker.rerank(
          request.query.query,
          poolDocuments.map((document) => document.content),
          poolDocuments.length,
        );
        const indexed: BrightScoredDocument[] = [];
        for (const result of results) {
          const document = poolDocuments[result.index];
          if (!document) continue;
          indexed.push({ id: document.id, score: result.score });
        }
        indexed.sort((left, right) => {
          if (right.score !== left.score) return right.score - left.score;
          return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
        });
        reranked = indexed.map((row) => row.id);
      }
      const ordered: string[] = [];
      const seen = new Set<string>();
      const push = (id: string): void => {
        if (seen.has(id)) return;
        seen.add(id);
        ordered.push(id);
      };
      for (const id of reranked) push(id);
      for (const id of poolIds) push(id);
      for (const id of fused) push(id);
      return ordered.slice(0, candidateDepth);
    },
  };
}

export interface BrightRerankResult {
  id: string;
  score: number;
}

export interface BrightReranker {
  id: string;
  rerank(
    query: string,
    candidates: readonly BrightDocument[],
  ): Promise<readonly BrightRerankResult[]> | readonly BrightRerankResult[];
}

export interface RerankArmOptions {
  base: BrightRetrievalArm;
  reranker: BrightReranker;
  id?: string;
  /** Base candidates passed into the reranker (default 50). */
  candidatePool?: number;
}

/**
 * Injectable rerank arm: wraps a base retriever and reorders its top candidate
 * pool with a supplied `BrightReranker` (e.g. Dense + Rerank arm).
 */
export function createRerankArm(options: RerankArmOptions): BrightRetrievalArm {
  const candidatePool = Math.max(1, options.candidatePool ?? 50);
  const base = options.base;
  return {
    id: options.id ?? `${base.id}+rerank:${options.reranker.id}`,
    kind: "rerank",
    description: `${base.id} candidates reranked by ${options.reranker.id}`,
    embedder: base.embedder,
    reranker: { model: options.reranker.id },
    async retrieve(request) {
      const poolDepth = Math.max(request.candidateDepth, candidatePool);
      const baseRanked = await Promise.resolve(
        base.retrieve({ ...request, candidateDepth: poolDepth }),
      );
      const ranked = [...baseRanked];
      const byId = new Map<string, BrightDocument>();
      for (const document of request.documents) {
        if (!byId.has(document.id)) byId.set(document.id, document);
      }
      const poolIds: string[] = [];
      const seenPool = new Set<string>();
      for (const id of ranked) {
        if (seenPool.has(id)) continue;
        const document = byId.get(id);
        if (!document) continue;
        seenPool.add(id);
        poolIds.push(id);
        if (poolIds.length >= poolDepth) break;
      }
      if (poolIds.length === 0) return [];
      const candidates: BrightDocument[] = [];
      for (const id of poolIds) {
        const document = byId.get(id);
        if (document) candidates.push(document);
      }
      const results = await Promise.resolve(
        options.reranker.rerank(request.query.query, candidates),
      );
      const ordered: BrightScoredDocument[] = [];
      const allowed = new Set(poolIds);
      for (const result of results) {
        if (!allowed.has(result.id)) continue;
        ordered.push({ id: result.id, score: result.score });
      }
      ordered.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      });
      const finalIds: string[] = [];
      const seen = new Set<string>();
      const push = (id: string): void => {
        if (seen.has(id)) return;
        seen.add(id);
        finalIds.push(id);
      };
      for (const row of ordered) push(row.id);
      for (const id of ranked) push(id);
      return finalIds.slice(0, request.candidateDepth);
    },
  };
}

export interface TierDArmOptions {
  id?: string;
  retrieve: BrightRetrieveFn;
  mode?: "full" | "graph_only";
  embedder?: BrightRetrievalArmEmbedder;
  reranker?: BrightRetrievalArmReranker;
  description?: string;
}

/**
 * Injectable Cortex Tier D arm. Callers supply the actual retrieval hook (e.g.
 * a full Tier D engine run or the `--no-decomposer` graph-only arm); the
 * adapter keeps it on the identical BRIGHT slices and excluded_ids protocol.
 */
export function createTierDArm(options: TierDArmOptions): BrightRetrievalArm {
  const mode = options.mode ?? "full";
  const defaultId =
    mode === "graph_only" ? "cortex_tier_d_graph_only" : "cortex_tier_d_full";
  return {
    id: options.id ?? defaultId,
    kind: "cortex_tier_d",
    description:
      options.description ??
      (mode === "graph_only"
        ? "Injected Cortex Tier D graph-only arm (--no-decomposer)"
        : "Injected Cortex Tier D full arm"),
    embedder: options.embedder,
    reranker: options.reranker,
    retrieve: options.retrieve,
  };
}

/* -------------------------------------------------------------- evaluation */

export interface BrightDatasetScore {
  dataset: BrightDatasetId;
  nQueries: number;
  nDocuments: number;
  ndcgAt10: BrightBootstrapSummary;
  recallAt10: BrightBootstrapSummary;
  mrrAt10: BrightBootstrapSummary;
  excludedFiltered: number;
}

export interface BrightArmEvaluation {
  armId: string;
  armKind: string;
  description?: string;
  embedder?: BrightRetrievalArmEmbedder;
  reranker?: BrightRetrievalArmReranker;
  setting: BrightSetting;
  datasetRevision: string;
  datasets: Record<BrightDatasetId, BrightDatasetScore>;
  datasetOrder: BrightDatasetId[];
  datasetReceipts: DatasetReceipt[];
  macroNdcgAt10: number;
  macroNdcgAt10Ci95: [number, number];
  macroRecallAt10: number;
  macroMrrAt10: number;
  queryScores: BrightQueryScore[];
  totalQueries: number;
  totalDocuments: number;
  seed: number;
  resamples: number;
  elapsedMs: number;
}

export interface EvaluateBrightArmParams {
  arm: BrightRetrievalArm;
  slices: readonly BrightDatasetSlice[];
  datasetRevision: string;
  seed?: number;
  resamples?: number;
  candidateDepth?: number;
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function validateArm(arm: BrightRetrievalArm): void {
  if (!arm || typeof arm !== "object") {
    throw new Error("BRIGHT arm must be an object");
  }
  if (typeof arm.id !== "string" || arm.id.trim().length === 0) {
    throw new Error("BRIGHT arm requires a non-empty id");
  }
  if (typeof arm.retrieve !== "function") {
    throw new Error(`BRIGHT arm ${arm.id} requires a retrieve function`);
  }
}

function indexSlices(
  slices: readonly BrightDatasetSlice[],
): Map<BrightDatasetId, BrightDatasetSlice> {
  const byDataset = new Map<BrightDatasetId, BrightDatasetSlice>();
  for (const slice of slices) {
    if (!BRIGHT_DATASET_BY_ID.has(slice.dataset)) {
      throw new Error(`unknown BRIGHT dataset slice: ${String(slice.dataset)}`);
    }
    if (slice.setting !== undefined && slice.setting !== BRIGHT_SETTING) {
      throw new Error(
        `BRIGHT slice ${slice.dataset} setting is ${JSON.stringify(slice.setting)}; ` +
          `this adapter is pinned to the short-document setting "${BRIGHT_SETTING}" ` +
          `(long-document BRIGHT is a distinct benchmark)`,
      );
    }
    if (byDataset.has(slice.dataset)) {
      throw new Error(`duplicate BRIGHT slice for dataset ${slice.dataset}`);
    }
    byDataset.set(slice.dataset, slice);
  }
  const missing = BRIGHT_DATASET_IDS.filter((id) => !byDataset.has(id));
  if (missing.length > 0) {
    throw new Error(
      `BRIGHT full-protocol evaluation requires all 12 datasets; missing: ${missing.join(", ")}`,
    );
  }
  return byDataset;
}

function datasetContentDigest(dataset: BrightDatasetId, documents: readonly BrightDocument[]): string {
  return computeContentDigest({
    dataset,
    setting: BRIGHT_SETTING,
    documents: documents
      .map((document) => ({ id: document.id, sha256: sha256Hex(document.content) }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
}

function datasetSplitDigest(
  dataset: BrightDatasetId,
  queries: readonly BrightQuery[],
  revision: string,
): string {
  return computeContentDigest({
    dataset,
    setting: BRIGHT_SETTING,
    datasetRevision: revision,
    queries: queries
      .map((query) => ({
        id: query.id,
        goldIds: [...query.goldIds].sort(),
        excludedIds: [...query.excludedIds].sort(),
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
}

function buildBrightDatasetReceipts(
  slices: Map<BrightDatasetId, BrightDatasetSlice>,
  revision: string,
): DatasetReceipt[] {
  const receipts: DatasetReceipt[] = [];
  for (const spec of BRIGHT_DATASETS) {
    const slice = slices.get(spec.id);
    if (!slice) throw new Error(`missing BRIGHT slice for dataset ${spec.id}`);
    receipts.push({
      id: `bright_${spec.id}`,
      origin: "external",
      upstreamRef: `${BRIGHT_HF_DATASET}@${revision}`,
      license: spec.license,
      accessStatus: "public_huggingface_pinned",
      contentSha256: datasetContentDigest(spec.id, slice.documents),
      splitHash: datasetSplitDigest(spec.id, slice.queries, revision),
      splitRule:
        `BRIGHT short-document setting (hfConfig=${spec.hfConfig}, documentConfig=${spec.documentConfig}); ` +
        `split=${spec.split}; datasetRevision=${revision}; per-query excluded_ids honored before scoring`,
      nDocuments: slice.documents.length,
      nQueries: slice.queries.length,
    });
  }
  return receipts;
}

/**
 * Evaluate one arm on all 12 BRIGHT datasets. Honors excluded_ids before
 * scoring, reports per-dataset n/mean/seeded bootstrap CI and the equal-weight
 * macro-average nDCG@10 across all 12 datasets.
 */
export async function evaluateBrightArm(
  params: EvaluateBrightArmParams,
): Promise<BrightArmEvaluation> {
  validateArm(params.arm);
  const revision = validateBrightRevision(params.datasetRevision);
  const seed = params.seed ?? DEFAULT_SEED;
  const resamples = params.resamples ?? DEFAULT_RESAMPLES;
  const candidateDepth = Math.max(
    BRIGHT_TOP_K,
    params.candidateDepth ?? BRIGHT_DEFAULT_CANDIDATE_DEPTH,
  );
  const sliceMap = indexSlices(params.slices);
  const datasetReceipts = buildBrightDatasetReceipts(sliceMap, revision);
  const started = nowMs();
  const queryScores: BrightQueryScore[] = [];
  const datasetScores = {} as Record<BrightDatasetId, BrightDatasetScore>;
  const ndcgByDataset = new Map<BrightDatasetId, number[]>();
  const orderedDatasets: BrightDatasetId[] = [];
  let totalQueries = 0;
  let totalDocuments = 0;

  for (const spec of BRIGHT_DATASETS) {
    const slice = sliceMap.get(spec.id);
    if (!slice) throw new Error(`missing BRIGHT slice for dataset ${spec.id}`);
    if (slice.queries.length === 0) {
      throw new Error(`BRIGHT ${spec.id}: slice has no queries`);
    }
    const seenQueryIds = new Set<string>();
    for (const query of slice.queries) {
      if (seenQueryIds.has(query.id)) {
        throw new Error(`BRIGHT ${spec.id}: duplicate query id ${JSON.stringify(query.id)}`);
      }
      seenQueryIds.add(query.id);
    }
    const scoresForDataset: BrightQueryScore[] = [];
    for (const query of slice.queries) {
      const rankedRaw = await Promise.resolve(
        params.arm.retrieve({
          dataset: spec.id,
          query,
          documents: slice.documents,
          candidateDepth,
        }),
      );
      if (!Array.isArray(rankedRaw)) {
        throw new Error(`BRIGHT arm ${params.arm.id} must return an array of ranked ids`);
      }
      const score = scoreBrightQuery({
        dataset: spec.id,
        query,
        rankedIds: rankedRaw,
        k: BRIGHT_TOP_K,
      });
      scoresForDataset.push(score);
      queryScores.push(score);
    }
    const ndcgValues = scoresForDataset.map((score) => score.ndcgAt10);
    const recallValues = scoresForDataset.map((score) => score.recallAt10);
    const mrrValues = scoresForDataset.map((score) => score.mrrAt10);
    const excludedFiltered = scoresForDataset.reduce(
      (total, score) => total + score.excludedFiltered,
      0,
    );
    datasetScores[spec.id] = {
      dataset: spec.id,
      nQueries: scoresForDataset.length,
      nDocuments: slice.documents.length,
      ndcgAt10: summarize(ndcgValues, seed, resamples),
      recallAt10: summarize(recallValues, seed, resamples),
      mrrAt10: summarize(mrrValues, seed, resamples),
      excludedFiltered,
    };
    ndcgByDataset.set(spec.id, ndcgValues);
    orderedDatasets.push(spec.id);
    totalQueries += scoresForDataset.length;
    totalDocuments += slice.documents.length;
  }

  // Equal-weight macro average across all 12 datasets (never query-pooled).
  const compositeInput: Record<string, { weight: number; scores: readonly number[] }> = {};
  for (const dataset of orderedDatasets) {
    const scores = ndcgByDataset.get(dataset) ?? [];
    compositeInput[dataset] = { weight: 1, scores };
  }
  const composite = compositeBootstrapCi95(compositeInput, { seed, resamples });
  let macroRecall = 0;
  let macroMrr = 0;
  let datasetCount = 0;
  for (const dataset of orderedDatasets) {
    const score = datasetScores[dataset];
    if (!score) continue;
    macroRecall += score.recallAt10.mean;
    macroMrr += score.mrrAt10.mean;
    datasetCount += 1;
  }
  const macroRecallAt10 = datasetCount > 0 ? round6(macroRecall / datasetCount) : 0;
  const macroMrrAt10 = datasetCount > 0 ? round6(macroMrr / datasetCount) : 0;
  const elapsedMs = Number((nowMs() - started).toFixed(3));

  return {
    armId: params.arm.id,
    armKind: params.arm.kind,
    description: params.arm.description,
    embedder: params.arm.embedder,
    reranker: params.arm.reranker,
    setting: BRIGHT_SETTING,
    datasetRevision: revision,
    datasets: datasetScores,
    datasetOrder: orderedDatasets,
    datasetReceipts,
    macroNdcgAt10: composite.composite,
    macroNdcgAt10Ci95: composite.ci95,
    macroRecallAt10,
    macroMrrAt10,
    queryScores,
    totalQueries,
    totalDocuments,
    seed,
    resamples,
    elapsedMs,
  };
}

export type BrightArmsInput =
  | readonly BrightRetrievalArm[]
  | Readonly<Record<string, BrightRetrievalArm>>;

export interface EvaluateBrightOptions {
  slices: readonly BrightDatasetSlice[];
  arms: BrightArmsInput;
  datasetRevision: string;
  seed?: number;
  resamples?: number;
  candidateDepth?: number;
  baselineArmId?: string;
}

export interface BrightEvaluation {
  setting: BrightSetting;
  datasetRevision: string;
  arms: Record<string, BrightArmEvaluation>;
  armOrder: string[];
  baselineArmId: string;
  /** Paired per-(dataset, query) nDCG@10 comparison vs the baseline arm. */
  paired: Record<string, PairedContinuousResult>;
  seed: number;
  resamples: number;
}

function normalizeArms(arms: BrightArmsInput): BrightRetrievalArm[] {
  const list: BrightRetrievalArm[] = Array.isArray(arms)
    ? [...arms]
    : Object.values(arms as Readonly<Record<string, BrightRetrievalArm>>);
  if (list.length === 0) throw new Error("BRIGHT evaluation requires at least one arm");
  const seen = new Set<string>();
  for (const arm of list) {
    validateArm(arm);
    if (seen.has(arm.id)) throw new Error(`duplicate BRIGHT arm id ${arm.id}`);
    seen.add(arm.id);
  }
  return list;
}

function queryScoreMap(evaluation: BrightArmEvaluation): Record<string, number> {
  const map: Record<string, number> = {};
  for (const score of evaluation.queryScores) {
    map[`${score.dataset}:${score.queryId}`] = score.ndcgAt10;
  }
  return map;
}

/**
 * Evaluate one or more fair baseline arms on the identical BRIGHT slices and
 * emit paired per-query comparisons vs the baseline arm.
 */
export async function evaluateBright(
  options: EvaluateBrightOptions,
): Promise<BrightEvaluation> {
  const revision = validateBrightRevision(options.datasetRevision);
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  const arms = normalizeArms(options.arms);
  const baselineArmId = options.baselineArmId ?? arms[0]?.id;
  if (!baselineArmId || !arms.some((arm) => arm.id === baselineArmId)) {
    throw new Error(`BRIGHT baselineArmId ${JSON.stringify(options.baselineArmId)} is not one of the evaluated arms`);
  }
  const evaluations: Record<string, BrightArmEvaluation> = {};
  for (const arm of arms) {
    evaluations[arm.id] = await evaluateBrightArm({
      arm,
      slices: options.slices,
      datasetRevision: revision,
      seed,
      resamples,
      candidateDepth: options.candidateDepth,
    });
  }
  const baseline = evaluations[baselineArmId];
  if (!baseline) throw new Error(`baseline arm ${baselineArmId} was not evaluated`);
  const baselineMap = queryScoreMap(baseline);
  const paired: Record<string, PairedContinuousResult> = {};
  for (const arm of arms) {
    if (arm.id === baselineArmId) continue;
    const evaluation = evaluations[arm.id];
    if (!evaluation) continue;
    paired[arm.id] = pairedContinuousCompare(baselineMap, queryScoreMap(evaluation), {
      seed,
      resamples,
    });
  }
  return {
    setting: BRIGHT_SETTING,
    datasetRevision: revision,
    arms: evaluations,
    armOrder: arms.map((arm) => arm.id),
    baselineArmId,
    paired,
    seed,
    resamples,
  };
}

/* ---------------------------------------------------------------- manifest */

export function defaultBenchmarkEnvironment(): RunEnvironmentReceipt {
  const runtime =
    typeof Bun !== "undefined"
      ? `bun ${Bun.version}`
      : `node ${process.version}`;
  const cpuCount = Math.max(1, cpus().length);
  const totalMemoryMb = Math.max(0, Math.round(totalmem() / (1024 * 1024)));
  return {
    runtime,
    os: process.platform,
    arch: process.arch,
    cpuCount,
    totalMemoryMb,
  };
}

export interface BrightRunMetadata {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  environment?: RunEnvironmentReceipt;
  bootstrapSeed?: number;
  samplingSeed?: number;
  resamples?: number;
  flags?: Record<string, BenchmarkFlagValue>;
  accounting?: Partial<RunAccountingReceipt>;
  models?: Partial<BenchmarkModelsInput>;
  allowHistoricalTimestamp?: boolean;
}

export interface BuildBrightManifestOptions {
  evaluation: BrightArmEvaluation;
  metadata: BrightRunMetadata;
}

function modelReceipt(model: string, revision?: string): ModelRoleReceipt {
  const receipt: ModelRoleReceipt = { model };
  if (revision !== undefined && revision.trim().length > 0) {
    receipt.revision = revision.trim();
  }
  return receipt;
}

function defaultBrightModels(
  evaluation: BrightArmEvaluation,
  override?: Partial<BenchmarkModelsInput>,
): BenchmarkModelsInput {
  const embedder = evaluation.embedder ?? { model: evaluation.armId, dim: 0 };
  const models: BenchmarkModelsInput = {
    embedder: modelReceipt(embedder.model, embedder.revision),
    embedderDim: Number.isInteger(embedder.dim) && embedder.dim >= 0 ? embedder.dim : 0,
    reranker: evaluation.reranker
      ? modelReceipt(evaluation.reranker.model, evaluation.reranker.revision)
      : "none",
    ingestModel: "not_used",
    decomposerModel: "not_used",
    readerModel: "not_used",
    judgeModel: "not_used",
  };
  if (!override) return models;
  return { ...models, ...override };
}

function buildBrightSuites(evaluation: BrightArmEvaluation): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  for (const dataset of evaluation.datasetOrder) {
    const score = evaluation.datasets[dataset];
    if (!score) continue;
    suites.push({
      id: `bright_${dataset}`,
      origin: "external",
      n: score.ndcgAt10.n,
      primaryMetric: "nDCG@10",
      score: score.ndcgAt10.mean,
      ci95: score.ndcgAt10.ci95,
      lowSampleWarning: score.ndcgAt10.lowSampleWarning,
      status: "complete",
    });
  }
  suites.push({
    id: "bright_macro_ndcg10",
    origin: "external",
    n: evaluation.totalQueries,
    primaryMetric: "nDCG@10 (macro-averaged equally across 12 datasets)",
    score: evaluation.macroNdcgAt10,
    ci95: evaluation.macroNdcgAt10Ci95,
    lowSampleWarning: evaluation.totalQueries < LOW_SAMPLE_N_THRESHOLD,
    status: "complete",
  });
  return suites;
}

/**
 * Emit a `cortex/benchmark-manifest@1` for one evaluated BRIGHT arm and verify
 * it offline before returning. Throws if verification reports any error.
 */
export function buildBrightManifest(
  options: BuildBrightManifestOptions,
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  const revision = validateBrightRevision(evaluation.datasetRevision);
  const models = defaultBrightModels(evaluation, metadata.models);
  const accountOverrides = metadata.accounting ?? {};
  const accounting: RunAccountingReceipt = {
    wallMs: evaluation.elapsedMs,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: evaluation.elapsedMs,
    embedTexts: 0,
    rerankCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
    ...accountOverrides,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    dataset: BRIGHT_HF_DATASET,
    datasetRevision: revision,
    setting: BRIGHT_SETTING,
    hfConfig: "examples",
    documentConfig: "documents",
    excludedIdsHonored: true,
    armId: evaluation.armId,
    armKind: evaluation.armKind,
    macroNdcgAt10: evaluation.macroNdcgAt10,
    macroNdcgAt10Ci95Lower: evaluation.macroNdcgAt10Ci95[0],
    macroNdcgAt10Ci95Upper: evaluation.macroNdcgAt10Ci95[1],
    ...(metadata.flags ?? {}),
  };
  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets: evaluation.datasetReceipts,
    models,
    flags,
    environment: metadata.environment ?? defaultBenchmarkEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.seed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting,
    suites: buildBrightSuites(evaluation),
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `BRIGHT manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}

/* -------------------------------------------------------------------- CLI */

export interface BrightCliArgs {
  cacheDir: string;
  revision: string;
  arms: string[];
  out: string;
}

export function parseBrightCliArgs(argv: readonly string[]): BrightCliArgs {
  let cacheDir = "";
  let revision = "";
  let armsRaw = "bm25,cortex_tier_a";
  let out = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const readValue = (): string => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`missing value for ${arg}`);
      i += 1;
      return next;
    };
    if (arg === "--cache-dir") cacheDir = readValue();
    else if (arg === "--revision") revision = readValue();
    else if (arg === "--arms") armsRaw = readValue();
    else if (arg === "--out") out = readValue();
    else if (arg === "--help" || arg === "-h") {
      throw new Error(
        "usage: bun run evals/external-bench/src/bright.ts --cache-dir <dir> --revision <sha> --arms bm25,cortex_tier_a --out <file|dir>",
      );
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (cacheDir.trim().length === 0) throw new Error("--cache-dir is required");
  if (revision.trim().length === 0) throw new Error("--revision is required");
  if (out.trim().length === 0) throw new Error("--out is required");
  const arms = armsRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (arms.length === 0) throw new Error("--arms must name at least one arm");
  return { cacheDir, revision, arms, out };
}

function resolveCliArms(names: readonly string[]): BrightRetrievalArm[] {
  const arms: BrightRetrievalArm[] = [];
  for (const name of names) {
    if (name === "bm25") arms.push(createBm25Arm());
    else if (name === "cortex_tier_a") arms.push(createCortexTierAArm());
    else {
      throw new Error(
        `unknown BRIGHT arm ${JSON.stringify(name)} (CLI built-ins: bm25, cortex_tier_a; inject neural/rerank/tier_d arms via the API)`,
      );
    }
  }
  return arms;
}

function cliRunMetadata(): BrightRunMetadata {
  let gitCommit = "unknown";
  let gitDirty = true;
  try {
    gitCommit = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim() || "unknown";
    gitDirty = execSync("git status --porcelain", { encoding: "utf8" }).trim().length > 0;
  } catch {
    gitCommit = "unknown";
    gitDirty = true;
  }
  let cortexVersion = "unknown";
  try {
    const pkgPath = new URL("../../../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      cortexVersion = parsed.version;
    }
  } catch {
    cortexVersion = "unknown";
  }
  return {
    gitCommit,
    gitDirty,
    cortexVersion,
    executedAt: new Date().toISOString(),
    profile: "external",
    status: "complete",
  };
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parseBrightCliArgs(argv);
  const revision = validateBrightRevision(args.revision);
  const slices = loadBrightSlicesFromCache(args.cacheDir);
  const arms = resolveCliArms(args.arms);
  const evaluation = await evaluateBright({
    slices,
    arms,
    datasetRevision: revision,
  });
  const metadata = cliRunMetadata();
  const armPayloads: Record<string, { evaluation: BrightArmEvaluation; manifest: BenchmarkManifest }> = {};
  for (const arm of arms) {
    const armEvaluation = evaluation.arms[arm.id];
    if (!armEvaluation) throw new Error(`missing evaluation for arm ${arm.id}`);
    const manifest = buildBrightManifest({ evaluation: armEvaluation, metadata });
    armPayloads[arm.id] = { evaluation: armEvaluation, manifest };
  }
  const combined = {
    setting: BRIGHT_SETTING,
    dataset: BRIGHT_HF_DATASET,
    datasetRevision: revision,
    baselineArmId: evaluation.baselineArmId,
    arms: armPayloads,
    paired: evaluation.paired,
  };
  if (args.out.endsWith(".json")) {
    const dir = join(args.out, "..");
    if (dir.length > 0) mkdirSync(dir, { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(combined, null, 2)}\n`, "utf8");
  } else {
    mkdirSync(args.out, { recursive: true });
    for (const arm of arms) {
      const payload = armPayloads[arm.id];
      if (!payload) continue;
      writeFileSync(
        join(args.out, `bright-${arm.id}.json`),
        `${JSON.stringify(payload, null, 2)}\n`,
        "utf8",
      );
      writeFileSync(
        join(args.out, `manifest-${arm.id}.json`),
        `${JSON.stringify(payload.manifest, null, 2)}\n`,
        "utf8",
      );
    }
    writeFileSync(
      join(args.out, "bright-run.json"),
      `${JSON.stringify(combined, null, 2)}\n`,
      "utf8",
    );
  }
  const summary = arms.map((arm) => {
    const evaluationForArm = evaluation.arms[arm.id];
    return {
      armId: arm.id,
      macroNdcgAt10: evaluationForArm?.macroNdcgAt10 ?? 0,
      macroNdcgAt10Ci95: evaluationForArm?.macroNdcgAt10Ci95 ?? [0, 0],
    };
  });
  process.stdout.write(`${JSON.stringify({ out: args.out, arms: summary }, null, 2)}\n`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
