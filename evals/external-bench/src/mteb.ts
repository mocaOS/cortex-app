/**
 * Pinned MTEB retrieval embedder harness (Wave 48, Priority 2).
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 * Registry entry: `mteb_retrieval` (external, pinned version/task list).
 *
 * This harness evaluates the EMBEDDING MODEL independently: retrieval is pure
 * dense cosine over the `Embedder` interface — no Cortex FTS, no PPR, no
 * reranker, no LLM. That isolates embedder quality from Cortex's retrieval
 * stack, so a dense-only number is an honest embedder comparison.
 *
 * Pinning contract:
 *   - `MtebBenchmarkSpec` MUST name an explicit `mtebVersion`, an explicit
 *     `mtebRevision`, and a non-empty pinned `tasks[]` list where each task
 *     pins its HuggingFace dataset id, revision, split and license metadata.
 *   - Unpinned `"mteb"` specs (floating versions, missing task list, `main` /
 *     `latest` revisions) are refused loudly.
 *   - Built-in preset `MTEB_ENG_V2_RETRIEVAL_PRESET` covers the retrieval
 *     subset of `MTEB(eng, v2)` (as defined by the MTEB benchmark registry at
 *     the pinned release), explicitly excluding MS MARCO and NQ and recording
 *     per-task license metadata.
 *
 * Reporting:
 *   - Per-task nDCG@10, Recall@10, MRR@10 with n, mean and seeded bootstrap
 *     95% CIs (`evals/credibility/src/stats.ts`), equal-weight macro average
 *     across the pinned task list, embedding throughput (texts/s, dim,
 *     latency), and a verified `cortex/benchmark-manifest@1`.
 *
 * Zero new CORTEX_* environment variables are read or written.
 */

import { cpus, totalmem } from "node:os";

import type { Embedder } from "@mocaos/cortex-core";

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
} from "../../credibility/src/stats.ts";

/* ------------------------------------------------------------ task specs */

export interface MtebTaskSpec {
  /** Official MTEB task name, e.g. `ArguAna`. */
  name: string;
  /** HuggingFace dataset id, e.g. `mteb/arguana`. */
  hfDataset: string;
  /** Pinned HuggingFace dataset revision (commit SHA or snapshot id). */
  revision: string;
  /** Evaluation split, e.g. `test`. */
  split: string;
  /** Per-task upstream dataset license metadata. */
  license: string;
  /** True when the upstream task license is non-commercial (e.g. FEVER). */
  nonCommercial?: boolean;
}

export interface MtebExcludedTask {
  name: string;
  reason: string;
}

export interface MtebBenchmarkSpec {
  /** Benchmark name, e.g. `MTEB(eng, v2)`; never a floating `"mteb"`. */
  benchmark: string;
  /** Pinned MTEB release/version, e.g. `2.28.9`. */
  mtebVersion: string;
  /** Pinned MTEB code revision/commit identifier. */
  mtebRevision: string;
  /** Explicit pinned retrieval task list (never implicit). */
  tasks: readonly MtebTaskSpec[];
  /** Aggregation rule for the headline score. */
  aggregation: "macro_task_ndcg10";
  /** Tasks explicitly excluded from the preset, with reasons. */
  excludedTasks?: readonly MtebExcludedTask[];
  /** Human-readable per-task license / comparability notes. */
  licenseNotes?: readonly string[];
}

export const MTEB_ENG_V2_BENCHMARK = "MTEB(eng, v2)";
export const MTEB_ENG_V2_PINNED_VERSION = "2.28.9";
export const MTEB_ENG_V2_PINNED_REVISION = "mteb-release-2.28.9";

/**
 * Retrieval subset of `MTEB(eng, v2)` (10 tasks) at the pinned MTEB release.
 * Dataset revisions and license metadata were read from the HuggingFace
 * dataset cards for each task.
 */
export const MTEB_ENG_V2_RETRIEVAL_TASKS: readonly MtebTaskSpec[] = [
  {
    name: "ArguAna",
    hfDataset: "mteb/arguana",
    revision: "6c1bcf74b13dfd823aff056b79d4d93e702f19c7",
    split: "test",
    license: "cc-by-sa-4.0",
  },
  {
    name: "CQADupstackGamingRetrieval",
    hfDataset: "mteb/cqadupstack-gaming",
    revision: "1c9769860b1d666aae049c6ba60d76ecb244253e",
    split: "test",
    license: "apache-2.0",
  },
  {
    name: "CQADupstackUnixRetrieval",
    hfDataset: "mteb/cqadupstack-unix",
    revision: "3197b09145642430d9db451fcdc1e1987e54d74c",
    split: "test",
    license: "apache-2.0",
  },
  {
    name: "ClimateFEVERHardNegatives",
    hfDataset: "mteb/climate-fever",
    revision: "7a447f64511569d4c283bc5d1d166610051558fd",
    split: "test",
    license: "cc-by-sa-4.0",
  },
  {
    name: "FEVERHardNegatives",
    hfDataset: "mteb/fever",
    revision: "493f9624bb2900b794705fd2209319685bda7ed2",
    split: "test",
    license: "cc-by-nc-sa-3.0",
    nonCommercial: true,
  },
  {
    name: "FiQA2018",
    hfDataset: "mteb/fiqa",
    revision: "5e59eeb3a7df6b85882112b747008547c21587ea",
    split: "test",
    license: "not-declared-on-hf-card (verify upstream FiQA2018 terms)",
  },
  {
    name: "HotpotQAHardNegatives",
    hfDataset: "mteb/hotpotqa",
    revision: "60b39fafe9b0b81ce6be80c295de49ace5b7a14e",
    split: "test",
    license: "cc-by-sa-4.0",
  },
  {
    name: "SCIDOCS",
    hfDataset: "mteb/scidocs",
    revision: "490848228d0a9ca7a7244f5e77d8fe33e6df6974",
    split: "test",
    license: "cc-by-sa-4.0",
  },
  {
    name: "TRECCOVID",
    hfDataset: "mteb/trec-covid",
    revision: "0724773f091de506941c2108e1647af956de07f7",
    split: "test",
    license: "not-declared-on-hf-card (verify NIST/TREC terms)",
  },
  {
    name: "Touche2020Retrieval.v3",
    hfDataset: "mteb/touche2020",
    revision: "a34f9a33db75fa0cbb21bb5cfc3dae8dc8bec93f",
    split: "test",
    license: "not-declared-on-hf-card (verify Touche/TREC terms)",
  },
] as const;

export const MTEB_ENG_V2_EXCLUDED_TASKS: readonly MtebExcludedTask[] = [
  {
    name: "MS MARCO",
    reason:
      "Explicitly excluded from the Cortex MTEB(eng, v2) retrieval subset: common fine-tuning corpus removed from MTEB(eng, v2) for comparability and an ~8.8M-passage corpus.",
  },
  {
    name: "NQ",
    reason:
      "Explicitly excluded from the Cortex MTEB(eng, v2) retrieval subset: widely used fine-tuning corpus; pinning a consistent task list without NQ keeps comparisons within this preset meaningful.",
  },
] as const;

export const MTEB_ENG_V2_LICENSE_NOTES: readonly string[] = [
  "MTEB code is Apache-2.0; each retrieval task dataset retains its own license, recorded per task in this preset.",
  "FEVERHardNegatives is cc-by-nc-sa-3.0 (non-commercial): report the non-commercial restriction alongside any score.",
  "FiQA2018, TRECCOVID and Touche2020Retrieval.v3 do not declare a license on their HuggingFace cards; treat as license_review until verified before redistribution.",
  "MS MARCO and NQ are explicitly excluded from this retrieval subset; never add them silently or compare across different task lists.",
  "MTEB is a moving suite: never compare results across different mtebVersion/mtebRevision/task-list pins.",
] as const;

/** Built-in pinned preset for the `MTEB(eng, v2)` retrieval subset. */
export const MTEB_ENG_V2_RETRIEVAL_PRESET: MtebBenchmarkSpec = {
  benchmark: MTEB_ENG_V2_BENCHMARK,
  mtebVersion: MTEB_ENG_V2_PINNED_VERSION,
  mtebRevision: MTEB_ENG_V2_PINNED_REVISION,
  tasks: MTEB_ENG_V2_RETRIEVAL_TASKS,
  aggregation: "macro_task_ndcg10",
  excludedTasks: MTEB_ENG_V2_EXCLUDED_TASKS,
  licenseNotes: MTEB_ENG_V2_LICENSE_NOTES,
};

/** Return a fresh deep copy of the pinned `MTEB(eng, v2)` retrieval preset. */
export function createMtebEngV2RetrievalSpec(): MtebBenchmarkSpec {
  return {
    ...MTEB_ENG_V2_RETRIEVAL_PRESET,
    tasks: MTEB_ENG_V2_RETRIEVAL_PRESET.tasks.map((task) => ({ ...task })),
    excludedTasks: MTEB_ENG_V2_RETRIEVAL_PRESET.excludedTasks?.map((task) => ({ ...task })),
    licenseNotes: MTEB_ENG_V2_RETRIEVAL_PRESET.licenseNotes
      ? [...MTEB_ENG_V2_RETRIEVAL_PRESET.licenseNotes]
      : undefined,
  };
}

/* ------------------------------------------------------ spec pin validation */

const UNPINNED_VALUES = new Set([
  "",
  "mteb",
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
  "*",
]);

function isPlaceholderValue(value: unknown): boolean {
  if (typeof value !== "string") return true;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) return true;
  if (UNPINNED_VALUES.has(trimmed)) return true;
  if (trimmed.startsWith("latest")) return true;
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTaskSpec(raw: unknown, index: number): MtebTaskSpec {
  if (!isRecord(raw)) {
    throw new Error(`MTEB spec tasks[${index}] must be an object`);
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name.length === 0 || isPlaceholderValue(name)) {
    throw new Error(`MTEB spec tasks[${index}].name must be a non-empty pinned task name`);
  }
  const hfDataset = typeof raw.hfDataset === "string" ? raw.hfDataset.trim() : "";
  if (hfDataset.length === 0) {
    throw new Error(`MTEB spec task ${name} requires a pinned hfDataset id`);
  }
  if (isPlaceholderValue(raw.revision)) {
    throw new Error(
      `MTEB spec task ${name} requires an explicit pinned revision (refusing ${JSON.stringify(raw.revision)})`,
    );
  }
  const split = typeof raw.split === "string" ? raw.split.trim() : "";
  if (split.length === 0 || isPlaceholderValue(split)) {
    throw new Error(`MTEB spec task ${name} requires an explicit split`);
  }
  const license = typeof raw.license === "string" ? raw.license.trim() : "";
  if (license.length === 0) {
    throw new Error(`MTEB spec task ${name} requires per-task license metadata`);
  }
  const task: MtebTaskSpec = {
    name,
    hfDataset,
    revision: String(raw.revision).trim(),
    split,
    license,
  };
  if (raw.nonCommercial === true) task.nonCommercial = true;
  return task;
}

/**
 * Validate and normalize an `MtebBenchmarkSpec`. Refuses unpinned `"mteb"`
 * specs missing an explicit `mtebVersion`, `mtebRevision` or `tasks[]`, and
 * unpinned task revisions.
 */
export function normalizeMtebBenchmarkSpec(spec: unknown): MtebBenchmarkSpec {
  if (!isRecord(spec)) {
    throw new Error("MTEB spec must be an object");
  }
  const benchmark = typeof spec.benchmark === "string" ? spec.benchmark.trim() : "";
  if (benchmark.length === 0) {
    throw new Error(
      'MTEB spec requires an explicit benchmark name such as "MTEB(eng, v2)"; unpinned "mteb" numeric claims are refused',
    );
  }
  const versionRaw = spec.mtebVersion;
  if (isPlaceholderValue(versionRaw) || !/\d/u.test(String(versionRaw))) {
    throw new Error(
      `MTEB spec requires an explicit pinned mtebVersion (got ${JSON.stringify(versionRaw)}); ` +
        'unpinned "mteb" is refused because the task set changes across releases',
    );
  }
  if (isPlaceholderValue(spec.mtebRevision)) {
    throw new Error(
      `MTEB spec requires an explicit pinned mtebRevision (got ${JSON.stringify(spec.mtebRevision)}); ` +
        "unpinned code revisions are refused",
    );
  }
  if (!Array.isArray(spec.tasks) || spec.tasks.length === 0) {
    throw new Error(
      'MTEB spec requires a non-empty pinned tasks[] list; unpinned "mteb" is refused',
    );
  }
  const tasks: MtebTaskSpec[] = [];
  const seen = new Set<string>();
  spec.tasks.forEach((rawTask, index) => {
    const task = normalizeTaskSpec(rawTask, index);
    if (seen.has(task.name)) {
      throw new Error(`MTEB spec lists duplicate task ${task.name}`);
    }
    seen.add(task.name);
    tasks.push(task);
  });
  const aggregationRaw = spec.aggregation;
  if (
    aggregationRaw !== undefined &&
    aggregationRaw !== "macro_task_ndcg10"
  ) {
    throw new Error(
      `MTEB spec aggregation must be "macro_task_ndcg10" (got ${JSON.stringify(aggregationRaw)})`,
    );
  }
  let excludedTasks: MtebExcludedTask[] | undefined;
  if (spec.excludedTasks !== undefined) {
    if (!Array.isArray(spec.excludedTasks)) {
      throw new Error("MTEB spec excludedTasks must be an array when provided");
    }
    excludedTasks = spec.excludedTasks.map((rawExcluded, index) => {
      if (!isRecord(rawExcluded)) {
        throw new Error(`MTEB spec excludedTasks[${index}] must be an object`);
      }
      const name = typeof rawExcluded.name === "string" ? rawExcluded.name.trim() : "";
      const reason = typeof rawExcluded.reason === "string" ? rawExcluded.reason.trim() : "";
      if (name.length === 0 || reason.length === 0) {
        throw new Error(`MTEB spec excludedTasks[${index}] requires name and reason`);
      }
      return { name, reason };
    });
  }
  let licenseNotes: string[] | undefined;
  if (spec.licenseNotes !== undefined) {
    if (!Array.isArray(spec.licenseNotes)) {
      throw new Error("MTEB spec licenseNotes must be an array when provided");
    }
    licenseNotes = spec.licenseNotes.map((note, index) => {
      if (typeof note !== "string" || note.trim().length === 0) {
        throw new Error(`MTEB spec licenseNotes[${index}] must be a non-empty string`);
      }
      return note.trim();
    });
  }
  const normalized: MtebBenchmarkSpec = {
    benchmark,
    mtebVersion: String(versionRaw).trim(),
    mtebRevision: String(spec.mtebRevision).trim(),
    tasks,
    aggregation: "macro_task_ndcg10",
  };
  if (excludedTasks !== undefined) normalized.excludedTasks = excludedTasks;
  if (licenseNotes !== undefined) normalized.licenseNotes = licenseNotes;
  return normalized;
}

export function validateMtebBenchmarkSpec(spec: unknown): void {
  normalizeMtebBenchmarkSpec(spec);
}

/* ------------------------------------------------------------- data types */

export interface MtebDocument {
  id: string;
  text: string;
}

export interface MtebQuery {
  id: string;
  text: string;
  /** docId -> graded relevance gain (positive entries define the gold set). */
  relevance: Readonly<Record<string, number>>;
}

export interface MtebTaskSlice {
  taskName: string;
  documents: readonly MtebDocument[];
  queries: readonly MtebQuery[];
}

/* ---------------------------------------------------------------- metrics */

export interface MtebBootstrapSummary {
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export interface MtebRankingMetrics {
  ndcgAt10: number;
  recallAt10: number;
  mrrAt10: number;
}

export interface MtebQueryScore extends MtebRankingMetrics {
  taskName: string;
  queryId: string;
  rankedTop10: string[];
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function summarize(values: readonly number[], seed: number, resamples: number): MtebBootstrapSummary {
  const result = meanBootstrapCi95(values, { seed, resamples });
  return {
    n: result.n,
    mean: result.mean,
    ci95: result.ci95,
    lowSampleWarning: result.lowSampleWarning,
  };
}

/** Compute nDCG@10 / Recall@10 / MRR@10 for one query's ranking. */
export function scoreMtebRanking(
  query: MtebQuery,
  rankedIds: readonly string[],
  k = 10,
): MtebRankingMetrics {
  const relevance = new Map<string, number>();
  for (const [docId, gain] of Object.entries(query.relevance)) {
    if (typeof gain === "number" && Number.isFinite(gain) && gain > 0) {
      relevance.set(docId, gain);
    }
  }
  const goldSet = new Set(relevance.keys());
  const ranked = [...rankedIds];
  return {
    ndcgAt10: ndcgAtK(ranked, relevance, k),
    recallAt10: recallAtK(ranked, goldSet, k),
    mrrAt10: mrrAtK(ranked, goldSet, k),
  };
}

/* ------------------------------------------------------- dense-only helper */

export function cosineSimilarityDense(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`cosineSimilarityDense: dimension mismatch (${a.length} vs ${b.length})`);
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

function rankMtebByCosine(
  queryVector: Float32Array,
  documentIds: readonly string[],
  documentVectors: readonly Float32Array[],
  topK: number,
): string[] {
  if (documentIds.length !== documentVectors.length) {
    throw new Error(
      `rankMtebByCosine: ${documentIds.length} documents but ${documentVectors.length} vectors`,
    );
  }
  if (topK <= 0) return [];
  const scored: Array<{ id: string; score: number }> = [];
  for (let i = 0; i < documentIds.length; i += 1) {
    const id = documentIds[i];
    const vector = documentVectors[i];
    if (id === undefined || !vector) continue;
    scored.push({ id, score: cosineSimilarityDense(queryVector, vector) });
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  return scored.slice(0, topK).map((row) => row.id);
}

async function embedBatchForMteb(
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

async function embedQueryForMteb(
  embedder: Embedder,
  query: string,
): Promise<Float32Array> {
  if (typeof embedder.embedQuery === "function") return embedder.embedQuery(query);
  return embedder.embed(query);
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/* -------------------------------------------------------------- evaluation */

export interface MtebThroughputStats {
  embedTexts: number;
  documentTexts: number;
  queryTexts: number;
  embedMs: number;
  documentEmbedMs: number;
  queryEmbedMs: number;
  meanMsPerText: number;
  textsPerSecond: number;
  dim: number;
}

export interface MtebTaskScore {
  taskName: string;
  hfDataset: string;
  split: string;
  revision: string;
  license: string;
  nonCommercial: boolean;
  nQueries: number;
  nDocuments: number;
  ndcgAt10: MtebBootstrapSummary;
  recallAt10: MtebBootstrapSummary;
  mrrAt10: MtebBootstrapSummary;
  embedTexts: number;
  embedMs: number;
  textsPerSecond: number;
  contentSha256: string;
  splitHash: string;
}

export interface MtebEvaluationOptions {
  spec: MtebBenchmarkSpec;
  slices: readonly MtebTaskSlice[];
  embedder: Embedder;
  seed?: number;
  resamples?: number;
  topK?: number;
  batchSize?: number;
}

export interface MtebEvaluation {
  benchmark: string;
  mtebVersion: string;
  mtebRevision: string;
  taskList: string[];
  excludedTasks: MtebExcludedTask[];
  licenseNotes: string[];
  embedder: { id: string; dim: number };
  retrievalMode: "dense_cosine_embedder_only";
  tasks: MtebTaskScore[];
  datasets: DatasetReceipt[];
  macroNdcgAt10: number;
  macroNdcgAt10Ci95: [number, number];
  macroRecallAt10: number;
  macroMrrAt10: number;
  throughput: MtebThroughputStats;
  queryScores: MtebQueryScore[];
  totalQueries: number;
  totalDocuments: number;
  seed: number;
  resamples: number;
  topK: number;
  elapsedMs: number;
}

function datasetContentDigest(taskName: string, documents: readonly MtebDocument[]): string {
  return computeContentDigest({
    task: taskName,
    documents: documents
      .map((document) => ({ id: document.id, sha256: sha256Hex(document.text) }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
}

function datasetSplitDigest(
  task: MtebTaskSpec,
  queries: readonly MtebQuery[],
): string {
  return computeContentDigest({
    task: task.name,
    split: task.split,
    revision: task.revision,
    queries: queries
      .map((query) => ({
        id: query.id,
        relevance: Object.entries(query.relevance)
          .filter(([, gain]) => typeof gain === "number" && Number.isFinite(gain) && gain > 0)
          .map(([docId, gain]) => [docId, gain] as [string, number])
          .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)),
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
}

/**
 * Evaluate an `Embedder` independently with pure dense cosine retrieval over
 * the pinned MTEB task list. No lexical search, PPR or reranker is used.
 */
export async function evaluateMtebRetrieval(
  options: MtebEvaluationOptions,
): Promise<MtebEvaluation> {
  const spec = normalizeMtebBenchmarkSpec(options.spec);
  const embedder = options.embedder;
  if (!embedder || typeof embedder.embed !== "function") {
    throw new Error("MTEB evaluation requires an Embedder instance");
  }
  if (!Number.isInteger(embedder.dim) || embedder.dim <= 0) {
    throw new Error(`MTEB evaluation requires a positive integer embedder dim (got ${embedder.dim})`);
  }
  const seed = options.seed ?? DEFAULT_SEED;
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  const topK = Math.max(1, options.topK ?? 10);
  const batchSize = Math.max(1, options.batchSize ?? 32);

  const specByName = new Map<string, MtebTaskSpec>();
  for (const task of spec.tasks) specByName.set(task.name, task);
  const slicesByName = new Map<string, MtebTaskSlice>();
  for (const slice of options.slices) {
    if (!specByName.has(slice.taskName)) {
      throw new Error(
        `MTEB slice "${slice.taskName}" is not in the pinned task list ` +
          `[${spec.tasks.map((task) => task.name).join(", ")}]`,
      );
    }
    if (slicesByName.has(slice.taskName)) {
      throw new Error(`duplicate MTEB slice for task "${slice.taskName}"`);
    }
    slicesByName.set(slice.taskName, slice);
  }
  const missing = spec.tasks.filter((task) => !slicesByName.has(task.name));
  if (missing.length > 0) {
    throw new Error(
      `MTEB evaluation is missing slices for pinned tasks: ${missing.map((task) => task.name).join(", ")}`,
    );
  }

  const startedWall = nowMs();
  let totalEmbedTexts = 0;
  let totalDocumentTexts = 0;
  let totalQueryTexts = 0;
  let totalEmbedMs = 0;
  let totalDocumentEmbedMs = 0;
  let totalQueryEmbedMs = 0;

  const taskScores: MtebTaskScore[] = [];
  const queryScores: MtebQueryScore[] = [];
  const datasets: DatasetReceipt[] = [];
  const ndcgByTask = new Map<string, number[]>();

  for (const task of spec.tasks) {
    const slice = slicesByName.get(task.name);
    if (!slice) throw new Error(`missing MTEB slice for task ${task.name}`);
    if (slice.queries.length === 0) {
      throw new Error(`MTEB task ${task.name}: slice has no queries`);
    }
    const seenDocIds = new Set<string>();
    for (const document of slice.documents) {
      if (seenDocIds.has(document.id)) {
        throw new Error(`MTEB task ${task.name}: duplicate document id ${JSON.stringify(document.id)}`);
      }
      seenDocIds.add(document.id);
    }
    const seenQueryIds = new Set<string>();
    for (const query of slice.queries) {
      if (seenQueryIds.has(query.id)) {
        throw new Error(`MTEB task ${task.name}: duplicate query id ${JSON.stringify(query.id)}`);
      }
      seenQueryIds.add(query.id);
    }

    // Embed documents once (batched), timing throughput.
    const documentVectors: Float32Array[] = [];
    let taskEmbedMs = 0;
    let taskEmbedTexts = 0;
    const documentEmbedStart = nowMs();
    for (let offset = 0; offset < slice.documents.length; offset += batchSize) {
      const chunk = slice.documents.slice(offset, offset + batchSize);
      const vectors = await embedBatchForMteb(
        embedder,
        chunk.map((document) => document.text),
      );
      for (const vector of vectors) {
        if (vector.length !== embedder.dim) {
          throw new Error(
            `embedder ${embedder.id} returned dim ${vector.length}, expected dim ${embedder.dim}`,
          );
        }
        documentVectors.push(vector);
      }
      taskEmbedTexts += chunk.length;
    }
    const documentEmbedMs = nowMs() - documentEmbedStart;

    // Embed queries, timing throughput.
    const queryVectors: Float32Array[] = [];
    const queryEmbedStart = nowMs();
    for (const query of slice.queries) {
      const vector = await embedQueryForMteb(embedder, query.text);
      if (vector.length !== embedder.dim) {
        throw new Error(
          `embedder ${embedder.id} returned query dim ${vector.length}, expected dim ${embedder.dim}`,
        );
      }
      queryVectors.push(vector);
      taskEmbedTexts += 1;
    }
    const queryEmbedMs = nowMs() - queryEmbedStart;
    taskEmbedMs = documentEmbedMs + queryEmbedMs;

    totalEmbedTexts += taskEmbedTexts;
    totalDocumentTexts += slice.documents.length;
    totalQueryTexts += slice.queries.length;
    totalEmbedMs += taskEmbedMs;
    totalDocumentEmbedMs += documentEmbedMs;
    totalQueryEmbedMs += queryEmbedMs;

    // Pure dense cosine retrieval + per-query retrieval metrics.
    const documentIds = slice.documents.map((document) => document.id);
    const scoresForTask: MtebQueryScore[] = [];
    for (let qi = 0; qi < slice.queries.length; qi += 1) {
      const query = slice.queries[qi];
      const queryVector = queryVectors[qi];
      if (!query || !queryVector) throw new Error(`MTEB task ${task.name}: missing query vector`);
      const rankedIds = rankMtebByCosine(
        queryVector,
        documentIds,
        documentVectors,
        topK,
      );
      const metrics = scoreMtebRanking(query, rankedIds, topK);
      const row: MtebQueryScore = {
        taskName: task.name,
        queryId: query.id,
        ndcgAt10: metrics.ndcgAt10,
        recallAt10: metrics.recallAt10,
        mrrAt10: metrics.mrrAt10,
        rankedTop10: rankedIds.slice(0, topK),
      };
      scoresForTask.push(row);
      queryScores.push(row);
    }

    const ndcgValues = scoresForTask.map((score) => score.ndcgAt10);
    const recallValues = scoresForTask.map((score) => score.recallAt10);
    const mrrValues = scoresForTask.map((score) => score.mrrAt10);
    const ndcg = summarize(ndcgValues, seed, resamples);
    const recall = summarize(recallValues, seed, resamples);
    const mrr = summarize(mrrValues, seed, resamples);
    ndcgByTask.set(task.name, ndcgValues);

    const contentSha256 = datasetContentDigest(task.name, slice.documents);
    const splitHash = datasetSplitDigest(task, slice.queries);
    const taskEmbedMsSafe = Math.max(taskEmbedMs, 0.000001);
    const taskTextsPerSecond =
      taskEmbedTexts > 0
        ? Number((taskEmbedTexts / (taskEmbedMsSafe / 1000)).toFixed(3))
        : 0;

    const receipt: DatasetReceipt = {
      id: `mteb_${task.name}`,
      origin: "external",
      upstreamRef: `https://huggingface.co/datasets/${task.hfDataset}`,
      license: task.license,
      accessStatus: task.nonCommercial
        ? "public_huggingface_noncommercial"
        : "public_huggingface_pinned",
      contentSha256,
      splitHash,
      splitRule:
        `MTEB ${spec.mtebVersion} (${spec.mtebRevision}); benchmark=${spec.benchmark}; ` +
        `task=${task.name}; split=${task.split}; datasetRevision=${task.revision}; ` +
        `retrieval=dense_cosine_embedder_only`,
      nDocuments: slice.documents.length,
      nQueries: slice.queries.length,
    };
    datasets.push(receipt);

    taskScores.push({
      taskName: task.name,
      hfDataset: task.hfDataset,
      split: task.split,
      revision: task.revision,
      license: task.license,
      nonCommercial: task.nonCommercial === true,
      nQueries: ndcg.n,
      nDocuments: slice.documents.length,
      ndcgAt10: ndcg,
      recallAt10: recall,
      mrrAt10: mrr,
      embedTexts: taskEmbedTexts,
      embedMs: Number(taskEmbedMs.toFixed(6)),
      textsPerSecond: taskTextsPerSecond,
      contentSha256,
      splitHash,
    });
  }

  // Equal-weight macro average across the pinned task list.
  const compositeInput: Record<string, { weight: number; scores: readonly number[] }> = {};
  for (const task of spec.tasks) {
    compositeInput[task.name] = {
      weight: 1,
      scores: ndcgByTask.get(task.name) ?? [],
    };
  }
  const composite = compositeBootstrapCi95(compositeInput, { seed, resamples });
  let macroRecall = 0;
  let macroMrr = 0;
  for (const taskScore of taskScores) {
    macroRecall += taskScore.recallAt10.mean;
    macroMrr += taskScore.mrrAt10.mean;
  }
  const taskCount = taskScores.length > 0 ? taskScores.length : 1;
  const totalQueries = queryScores.length;
  const totalDocuments = taskScores.reduce((total, task) => total + task.nDocuments, 0);
  const embedMs = Number(totalEmbedMs.toFixed(6));
  const documentEmbedMs = Number(totalDocumentEmbedMs.toFixed(6));
  const queryEmbedMs = Number(totalQueryEmbedMs.toFixed(6));
  const safeEmbedMs = Math.max(embedMs, 0.000001);
  const throughput: MtebThroughputStats = {
    embedTexts: totalEmbedTexts,
    documentTexts: totalDocumentTexts,
    queryTexts: totalQueryTexts,
    embedMs,
    documentEmbedMs,
    queryEmbedMs,
    meanMsPerText:
      totalEmbedTexts > 0 ? Number((embedMs / totalEmbedTexts).toFixed(6)) : 0,
    textsPerSecond:
      totalEmbedTexts > 0
        ? Number((totalEmbedTexts / (safeEmbedMs / 1000)).toFixed(3))
        : 0,
    dim: embedder.dim,
  };
  const elapsedMs = Number((nowMs() - startedWall).toFixed(3));

  return {
    benchmark: spec.benchmark,
    mtebVersion: spec.mtebVersion,
    mtebRevision: spec.mtebRevision,
    taskList: spec.tasks.map((task) => task.name),
    excludedTasks: spec.excludedTasks ? spec.excludedTasks.map((task) => ({ ...task })) : [],
    licenseNotes: spec.licenseNotes ? [...spec.licenseNotes] : [],
    embedder: { id: embedder.id, dim: embedder.dim },
    retrievalMode: "dense_cosine_embedder_only",
    tasks: taskScores,
    datasets,
    macroNdcgAt10: composite.composite,
    macroNdcgAt10Ci95: composite.ci95,
    macroRecallAt10: round6(macroRecall / taskCount),
    macroMrrAt10: round6(macroMrr / taskCount),
    throughput,
    queryScores,
    totalQueries,
    totalDocuments,
    seed,
    resamples,
    topK,
    elapsedMs,
  };
}

/* ---------------------------------------------------------------- manifest */

export function defaultMtebEnvironment(): RunEnvironmentReceipt {
  const runtime =
    typeof Bun !== "undefined"
      ? `bun ${Bun.version}`
      : `node ${process.version}`;
  return {
    runtime,
    os: process.platform,
    arch: process.arch,
    cpuCount: Math.max(1, cpus().length),
    totalMemoryMb: Math.max(0, Math.round(totalmem() / (1024 * 1024))),
  };
}

export interface MtebRunMetadata {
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
  embedderRevision?: string;
  models?: Partial<BenchmarkModelsInput>;
  allowHistoricalTimestamp?: boolean;
}

export interface BuildMtebManifestOptions {
  evaluation: MtebEvaluation;
  metadata: MtebRunMetadata;
}

function modelReceipt(model: string, revision?: string): ModelRoleReceipt {
  const receipt: ModelRoleReceipt = { model };
  if (revision !== undefined && revision.trim().length > 0) {
    receipt.revision = revision.trim();
  }
  return receipt;
}

function buildMtebModels(
  evaluation: MtebEvaluation,
  metadata: MtebRunMetadata,
): BenchmarkModelsInput {
  const models: BenchmarkModelsInput = {
    embedder: modelReceipt(evaluation.embedder.id, metadata.embedderRevision),
    embedderDim: evaluation.embedder.dim,
    reranker: "none (embedder-only dense cosine)",
    ingestModel: "not_used",
    decomposerModel: "not_used",
    readerModel: "not_used",
    judgeModel: "not_used",
  };
  if (!metadata.models) return models;
  return { ...models, ...metadata.models };
}

function buildMtebSuites(evaluation: MtebEvaluation): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  for (const task of evaluation.tasks) {
    suites.push({
      id: `mteb_${task.taskName}`,
      origin: "external",
      n: task.ndcgAt10.n,
      primaryMetric: "nDCG@10",
      score: task.ndcgAt10.mean,
      ci95: task.ndcgAt10.ci95,
      lowSampleWarning: task.ndcgAt10.lowSampleWarning,
      status: "complete",
    });
  }
  suites.push({
    id: "mteb_macro_ndcg10",
    origin: "external",
    n: evaluation.totalQueries,
    primaryMetric: "nDCG@10 (equal-weight macro average across pinned MTEB task list)",
    score: evaluation.macroNdcgAt10,
    ci95: evaluation.macroNdcgAt10Ci95,
    lowSampleWarning: evaluation.totalQueries < LOW_SAMPLE_N_THRESHOLD,
    status: "complete",
  });
  return suites;
}

/**
 * Emit a verified `cortex/benchmark-manifest@1` for an MTEB embedder-only
 * evaluation. Throws when offline manifest verification reports any error.
 */
export function buildMtebManifest(
  options: BuildMtebManifestOptions,
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  const accounting: RunAccountingReceipt = {
    wallMs: evaluation.elapsedMs,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: evaluation.elapsedMs,
    embedTexts: evaluation.throughput.embedTexts,
    rerankCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
    ...(metadata.accounting ?? {}),
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    benchmark: evaluation.benchmark,
    mtebVersion: evaluation.mtebVersion,
    mtebRevision: evaluation.mtebRevision,
    taskList: evaluation.taskList.join(","),
    taskCount: evaluation.tasks.length,
    retrievalMode: evaluation.retrievalMode,
    denseOnly: true,
    embedder: evaluation.embedder.id,
    embedderDim: evaluation.embedder.dim,
    topK: evaluation.topK,
    textsPerSecond: evaluation.throughput.textsPerSecond,
    embedMs: evaluation.throughput.embedMs,
    meanMsPerText: evaluation.throughput.meanMsPerText,
    rerankCalls: 0,
    llmCalls: 0,
    ...(metadata.flags ?? {}),
  };
  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets: evaluation.datasets,
    models: buildMtebModels(evaluation, metadata),
    flags,
    environment: metadata.environment ?? defaultMtebEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.seed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting,
    suites: buildMtebSuites(evaluation),
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `MTEB manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}
