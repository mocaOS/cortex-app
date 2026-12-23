#!/usr/bin/env bun
/**
 * Full official BEIR adapter for Cortex's Wave 48 external benchmark campaign.
 *
 * Contract: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * What this module implements:
 *   - The complete official 18-dataset BEIR zero-shot registry (14 public
 *     direct-download datasets + 4 access-restricted datasets, tracked
 *     explicitly so nothing is silently omitted). MS MARCO dev is excluded
 *     from the 18-dataset zero-shot macro average and is recorded separately.
 *   - CQADupStack's 12 subforums, each evaluated independently and averaged
 *     equally into ONE CQADupStack score before the BEIR macro average.
 *   - The standard BEIR loader (`corpus.jsonl`, `queries.jsonl`,
 *     `qrels/test.tsv`) that evaluates EVERY judged test query over the ENTIRE
 *     corpus (no hard-negative slicing: SciFact is all 300 judged test queries
 *     over all 5,183 abstracts).
 *   - Official `trec_eval` / BEIR `EvaluateRetrieval` compatible metrics:
 *     `ndcg_cut.10`, `Recall@10`, `Recall@100`, `MRR@10`, `MAP@100`, a
 *     per-query score map, and seeded paired bootstrap 95% CIs
 *     (`seed=42`, `resamples=2000`).
 *   - Fair baseline arms on the exact same dataset: standalone Okapi BM25
 *     (`k1=1.2`, `b=0.75`), Cortex Tier A (keyless), and Tier B/C/D
 *     (graph-only / full) through injectable embedder / reranker / enricher /
 *     decomposer factories. Live CLI runs resolve configured roles from the
 *     existing CORTEX_* role variables (zero new environment variables).
 *   - A verified `cortex/benchmark-manifest@1` built with
 *     `buildBenchmarkManifest()` from the credibility manifest module, plus
 *     paired arm comparisons (`wins`/`losses`/`ties`, exact two-sided sign-test
 *     `p`, paired bootstrap 95% CI, and must-fail-loudly query-set matching).
 *
 * nDCG formula verification (important):
 *   Official `pytrec_eval` wraps NIST trec_eval, and NIST trec_eval's
 *   `m_ndcg_cut.c` computes `ndcg_cut.k` with **linear qrels gain**:
 *       DCG@k = sum_{i=1..k} rel_i / log2(i + 1)
 *   BEIR's `EvaluateRetrieval.evaluate()` calls
 *   `pytrec_eval.RelevanceEvaluator(..., {"ndcg_cut." + k, ...})`, so the
 *   official BEIR `NDCG@10` is linear-gain too. For binary relevance (SciFact
 *   qrels are 0/1) linear and exponential gains are identical because
 *   `rel == 2^rel - 1 == 1`. The common graded nDCG definition
 *   `(2^rel - 1) / log2(rank + 1)` is also computed and exported as
 *   `ndcg_cut_10_exponential` / `ndcgCut(... gainMode "exponential")`; the
 *   default `ndcg_cut_10` matches official trec_eval/BEIR.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { arch as osArch, cpus, homedir, platform, release, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  DeterministicMultilingualEmbedder,
  HttpOpenAIEmbedder,
  HttpQueryDecomposer,
  HttpReranker,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
  type QueryDecomposer,
  type Reranker,
} from "@mocaos/cortex-core";
import {
  GraphEnrichmentWorker,
  OpenAICompatibleCompilerClient,
} from "@mocaos/cortex-worker";

import {
  BENCHMARK_MANIFEST_SCHEMA,
  computeContentDigest,
  verifyBenchmarkManifest,
  buildBenchmarkManifest,
  type BenchmarkFlagValue,
  type BenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkProfile,
  type BenchmarkRunStatus,
  type DatasetReceipt,
  type ModelRoleInput,
  type RunAccountingReceipt,
  type RunEnvironmentReceipt,
  type SuiteResultReceipt,
  type VerifyBenchmarkManifestResult,
} from "../../credibility/src/manifest.ts";

/* ------------------------------------------------------------------------- */
/* Metadata: official 18-dataset BEIR zero-shot registry                    */
/* ------------------------------------------------------------------------- */

export type BeirSplit = "train" | "dev" | "test";
export type BeirAccessStatus = "public" | "access_restricted";

export const CQADUPSTACK_SUBFORUMS = [
  "android",
  "english",
  "gaming",
  "gis",
  "mathematica",
  "physics",
  "programmers",
  "stats",
  "tex",
  "unix",
  "webmasters",
  "wordpress",
] as const;

export type CqadupstackSubforum = (typeof CQADUPSTACK_SUBFORUMS)[number];

export const BEIR_DATASET_BASE_URL =
  "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets";

export const BEIR_REPRODUCTION_DOC_BASE =
  "https://github.com/beir-cellar/beir/blob/main/examples/dataset";

/**
 * The official 18 zero-shot BEIR datasets used for the BEIR paper's macro
 * average. MS MARCO dev is NOT one of these 18 (see
 * `BEIR_MS_MARCO_DEV` / `BEIR_MS_MARCO_EXCLUSION_NOTE` below).
 */
export const BEIR_DATASET_IDS = [
  "trec-covid",
  "nfcorpus",
  "bioasq",
  "nq",
  "hotpotqa",
  "fiqa",
  "signal1m",
  "trec-news",
  "robust04",
  "arguana",
  "webis-touche2020",
  "cqadupstack",
  "quora",
  "dbpedia-entity",
  "scidocs",
  "fever",
  "climate-fever",
  "scifact",
] as const;

export type BeirDatasetId = (typeof BEIR_DATASET_IDS)[number];

export interface BeirDatasetMetadata {
  id: BeirDatasetId;
  name: string;
  accessStatus: BeirAccessStatus;
  isPublic: boolean;
  /** Official UKP TU Darmstadt ZIP URL for public datasets; null otherwise. */
  url: string | null;
  /** Official BEIR README MD5 for the ZIP; null for access-restricted data. */
  md5: string | null;
  /** Official upstream dataset homepage. */
  homepage: string;
  /** How to reproduce an access-restricted dataset (never omitted). */
  reproductionUrl?: string;
  /** License metadata recorded for the manifest/receipt. */
  license: string;
  licenseNotes: string;
  /** Official splits exposed by the BEIR conversion. */
  splits: readonly BeirSplit[];
  /** Official judged query count (BEIR benchmark table / SciFact 300). */
  nQueries: number;
  /** Official corpus document count (BEIR benchmark table / SciFact 5,183). */
  nDocuments: number;
  /** How this dataset enters the BEIR macro average. */
  aggregation: "single_dataset" | "cqadupstack_12_subforum_macro";
  /** Present for CQADupStack: its 12 equally-weighted subforums. */
  subforums?: readonly CqadupstackSubforum[];
  /** Every entry is part of the 18-dataset zero-shot macro average. */
  includedInZeroShotMacroAverage: true;
  notes?: string;
}

const PUBLIC_LICENSE = "cc-by-sa-4.0";
const PUBLIC_LICENSE_NOTES =
  "BEIR public distribution license (BeIR Hugging Face dataset card); upstream dataset terms may additionally apply.";
const RESTRICTED_LICENSE = "restricted-upstream";
const RESTRICTED_LICENSE_NOTES =
  "Access-restricted upstream corpus; obtain via the official reproduction instructions. BEIR does not redistribute the corpus ZIP.";

export const BEIR_DATASETS: Readonly<Record<BeirDatasetId, BeirDatasetMetadata>> = {
  "trec-covid": {
    id: "trec-covid",
    name: "TREC-COVID",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/trec-covid.zip`,
    md5: "ce62140cb23feb9becf6270d0d1fe6d1",
    homepage: "https://ir.nist.gov/covidSubmit/index.html",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 50,
    nDocuments: 171_332,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  nfcorpus: {
    id: "nfcorpus",
    name: "NFCorpus",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/nfcorpus.zip`,
    md5: "a89dba18a62ef92f7d323ec890a0d38d",
    homepage: "https://www.cl.uni-heidelberg.de/statnlpgroup/nfcorpus/",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["train", "dev", "test"],
    nQueries: 323,
    nDocuments: 3_633,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  bioasq: {
    id: "bioasq",
    name: "BioASQ",
    accessStatus: "access_restricted",
    isPublic: false,
    url: null,
    md5: null,
    homepage: "http://bioasq.org",
    reproductionUrl: `${BEIR_REPRODUCTION_DOC_BASE}#2-bioasq`,
    license: RESTRICTED_LICENSE,
    licenseNotes: RESTRICTED_LICENSE_NOTES,
    splits: ["train", "test"],
    nQueries: 500,
    nDocuments: 14_914_602,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
    notes: "Access-restricted in the official BEIR distribution.",
  },
  nq: {
    id: "nq",
    name: "Natural Questions",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/nq.zip`,
    md5: "d4d3d2e48787a744b6f6e691ff534307",
    homepage: "https://ai.google.com/research/NaturalQuestions",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["train", "test"],
    nQueries: 3_452,
    nDocuments: 2_681_468,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  hotpotqa: {
    id: "hotpotqa",
    name: "HotpotQA",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/hotpotqa.zip`,
    md5: "f412724f78b0d91183a0e86805e16114",
    homepage: "https://hotpotqa.github.io",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["train", "dev", "test"],
    nQueries: 7_405,
    nDocuments: 5_233_329,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  fiqa: {
    id: "fiqa",
    name: "FiQA-2018",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/fiqa.zip`,
    md5: "17918ed23cd04fb15047f73e6c3bd9d9",
    homepage: "https://sites.google.com/view/fiqa/",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["train", "dev", "test"],
    nQueries: 648,
    nDocuments: 57_638,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  signal1m: {
    id: "signal1m",
    name: "Signal-1M (RT)",
    accessStatus: "access_restricted",
    isPublic: false,
    url: null,
    md5: null,
    homepage: "https://research.signal-ai.com/datasets/signal1m-tweetir.html",
    reproductionUrl: `${BEIR_REPRODUCTION_DOC_BASE}#4-signal-1m`,
    license: RESTRICTED_LICENSE,
    licenseNotes: RESTRICTED_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 97,
    nDocuments: 2_866_180,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
    notes: "Access-restricted in the official BEIR distribution.",
  },
  "trec-news": {
    id: "trec-news",
    name: "TREC-NEWS",
    accessStatus: "access_restricted",
    isPublic: false,
    url: null,
    md5: null,
    homepage: "https://trec.nist.gov/data/news2019.html",
    reproductionUrl: `${BEIR_REPRODUCTION_DOC_BASE}#1-trec-news`,
    license: RESTRICTED_LICENSE,
    licenseNotes: RESTRICTED_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 57,
    nDocuments: 594_977,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
    notes: "Access-restricted in the official BEIR distribution.",
  },
  robust04: {
    id: "robust04",
    name: "Robust04",
    accessStatus: "access_restricted",
    isPublic: false,
    url: null,
    md5: null,
    homepage: "https://trec.nist.gov/data/robust/04.guidelines.html",
    reproductionUrl: `${BEIR_REPRODUCTION_DOC_BASE}#3-robust04`,
    license: RESTRICTED_LICENSE,
    licenseNotes: RESTRICTED_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 249,
    nDocuments: 528_155,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
    notes: "Access-restricted in the official BEIR distribution.",
  },
  arguana: {
    id: "arguana",
    name: "ArguAna",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/arguana.zip`,
    md5: "8ad3e3c2a5867cdced806d6503f29b99",
    homepage: "http://argumentation.bplaced.net/arguana/data",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 1_406,
    nDocuments: 8_674,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  "webis-touche2020": {
    id: "webis-touche2020",
    name: "Touche-2020",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/webis-touche2020.zip`,
    md5: "46f650ba5a527fc69e0a6521c5a23563",
    homepage: "https://webis.de/events/touche-20/shared-task-1.html",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 49,
    nDocuments: 382_545,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  cqadupstack: {
    id: "cqadupstack",
    name: "CQADupStack",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/cqadupstack.zip`,
    md5: "4e41456d7df8ee7760a7f866133bda78",
    homepage: "http://nlp.cis.unimelb.edu.au/resources/cqadupstack/",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 13_145,
    nDocuments: 457_199,
    aggregation: "cqadupstack_12_subforum_macro",
    subforums: CQADUPSTACK_SUBFORUMS,
    includedInZeroShotMacroAverage: true,
    notes:
      "Evaluated across 12 subforums; each subforum score is averaged equally into ONE CQADupStack score before macro-averaging across BEIR.",
  },
  quora: {
    id: "quora",
    name: "Quora",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/quora.zip`,
    md5: "18fb154900ba42a600f84b839c173167",
    homepage: "https://www.quora.com/q/quoradata/First-Quora-Dataset-Release-Question-Pairs",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["dev", "test"],
    nQueries: 10_000,
    nDocuments: 522_931,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  "dbpedia-entity": {
    id: "dbpedia-entity",
    name: "DBpedia-Entity",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/dbpedia-entity.zip`,
    md5: "c2a39eb420a3164af735795df012ac2c",
    homepage: "https://github.com/iai-group/DBpedia-Entity/",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["dev", "test"],
    nQueries: 400,
    nDocuments: 4_635_922,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  scidocs: {
    id: "scidocs",
    name: "SCIDOCS",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/scidocs.zip`,
    md5: "38121350fc3a4d2f48850f6aff52e4a9",
    homepage: "https://allenai.org/data/scidocs",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 1_000,
    nDocuments: 25_657,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  fever: {
    id: "fever",
    name: "FEVER",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/fever.zip`,
    md5: "5a818580227bfb4b35bb6fa46d9b6c03",
    homepage: "http://fever.ai",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["train", "dev", "test"],
    nQueries: 6_666,
    nDocuments: 5_416_568,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  "climate-fever": {
    id: "climate-fever",
    name: "Climate-FEVER",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/climate-fever.zip`,
    md5: "8b66f0a9126c521bae2bde127b4dc99d",
    homepage: "http://climatefever.ai",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["test"],
    nQueries: 1_535,
    nDocuments: 5_416_593,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
  },
  scifact: {
    id: "scifact",
    name: "SciFact",
    accessStatus: "public",
    isPublic: true,
    url: `${BEIR_DATASET_BASE_URL}/scifact.zip`,
    md5: "5f7d1de60b170fc8027bb7898e2efca1",
    homepage: "https://github.com/allenai/scifact",
    license: PUBLIC_LICENSE,
    licenseNotes: PUBLIC_LICENSE_NOTES,
    splits: ["train", "test"],
    nQueries: 300,
    nDocuments: 5_183,
    aggregation: "single_dataset",
    includedInZeroShotMacroAverage: true,
    notes:
      "Official test protocol: all 300 judged test queries over the entire 5,183-abstract corpus; zero hard-negative slicing.",
  },
} as const;

export const BEIR_DATASET_COUNT = BEIR_DATASET_IDS.length;
export const BEIR_PUBLIC_DATASET_COUNT = 14;
export const BEIR_ACCESS_RESTRICTED_DATASET_COUNT = 4;

export function isBeirDatasetId(value: string): value is BeirDatasetId {
  return (BEIR_DATASET_IDS as readonly string[]).includes(value);
}

export function getBeirDatasetMetadata(
  datasetId: string,
): BeirDatasetMetadata | null {
  return isBeirDatasetId(datasetId) ? BEIR_DATASETS[datasetId] : null;
}

export function listBeirPublicDatasets(): BeirDatasetMetadata[] {
  return BEIR_DATASET_IDS.map((id) => BEIR_DATASETS[id]).filter(
    (entry) => entry.accessStatus === "public",
  );
}

export function listBeirAccessRestrictedDatasets(): BeirDatasetMetadata[] {
  return BEIR_DATASET_IDS.map((id) => BEIR_DATASETS[id]).filter(
    (entry) => entry.accessStatus === "access_restricted",
  );
}

export interface BeirMacroAverageResult {
  /** Arithmetic mean over the provided zero-shot dataset scores. */
  mean: number;
  n: number;
  datasetIds: BeirDatasetId[];
  missingPublic: BeirDatasetId[];
  missingAccessRestricted: BeirDatasetId[];
}

/**
 * Macro-average BEIR dataset scores (each dataset counts once). CQADupStack
 * must already be ONE equal-subforum-average score, so it enters this macro
 * average once, never 12 times. Unknown ids and non-finite scores fail loudly;
 * missing public and access-restricted datasets are reported explicitly.
 */
export function computeBeirMacroAverage(
  datasetScores: Readonly<Record<string, number>> | ReadonlyMap<string, number>,
): BeirMacroAverageResult {
  const entries =
    datasetScores instanceof Map
      ? [...datasetScores.entries()]
      : Object.entries(datasetScores as Readonly<Record<string, number>>);
  const normalized = new Map<BeirDatasetId, number>();
  for (const [id, raw] of entries) {
    if (!isBeirDatasetId(id)) {
      throw new Error(`unknown BEIR dataset id "${id}" in macro average`);
    }
    const score = Number(raw);
    if (!Number.isFinite(score)) {
      throw new Error(`non-finite score for BEIR dataset "${id}"`);
    }
    normalized.set(id, score);
  }
  const datasetIds = [...normalized.keys()].sort(compareStrings);
  const missingPublic = BEIR_DATASET_IDS.filter(
    (id) =>
      BEIR_DATASETS[id].accessStatus === "public" && !normalized.has(id),
  );
  const missingAccessRestricted = BEIR_DATASET_IDS.filter(
    (id) =>
      BEIR_DATASETS[id].accessStatus === "access_restricted" &&
      !normalized.has(id),
  );
  let sum = 0;
  for (const score of normalized.values()) sum += score;
  return {
    mean: datasetIds.length === 0 ? 0 : sum / datasetIds.length,
    n: datasetIds.length,
    datasetIds,
    missingPublic,
    missingAccessRestricted,
  };
}

/**
 * MS MARCO is in the BEIR download table but is EXCLUDED from the official
 * 18-dataset zero-shot macro average (it is a training/dev source domain for
 * many retrieval models, not one of the 18 zero-shot BEIR benchmarks).
 */
export const BEIR_MS_MARCO_EXCLUSION_NOTE =
  "MS MARCO dev is excluded from the official 18-dataset BEIR zero-shot macro average; BEIR_DATASETS contains exactly the 18 zero-shot datasets (14 public + 4 access-restricted).";

export const BEIR_MS_MARCO_DEV = {
  id: "msmarco",
  name: "MS MARCO",
  accessStatus: "public",
  url: `${BEIR_DATASET_BASE_URL}/msmarco.zip`,
  md5: "444067daf65d982533ea17ebd59501e4",
  homepage: "https://microsoft.github.io/msmarco/",
  license: PUBLIC_LICENSE,
  licenseNotes: PUBLIC_LICENSE_NOTES,
  splits: ["train", "dev", "test"] as readonly BeirSplit[],
  nQueries: 6_980,
  nDocuments: 8_841_823,
  excludedFromZeroShotMacroAverage: true,
  exclusionNote: BEIR_MS_MARCO_EXCLUSION_NOTE,
} as const;

/* ------------------------------------------------------------------------- */
/* Standard BEIR loader                                                      */
/* ------------------------------------------------------------------------- */

export interface BeirCorpusDocument {
  id: string;
  title: string;
  text: string;
}

export interface BeirQuery {
  id: string;
  text: string;
}

export interface BeirQrel {
  queryId: string;
  docId: string;
  relevance: number;
}

export interface BeirDatasetUnit {
  id: string;
  /** True for one of the 12 CQADupStack subforums. */
  isCqadupstackSubforum: boolean;
  corpus: BeirCorpusDocument[];
  queries: BeirQuery[];
  qrels: BeirQrel[];
  /** Sorted query ids that have both a query text and at least one qrel row. */
  judgedQueryIds: string[];
  nDocuments: number;
  /** Number of judged queries evaluated (queries present in qrels). */
  nQueries: number;
  nQueryRows: number;
  nQrels: number;
  contentSha256: string;
}

export interface LoadedBeirDataset {
  datasetId: string;
  datasetDir: string;
  split: BeirSplit;
  isCqadupstack: boolean;
  /** One unit for a normal dataset; 12 units (one per subforum) for CQADupStack. */
  units: BeirDatasetUnit[];
  /** Flattened views (single dataset: exact unit arrays; CQADupStack: concatenation of all subforums). */
  corpus: BeirCorpusDocument[];
  queries: BeirQuery[];
  qrels: BeirQrel[];
  judgedQueryIds: string[];
  nDocuments: number;
  nQueries: number;
  nQueryRows: number;
  nQrels: number;
  /** SHA-256 over canonical sorted corpus + queries + qrels. */
  contentSha256: string;
  /** SHA-256 over the canonical sorted judged query set(s). */
  splitHash: string;
  metadata: BeirDatasetMetadata | null;
}

export interface LoadBeirDatasetOptions {
  datasetId?: string;
  split?: BeirSplit;
  /** Require all 12 CQADupStack subforums (default true for official protocol). */
  requireAllCqadupstackSubforums?: boolean;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIdsNatural(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb || compareStrings(a, b);
  return compareStrings(a, b);
}

interface RawJsonlRow {
  _id?: unknown;
  id?: unknown;
  title?: unknown;
  text?: unknown;
}

function rowId(row: RawJsonlRow, path: string, lineNumber: number): string {
  const raw = row._id ?? row.id;
  if (typeof raw === "string" && raw.length > 0) return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  throw new Error(`${path}:${lineNumber}: missing string _id`);
}

export async function readBeirJsonl<T = RawJsonlRow>(path: string): Promise<T[]> {
  const text = await readFile(path, "utf8");
  const rows: T[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed.length === 0) continue;
    try {
      rows.push(JSON.parse(trimmed) as T);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${path}:${index + 1}: invalid JSONL row (${reason})`);
    }
  }
  return rows;
}

function parseCorpusRows(rawRows: RawJsonlRow[], path: string): BeirCorpusDocument[] {
  return rawRows.map((row, index) => ({
    id: rowId(row, path, index + 1),
    title: typeof row.title === "string" ? row.title : "",
    text: typeof row.text === "string" ? row.text : "",
  }));
}

function parseQueryRows(rawRows: RawJsonlRow[], path: string): BeirQuery[] {
  const queries: BeirQuery[] = [];
  const seen = new Set<string>();
  rawRows.forEach((row, index) => {
    const id = rowId(row, path, index + 1);
    const text = typeof row.text === "string" ? row.text : "";
    if (seen.has(id)) return;
    seen.add(id);
    queries.push({ id, text });
  });
  return queries;
}

/**
 * Parse a BEIR qrels TSV file (`query-id\tcorpus-id\tscore`, optional header,
 * whitespace fallback) into normalized qrel rows.
 */
export function parseBeirQrels(
  text: string,
  sourceLabel = "<qrels>",
): BeirQrel[] {
  const qrels: BeirQrel[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("query-id") ||
      lower.startsWith("query_id") ||
      (lower.startsWith("qid") && lower.includes("doc"))
    ) {
      continue;
    }
    const parts = trimmed.includes("\t")
      ? trimmed.split("\t")
      : trimmed.split(/\s+/u);
    if (parts.length < 3) {
      throw new Error(
        `${sourceLabel}:${index + 1}: qrels row needs 3 columns (query-id, corpus-id, score)`,
      );
    }
    const queryId = (parts[0] ?? "").trim();
    const docId = (parts[1] ?? "").trim();
    const relevance = Number((parts[2] ?? "").trim());
    if (queryId.length === 0 || docId.length === 0) {
      throw new Error(`${sourceLabel}:${index + 1}: empty query-id or corpus-id`);
    }
    if (!Number.isFinite(relevance)) {
      throw new Error(
        `${sourceLabel}:${index + 1}: non-numeric relevance ${JSON.stringify(parts[2])}`,
      );
    }
    qrels.push({ queryId, docId, relevance });
  }
  return qrels;
}

export function computeBeirUnitContentDigest(
  unit: Pick<BeirDatasetUnit, "id" | "corpus" | "queries" | "qrels">,
): string {
  const corpus = [...unit.corpus]
    .map((doc) => ({ id: doc.id, title: doc.title, text: doc.text }))
    .sort((left, right) => compareStrings(left.id, right.id));
  const queries = [...unit.queries]
    .map((query) => ({ id: query.id, text: query.text }))
    .sort((left, right) => compareStrings(left.id, right.id));
  const qrels = [...unit.qrels]
    .map((qrel) => ({
      queryId: qrel.queryId,
      docId: qrel.docId,
      relevance: qrel.relevance,
    }))
    .sort(
      (left, right) =>
        compareStrings(left.queryId, right.queryId) ||
        compareStrings(left.docId, right.docId) ||
        left.relevance - right.relevance,
    );
  return computeContentDigest({ id: unit.id, corpus, queries, qrels });
}

export function computeBeirContentDigest(
  units: readonly Pick<BeirDatasetUnit, "id" | "corpus" | "queries" | "qrels">[],
  datasetId: string,
  split: BeirSplit,
): string {
  const canonicalUnits = [...units]
    .map((unit) => ({
      id: unit.id,
      corpus: [...unit.corpus]
        .map((doc) => ({ id: doc.id, title: doc.title, text: doc.text }))
        .sort((left, right) => compareStrings(left.id, right.id)),
      queries: [...unit.queries]
        .map((query) => ({ id: query.id, text: query.text }))
        .sort((left, right) => compareStrings(left.id, right.id)),
      qrels: [...unit.qrels]
        .map((qrel) => ({
          queryId: qrel.queryId,
          docId: qrel.docId,
          relevance: qrel.relevance,
        }))
        .sort(
          (left, right) =>
            compareStrings(left.queryId, right.queryId) ||
            compareStrings(left.docId, right.docId) ||
            left.relevance - right.relevance,
        ),
    }))
    .sort((left, right) => compareStrings(left.id, right.id));
  return computeContentDigest({ datasetId, split, units: canonicalUnits });
}

function computeSplitHashFromUnits(
  units: readonly Pick<BeirDatasetUnit, "id" | "judgedQueryIds">[],
  datasetId: string,
  split: BeirSplit,
): string {
  const payload = {
    datasetId,
    split,
    units: [...units]
      .map((unit) => ({
        id: unit.id,
        judgedQueryIds: [...unit.judgedQueryIds].sort(compareStrings),
      }))
      .sort((left, right) => compareStrings(left.id, right.id)),
  };
  return computeContentDigest(payload);
}

async function findQrelsFile(unitDir: string, split: BeirSplit): Promise<string> {
  const candidates = [
    join(unitDir, "qrels", `${split}.tsv`),
    join(unitDir, "qrels", `${split}.txt`),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `BEIR qrels missing: expected ${join(unitDir, "qrels", `${split}.tsv`)}`,
  );
}

async function loadUnitFromDir(
  unitDir: string,
  unitId: string,
  split: BeirSplit,
  isCqadupstackSubforum: boolean,
): Promise<BeirDatasetUnit> {
  const corpusPath = join(unitDir, "corpus.jsonl");
  const queriesPath = join(unitDir, "queries.jsonl");
  if (!existsSync(corpusPath)) {
    throw new Error(`BEIR corpus missing: ${corpusPath}`);
  }
  if (!existsSync(queriesPath)) {
    throw new Error(`BEIR queries missing: ${queriesPath}`);
  }
  const qrelsPath = await findQrelsFile(unitDir, split);
  const [rawCorpus, rawQueries, qrelsText] = await Promise.all([
    readBeirJsonl<RawJsonlRow>(corpusPath),
    readBeirJsonl<RawJsonlRow>(queriesPath),
    readFile(qrelsPath, "utf8"),
  ]);
  const corpus = parseCorpusRows(rawCorpus, corpusPath);
  const queries = parseQueryRows(rawQueries, queriesPath);
  const qrels = parseBeirQrels(qrelsText, qrelsPath);
  const queryText = new Map(queries.map((query) => [query.id, query.text]));
  const judgedSet = new Set<string>();
  for (const qrel of qrels) {
    if (queryText.has(qrel.queryId)) judgedSet.add(qrel.queryId);
  }
  const judgedQueryIds = [...judgedSet].sort(compareIdsNatural);
  const unit: BeirDatasetUnit = {
    id: unitId,
    isCqadupstackSubforum,
    corpus,
    queries,
    qrels,
    judgedQueryIds,
    nDocuments: corpus.length,
    nQueries: judgedQueryIds.length,
    nQueryRows: queries.length,
    nQrels: qrels.length,
    contentSha256: "",
  };
  unit.contentSha256 = computeBeirUnitContentDigest(unit);
  return unit;
}

function findStandardDatasetRoot(datasetDir: string, datasetId?: string): string | null {
  const isRoot = (dir: string): boolean =>
    existsSync(join(dir, "corpus.jsonl")) &&
    existsSync(join(dir, "queries.jsonl"));
  const candidates: string[] = [datasetDir];
  const base = basename(resolve(datasetDir));
  if (base.length > 0) candidates.push(join(datasetDir, base));
  if (datasetId && datasetId !== base) candidates.push(join(datasetDir, datasetId));
  for (const candidate of candidates) {
    if (isRoot(candidate)) return candidate;
  }
  return null;
}

async function findCqadupstackRoot(
  datasetDir: string,
): Promise<{ root: string; present: CqadupstackSubforum[]; missing: CqadupstackSubforum[] } | null> {
  const candidates: string[] = [datasetDir];
  const base = basename(resolve(datasetDir));
  if (base.length > 0) candidates.push(join(datasetDir, base));
  candidates.push(join(datasetDir, "cqadupstack"));
  candidates.push(join(datasetDir, "cqadupstack", "cqadupstack"));
  // Deduplicate while preserving order.
  const seen = new Set<string>();
  let best:
    | { root: string; present: CqadupstackSubforum[]; missing: CqadupstackSubforum[] }
    | null = null;
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!existsSync(candidate)) continue;
    const present: CqadupstackSubforum[] = [];
    const missing: CqadupstackSubforum[] = [];
    for (const subforum of CQADUPSTACK_SUBFORUMS) {
      const dir = join(candidate, subforum);
      if (
        existsSync(dir) &&
        existsSync(join(dir, "corpus.jsonl")) &&
        existsSync(join(dir, "queries.jsonl"))
      ) {
        present.push(subforum);
      } else {
        missing.push(subforum);
      }
    }
    if (present.length > 0) {
      if (best === null || present.length > best.present.length) {
        best = { root: candidate, present, missing };
      }
      if (present.length === CQADUPSTACK_SUBFORUMS.length) return best;
    }
  }
  return best;
}

/**
 * Load a standard BEIR dataset directory.
 *
 * Reads `corpus.jsonl`, `queries.jsonl`, and `qrels/<split>.tsv` (default
 * `test`). For CQADupStack, loads all 12 subforum directories and returns one
 * unit per subforum so evaluation can average them equally into one
 * CQADupStack score. No query or document is sliced or sampled.
 */
export async function loadBeirDataset(
  datasetDir: string,
  opts: LoadBeirDatasetOptions = {},
): Promise<LoadedBeirDataset> {
  const split = opts.split ?? "test";
  const resolvedDir = resolve(datasetDir);
  if (!existsSync(resolvedDir)) {
    throw new Error(`BEIR dataset directory does not exist: ${resolvedDir}`);
  }
  const explicitId = opts.datasetId;
  const shouldCheckCqadupstack = explicitId === "cqadupstack" || explicitId === undefined;
  let cqadupstackRoot:
    | { root: string; present: CqadupstackSubforum[]; missing: CqadupstackSubforum[] }
    | null = null;
  if (shouldCheckCqadupstack) {
    cqadupstackRoot = await findCqadupstackRoot(resolvedDir);
  }
  if (
    cqadupstackRoot !== null &&
    (explicitId === "cqadupstack" || cqadupstackRoot.present.length === CQADUPSTACK_SUBFORUMS.length)
  ) {
    const requireAll = opts.requireAllCqadupstackSubforums !== false;
    if (requireAll && cqadupstackRoot.missing.length > 0) {
      throw new Error(
        `CQADupStack requires all 12 subforums; missing in ${cqadupstackRoot.root}: ${cqadupstackRoot.missing.join(", ")}`,
      );
    }
    const units: BeirDatasetUnit[] = [];
    for (const subforum of CQADUPSTACK_SUBFORUMS) {
      const unitDir = join(cqadupstackRoot.root, subforum);
      if (!existsSync(unitDir)) continue;
      units.push(
        await loadUnitFromDir(unitDir, subforum, split, true),
      );
    }
    if (units.length === 0) {
      throw new Error(`CQADupStack has no loadable subforums in ${cqadupstackRoot.root}`);
    }
    return assembleLoadedDataset({
      datasetId: "cqadupstack",
      datasetDir: resolvedDir,
      split,
      units,
      isCqadupstack: true,
      metadata: BEIR_DATASETS.cqadupstack,
    });
  }

  const root = findStandardDatasetRoot(resolvedDir, explicitId) ?? resolvedDir;
  const datasetId =
    explicitId ??
    (isBeirDatasetId(basename(root)) ? basename(root) : basename(root) || "beir-dataset");
  const metadata = getBeirDatasetMetadata(datasetId);
  const unit = await loadUnitFromDir(root, datasetId, split, false);
  return assembleLoadedDataset({
    datasetId,
    datasetDir: resolvedDir,
    split,
    units: [unit],
    isCqadupstack: false,
    metadata,
  });
}

function assembleLoadedDataset(params: {
  datasetId: string;
  datasetDir: string;
  split: BeirSplit;
  units: BeirDatasetUnit[];
  isCqadupstack: boolean;
  metadata: BeirDatasetMetadata | null;
}): LoadedBeirDataset {
  const { datasetId, datasetDir, split, units, isCqadupstack, metadata } = params;
  const corpus = units.flatMap((unit) => unit.corpus);
  const queries = units.flatMap((unit) => unit.queries);
  const qrels = units.flatMap((unit) => unit.qrels);
  const judgedQueryIds = isCqadupstack
    ? units.flatMap((unit) =>
        unit.judgedQueryIds.map((id) => `${unit.id}/${id}`),
      )
    : [...(units[0]?.judgedQueryIds ?? [])];
  const nDocuments = units.reduce((sum, unit) => sum + unit.nDocuments, 0);
  const nQueries = units.reduce((sum, unit) => sum + unit.nQueries, 0);
  const nQueryRows = units.reduce((sum, unit) => sum + unit.nQueryRows, 0);
  const nQrels = units.reduce((sum, unit) => sum + unit.nQrels, 0);
  return {
    datasetId,
    datasetDir,
    split,
    isCqadupstack,
    units,
    corpus,
    queries,
    qrels,
    judgedQueryIds,
    nDocuments,
    nQueries,
    nQueryRows,
    nQrels,
    contentSha256: computeBeirContentDigest(units, datasetId, split),
    splitHash: computeSplitHashFromUnits(units, datasetId, split),
    metadata,
  };
}

/* ------------------------------------------------------------------------- */
/* Official trec_eval / BEIR metrics                                         */
/* ------------------------------------------------------------------------- */

export const BEIR_DEFAULT_BOOTSTRAP_SEED = 42;
export const BEIR_DEFAULT_BOOTSTRAP_RESAMPLES = 2000;

export type BeirNdcgGainMode = "linear" | "exponential";

export interface BeirBootstrapOptions {
  seed?: number;
  resamples?: number;
}

export interface BeirMetricsOptions extends BeirBootstrapOptions {
  /** Default "linear" (official trec_eval / BEIR `ndcg_cut.10`). */
  ndcgGainMode?: BeirNdcgGainMode;
  /** Match BEIR `EvaluateRetrieval` default: drop query-id == doc-id hits. */
  ignoreIdenticalIds?: boolean;
}

export type BeirQrelsInput =
  | Readonly<Record<string, Readonly<Record<string, number>>>>
  | ReadonlyArray<BeirQrel>
  | ReadonlyMap<string, ReadonlyMap<string, number>>;

export type BeirRankingsInput =
  | Readonly<Record<string, readonly string[]>>
  | ReadonlyArray<{ queryId: string; docIds: readonly string[] }>
  | ReadonlyMap<string, readonly string[]>;

export const BEIR_METRIC_NAMES = [
  "ndcg_cut_10",
  "ndcg_cut_10_trec_eval",
  "ndcg_cut_10_exponential",
  "recall_10",
  "recall_100",
  "mrr_10",
  "map_100",
] as const;

export type BeirMetricName = (typeof BEIR_METRIC_NAMES)[number];

export type BeirCi95 = [number, number];

export interface BeirQueryMetrics {
  queryId: string;
  /** Official beir/pytrec_eval `ndcg_cut.10` (linear gain by default). */
  ndcg_cut_10: number;
  ndcg_cut_10_trec_eval: number;
  /** Common graded nDCG gain `(2^rel - 1) / log2(rank + 1)`. */
  ndcg_cut_10_exponential: number;
  recall_10: number;
  recall_100: number;
  mrr_10: number;
  map_100: number;
  relevantCount: number;
}

export interface BeirMetricsSummary {
  n: number;
  queryIds: string[];
  ndcg_cut_10: number;
  ndcg_cut_10_trec_eval: number;
  ndcg_cut_10_exponential: number;
  recall_10: number;
  recall_100: number;
  mrr_10: number;
  map_100: number;
  ci95: Record<BeirMetricName, BeirCi95>;
  perQuery: Record<string, BeirQueryMetrics>;
  /** Convenience per-query primary score map for paired comparisons. */
  perQueryNdcg10: Record<string, number>;
  ndcgGainMode: BeirNdcgGainMode;
  bootstrap: { seed: number; resamples: number };
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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

export function bootstrapMeanCi95(
  values: readonly number[],
  opts: BeirBootstrapOptions = {},
): BeirCi95 {
  if (values.length === 0) return [0, 0];
  const seed = opts.seed ?? BEIR_DEFAULT_BOOTSTRAP_SEED;
  const resamples = Math.max(1, Math.trunc(opts.resamples ?? BEIR_DEFAULT_BOOTSTRAP_RESAMPLES));
  const rng = createMulberry32(seed);
  const n = values.length;
  const means = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const index = Math.floor(rng() * n);
      sum += values[index] ?? 0;
    }
    means[r] = sum / n;
  }
  means.sort((a, b) => a - b);
  return [quantileSorted(means, 0.025), quantileSorted(means, 0.975)];
}

function normalizeQrels(input: BeirQrelsInput): Map<string, Map<string, number>> {
  const byQuery = new Map<string, Map<string, number>>();
  const ensureQuery = (queryId: string): Map<string, number> => {
    let map = byQuery.get(queryId);
    if (!map) {
      map = new Map<string, number>();
      byQuery.set(queryId, map);
    }
    return map;
  };
  if (Array.isArray(input)) {
    for (const row of input as readonly BeirQrel[]) {
      const map = ensureQuery(row.queryId);
      if (!Number.isFinite(row.relevance) || row.relevance <= 0) continue;
      map.set(row.docId, Math.max(map.get(row.docId) ?? 0, row.relevance));
    }
    return byQuery;
  }
  if (input instanceof Map) {
    const mapInput = input as ReadonlyMap<string, ReadonlyMap<string, number>>;
    for (const [queryId, docs] of mapInput) {
      const map = ensureQuery(queryId);
      for (const [docId, relevance] of docs) {
        if (!Number.isFinite(relevance) || relevance <= 0) continue;
        map.set(docId, Math.max(map.get(docId) ?? 0, relevance));
      }
    }
    return byQuery;
  }
  const recordInput = input as Readonly<
    Record<string, Readonly<Record<string, number>>>
  >;
  for (const [queryId, docs] of Object.entries(recordInput)) {
    const map = ensureQuery(queryId);
    for (const [docId, rawRelevance] of Object.entries(docs)) {
      const relevance = Number(rawRelevance);
      if (!Number.isFinite(relevance) || relevance <= 0) continue;
      map.set(docId, Math.max(map.get(docId) ?? 0, relevance));
    }
  }
  return byQuery;
}

function normalizeRankings(input: BeirRankingsInput): Map<string, string[]> {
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

function dedupeRanking(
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

function gainForMode(relevance: number, mode: BeirNdcgGainMode): number {
  if (relevance <= 0) return 0;
  return mode === "exponential" ? Math.pow(2, relevance) - 1 : relevance;
}

/**
 * NDCG@k with an explicit gain mode.
 *   linear      -> trec_eval / BEIR `ndcg_cut.k` (qrels relevance value)
 *   exponential -> common graded nDCG `(2^rel - 1) / log2(rank + 1)`
 */
export function ndcgCut(
  rankedDocIds: readonly string[],
  qrelsForQuery: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  k: number,
  gainMode: BeirNdcgGainMode = "linear",
): number {
  if (k <= 0) return 0;
  const relevance =
    qrelsForQuery instanceof Map
      ? qrelsForQuery
      : new Map(
          Object.entries(qrelsForQuery).map(([docId, rel]) => [docId, Number(rel)]),
        );
  let dcg = 0;
  const seen = new Set<string>();
  const top = rankedDocIds.slice(0, k);
  for (let index = 0; index < top.length; index += 1) {
    const docId = top[index];
    if (docId === undefined || seen.has(docId)) continue;
    seen.add(docId);
    const rel = relevance.get(docId) ?? 0;
    if (rel > 0) {
      dcg += gainForMode(rel, gainMode) / Math.log2(index + 2);
    }
  }
  const idealValues = [...relevance.values()]
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => b - a)
    .slice(0, k);
  let idcg = 0;
  for (let index = 0; index < idealValues.length; index += 1) {
    const rel = idealValues[index] ?? 0;
    idcg += gainForMode(rel, gainMode) / Math.log2(index + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

function recallAtK(
  ranked: readonly string[],
  relevance: ReadonlyMap<string, number>,
  k: number,
): number {
  if (relevance.size === 0 || k <= 0) return 0;
  let hits = 0;
  const seen = new Set<string>();
  for (const docId of ranked.slice(0, k)) {
    if (seen.has(docId)) continue;
    seen.add(docId);
    if ((relevance.get(docId) ?? 0) > 0) hits += 1;
  }
  return hits / relevance.size;
}

function mrrAtK(
  ranked: readonly string[],
  relevance: ReadonlyMap<string, number>,
  k: number,
): number {
  if (relevance.size === 0 || k <= 0) return 0;
  const top = ranked.slice(0, k);
  for (let index = 0; index < top.length; index += 1) {
    const docId = top[index];
    if (docId !== undefined && (relevance.get(docId) ?? 0) > 0) {
      return 1 / (index + 1);
    }
  }
  return 0;
}

/**
 * MAP@k matching trec_eval `map_cut.k`: sum precision@relevant-rank divided by
 * the total number of relevant documents in qrels (not min(numRel, k)).
 */
function mapAtK(
  ranked: readonly string[],
  relevance: ReadonlyMap<string, number>,
  k: number,
): number {
  if (relevance.size === 0 || k <= 0) return 0;
  const seen = new Set<string>();
  let relevantSeen = 0;
  let precisionSum = 0;
  let rank = 0;
  for (const docId of ranked) {
    if (seen.has(docId)) continue;
    seen.add(docId);
    rank += 1;
    if (rank > k) break;
    if ((relevance.get(docId) ?? 0) > 0) {
      relevantSeen += 1;
      precisionSum += relevantSeen / rank;
    }
  }
  return precisionSum / relevance.size;
}

function computeQueryMetrics(
  queryId: string,
  ranked: readonly string[],
  relevance: ReadonlyMap<string, number>,
  options: { ndcgGainMode: BeirNdcgGainMode },
): BeirQueryMetrics {
  const ndcgTrec = ndcgCut(ranked, relevance, 10, "linear");
  const ndcgExp = ndcgCut(ranked, relevance, 10, "exponential");
  return {
    queryId,
    ndcg_cut_10:
      options.ndcgGainMode === "exponential" ? ndcgExp : ndcgTrec,
    ndcg_cut_10_trec_eval: ndcgTrec,
    ndcg_cut_10_exponential: ndcgExp,
    recall_10: recallAtK(ranked, relevance, 10),
    recall_100: recallAtK(ranked, relevance, 100),
    mrr_10: mrrAtK(ranked, relevance, 10),
    map_100: mapAtK(ranked, relevance, 100),
    relevantCount: relevance.size,
  };
}

function emptyCi95(): Record<BeirMetricName, BeirCi95> {
  const result = {} as Record<BeirMetricName, BeirCi95>;
  for (const name of BEIR_METRIC_NAMES) result[name] = [0, 0];
  return result;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/**
 * Compute official BEIR metrics over all judged queries in `qrels`.
 *
 * Every qrels query id is scored (a missing ranking scores 0), so judged
 * queries are never silently dropped. `ndcg_cut_10` is linear-gain by default
 * (official trec_eval / pytrec_eval / BEIR `EvaluateRetrieval`); the
 * exponential gain is always also reported as `ndcg_cut_10_exponential`.
 */
export function computeBeirMetrics(
  qrelsInput: BeirQrelsInput,
  rankingsInput: BeirRankingsInput,
  options: BeirMetricsOptions = {},
): BeirMetricsSummary {
  const seed = options.seed ?? BEIR_DEFAULT_BOOTSTRAP_SEED;
  const resamples = Math.max(
    1,
    Math.trunc(options.resamples ?? BEIR_DEFAULT_BOOTSTRAP_RESAMPLES),
  );
  const ndcgGainMode = options.ndcgGainMode ?? "linear";
  const ignoreIdenticalIds = options.ignoreIdenticalIds !== false;
  const qrels = normalizeQrels(qrelsInput);
  const rankings = normalizeRankings(rankingsInput);
  const queryIds = [...qrels.keys()].sort(compareStrings);
  const perQuery: Record<string, BeirQueryMetrics> = {};
  const metricValues: Record<BeirMetricName, number[]> = {
    ndcg_cut_10: [],
    ndcg_cut_10_trec_eval: [],
    ndcg_cut_10_exponential: [],
    recall_10: [],
    recall_100: [],
    mrr_10: [],
    map_100: [],
  };
  for (const queryId of queryIds) {
    const relevance = qrels.get(queryId) ?? new Map<string, number>();
    const ranking = dedupeRanking(
      queryId,
      rankings.get(queryId) ?? [],
      ignoreIdenticalIds,
    );
    const metrics = computeQueryMetrics(queryId, ranking, relevance, {
      ndcgGainMode,
    });
    perQuery[queryId] = metrics;
    for (const name of BEIR_METRIC_NAMES) {
      metricValues[name].push(metrics[name]);
    }
  }
  const n = queryIds.length;
  const ci95 = emptyCi95();
  // One shared resampling sequence across all metrics (seeded, deterministic).
  if (n > 0) {
    const rng = createMulberry32(seed);
    const samples: Record<BeirMetricName, number[]> = {
      ndcg_cut_10: new Array<number>(resamples),
      ndcg_cut_10_trec_eval: new Array<number>(resamples),
      ndcg_cut_10_exponential: new Array<number>(resamples),
      recall_10: new Array<number>(resamples),
      recall_100: new Array<number>(resamples),
      mrr_10: new Array<number>(resamples),
      map_100: new Array<number>(resamples),
    };
    const indexBuffer = new Array<number>(n);
    for (let r = 0; r < resamples; r += 1) {
      for (let i = 0; i < n; i += 1) {
        indexBuffer[i] = Math.floor(rng() * n);
      }
      for (const name of BEIR_METRIC_NAMES) {
        const values = metricValues[name];
        let sum = 0;
        for (let i = 0; i < n; i += 1) {
          const index = indexBuffer[i] ?? 0;
          sum += values[index] ?? 0;
        }
        samples[name][r] = sum / n;
      }
    }
    for (const name of BEIR_METRIC_NAMES) {
      const sorted = samples[name].slice().sort((a, b) => a - b);
      ci95[name] = [
        quantileSorted(sorted, 0.025),
        quantileSorted(sorted, 0.975),
      ];
    }
  }
  const aggregate: Record<BeirMetricName, number> = {
    ndcg_cut_10: meanOf(metricValues.ndcg_cut_10),
    ndcg_cut_10_trec_eval: meanOf(metricValues.ndcg_cut_10_trec_eval),
    ndcg_cut_10_exponential: meanOf(metricValues.ndcg_cut_10_exponential),
    recall_10: meanOf(metricValues.recall_10),
    recall_100: meanOf(metricValues.recall_100),
    mrr_10: meanOf(metricValues.mrr_10),
    map_100: meanOf(metricValues.map_100),
  };
  const perQueryNdcg10: Record<string, number> = {};
  for (const queryId of queryIds) {
    perQueryNdcg10[queryId] = perQuery[queryId]?.ndcg_cut_10 ?? 0;
  }
  return {
    n,
    queryIds,
    ndcg_cut_10: aggregate.ndcg_cut_10,
    ndcg_cut_10_trec_eval: aggregate.ndcg_cut_10_trec_eval,
    ndcg_cut_10_exponential: aggregate.ndcg_cut_10_exponential,
    recall_10: aggregate.recall_10,
    recall_100: aggregate.recall_100,
    mrr_10: aggregate.mrr_10,
    map_100: aggregate.map_100,
    ci95,
    perQuery,
    perQueryNdcg10,
    ndcgGainMode,
    bootstrap: { seed, resamples },
  };
}

/* ------------------------------------------------------------------------- */
/* Paired statistics: sign test, bootstrap CI, loud query-set matching       */
/* ------------------------------------------------------------------------- */

export interface BeirPairedComparison {
  n: number;
  wins: number;
  losses: number;
  ties: number;
  baselineMean: number;
  candidateMean: number;
  meanDelta: number;
  signTestP: number;
  bootstrapCi95: BeirCi95;
  bootstrap: { seed: number; resamples: number };
}

function logGamma(value: number): number {
  // Lanczos approximation (g = 7, n = 9), accurate enough for exact sign tests.
  const cof = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (value < 0.5) {
    return (
      Math.log(Math.PI) -
      Math.log(Math.sin(Math.PI * value)) -
      logGamma(1 - value)
    );
  }
  const x = value - 1;
  let a = cof[0] ?? 0;
  const t = x + 7.5;
  for (let i = 1; i < cof.length; i += 1) {
    a += (cof[i] ?? 0) / (x + i);
  }
  return (
    0.5 * Math.log(2 * Math.PI) +
    (x + 0.5) * Math.log(t) -
    t +
    Math.log(a)
  );
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return -Infinity;
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/**
 * Exact two-sided sign test p-value for paired wins vs losses (ties excluded).
 * p = min(1, 2 * sum_{i=0..min(wins,losses)} C(n,i) / 2^n).
 */
export function exactTwoSidedSignTestP(wins: number, losses: number): number {
  if (!Number.isInteger(wins) || !Number.isInteger(losses) || wins < 0 || losses < 0) {
    throw new Error("exactTwoSidedSignTestP: wins/losses must be non-negative integers");
  }
  const n = wins + losses;
  if (n === 0) return 1;
  const k = Math.min(wins, losses);
  const logDenominator = n * Math.log(2);
  let maxLogTerm = -Infinity;
  const logTerms: number[] = [];
  for (let i = 0; i <= k; i += 1) {
    const logTerm = logChoose(n, i) - logDenominator;
    logTerms.push(logTerm);
    if (logTerm > maxLogTerm) maxLogTerm = logTerm;
  }
  let sumScaled = 0;
  for (const logTerm of logTerms) {
    sumScaled += Math.exp(logTerm - maxLogTerm);
  }
  const logOneSidedTail = maxLogTerm + Math.log(sumScaled);
  const logP = Math.log(2) + logOneSidedTail;
  if (logP >= 0) return 1;
  return Math.min(1, Math.max(0, Math.exp(logP)));
}

export function compareBeirPairedScores(
  baseline: Readonly<Record<string, number>>,
  candidate: Readonly<Record<string, number>>,
  opts: BeirBootstrapOptions & { tolerance?: number } = {},
): BeirPairedComparison {
  const baselineKeys = Object.keys(baseline).sort(compareStrings);
  const candidateKeys = Object.keys(candidate).sort(compareStrings);
  const baselineSet = new Set(baselineKeys);
  const candidateSet = new Set(candidateKeys);
  const missingInCandidate = baselineKeys.filter((key) => !candidateSet.has(key));
  const missingInBaseline = candidateKeys.filter((key) => !baselineSet.has(key));
  if (missingInCandidate.length > 0 || missingInBaseline.length > 0) {
    const detail: string[] = [];
    if (missingInCandidate.length > 0) {
      detail.push(
        `${missingInCandidate.length} baseline query(s) missing from candidate (e.g. ${missingInCandidate[0]})`,
      );
    }
    if (missingInBaseline.length > 0) {
      detail.push(
        `${missingInBaseline.length} candidate query(s) missing from baseline (e.g. ${missingInBaseline[0]})`,
      );
    }
    throw new Error(
      `paired comparison failed: query sets do not match exactly; ${detail.join("; ")}`,
    );
  }
  const tolerance = opts.tolerance ?? 1e-12;
  const seed = opts.seed ?? BEIR_DEFAULT_BOOTSTRAP_SEED;
  const resamples = Math.max(
    1,
    Math.trunc(opts.resamples ?? BEIR_DEFAULT_BOOTSTRAP_RESAMPLES),
  );
  const queryKeys = baselineKeys;
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let baselineSum = 0;
  let candidateSum = 0;
  const deltas: number[] = [];
  for (const key of queryKeys) {
    const baseValue = baseline[key] ?? 0;
    const candValue = candidate[key] ?? 0;
    baselineSum += baseValue;
    candidateSum += candValue;
    const delta = candValue - baseValue;
    deltas.push(delta);
    if (Math.abs(delta) <= tolerance) ties += 1;
    else if (delta > 0) wins += 1;
    else losses += 1;
  }
  const n = queryKeys.length;
  const meanDelta = meanOf(deltas);
  return {
    n,
    wins,
    losses,
    ties,
    baselineMean: n === 0 ? 0 : baselineSum / n,
    candidateMean: n === 0 ? 0 : candidateSum / n,
    meanDelta,
    signTestP: exactTwoSidedSignTestP(wins, losses),
    bootstrapCi95: bootstrapMeanCi95(deltas, { seed, resamples }),
    bootstrap: { seed, resamples },
  };
}

/* ------------------------------------------------------------------------- */
/* Standalone Okapi BM25 baseline (k1=1.2, b=0.75)                           */
/* ------------------------------------------------------------------------- */

export const BEIR_BM25_DEFAULTS = {
  k1: 1.2,
  b: 0.75,
  topK: 100,
} as const;

export interface BeirBm25Options {
  k1?: number;
  b?: number;
  topK?: number;
}

export interface BeirBm25Posting {
  docIndex: number;
  tf: number;
}

export interface BeirBm25Index {
  docIds: string[];
  docLengths: number[];
  avgdl: number;
  idf: Map<string, number>;
  postings: Map<string, BeirBm25Posting[]>;
  k1: number;
  b: number;
}

export function tokenizeBeirText(text: string): string[] {
  const normalized = String(text ?? "").normalize("NFKC").toLowerCase();
  return normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function buildBeirBm25Index(
  corpus: readonly BeirCorpusDocument[],
  opts: Pick<BeirBm25Options, "k1" | "b"> = {},
): BeirBm25Index {
  const k1 = opts.k1 ?? BEIR_BM25_DEFAULTS.k1;
  const b = opts.b ?? BEIR_BM25_DEFAULTS.b;
  const docIds: string[] = [];
  const docLengths: number[] = [];
  const postings = new Map<string, BeirBm25Posting[]>();
  const df = new Map<string, number>();
  let totalLength = 0;
  corpus.forEach((doc, docIndex) => {
    docIds.push(doc.id);
    const tokens = tokenizeBeirText(`${doc.title} ${doc.text}`);
    docLengths.push(tokens.length);
    totalLength += tokens.length;
    const termFrequency = new Map<string, number>();
    for (const token of tokens) {
      termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
    }
    for (const [token, tf] of termFrequency) {
      df.set(token, (df.get(token) ?? 0) + 1);
      const list = postings.get(token);
      if (list) list.push({ docIndex, tf });
      else postings.set(token, [{ docIndex, tf }]);
    }
  });
  const documentCount = corpus.length;
  const idf = new Map<string, number>();
  for (const [token, frequency] of df) {
    idf.set(
      token,
      Math.log(1 + (documentCount - frequency + 0.5) / (frequency + 0.5)),
    );
  }
  return {
    docIds,
    docLengths,
    avgdl: documentCount === 0 ? 0 : totalLength / documentCount,
    idf,
    postings,
    k1,
    b,
  };
}

export function bm25SearchBeirIndex(
  index: BeirBm25Index,
  query: string,
  topK: number = BEIR_BM25_DEFAULTS.topK,
): string[] {
  if (topK <= 0 || index.docIds.length === 0) return [];
  const queryTokens = [...new Set(tokenizeBeirText(query))];
  if (queryTokens.length === 0) return [];
  const scores = new Map<number, number>();
  for (const token of queryTokens) {
    const tokenIdf = index.idf.get(token);
    const list = index.postings.get(token);
    if (tokenIdf === undefined || list === undefined) continue;
    for (const posting of list) {
      const docLength = index.docLengths[posting.docIndex] ?? 0;
      const denominator =
        posting.tf +
        index.k1 * (1 - index.b + (index.b * docLength) / (index.avgdl || 1));
      const contribution =
        tokenIdf * ((posting.tf * (index.k1 + 1)) / (denominator || 1));
      scores.set(
        posting.docIndex,
        (scores.get(posting.docIndex) ?? 0) + contribution,
      );
    }
  }
  const ranked = [...scores.entries()].sort(
    (left, right) =>
      right[1] - left[1] ||
      compareStrings(index.docIds[left[0]] ?? "", index.docIds[right[0]] ?? ""),
  );
  return ranked
    .slice(0, topK)
    .map(([docIndex]) => index.docIds[docIndex] ?? "")
    .filter((id) => id.length > 0);
}

export function computeBm25Rankings(
  corpus: readonly BeirCorpusDocument[],
  queries: readonly BeirQuery[],
  opts: BeirBm25Options = {},
): Record<string, string[]> {
  const index = buildBeirBm25Index(corpus, opts);
  const topK = opts.topK ?? BEIR_BM25_DEFAULTS.topK;
  const rankings: Record<string, string[]> = {};
  for (const query of queries) {
    rankings[query.id] = bm25SearchBeirIndex(index, query.text, topK);
  }
  return rankings;
}

/* ------------------------------------------------------------------------- */
/* Cortex fair baseline arms and injectable role factories                   */
/* ------------------------------------------------------------------------- */

export const BEIR_ARMS = [
  "bm25",
  "cortex_tier_a",
  "cortex_tier_b",
  "cortex_tier_c",
  "cortex_tier_d_graph_only",
  "cortex_tier_d_full",
] as const;

export type BeirArm = (typeof BEIR_ARMS)[number];

export function isBeirArm(value: string): value is BeirArm {
  return (BEIR_ARMS as readonly string[]).includes(value);
}

export interface BeirRoleConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface BeirEnvConfig {
  embedding: BeirRoleConfig;
  rerank: BeirRoleConfig;
  ingest: BeirRoleConfig;
  ingestConcurrency: number;
  embeddingDim: number;
}

/**
 * Resolve live model roles from the EXISTING CORTEX_* role variables (same
 * contract as evals/tier-ladder; zero new env vars).
 */
export function readBeirEnvConfig(
  env: Record<string, string | undefined> = process.env,
): BeirEnvConfig {
  const sharedBase = env.CORTEX_LLM_BASE_URL?.trim() || undefined;
  const sharedKey = env.CORTEX_LLM_API_KEY?.trim() || undefined;
  const role = (prefix: string, model?: string): BeirRoleConfig => {
    const baseUrl =
      env[`CORTEX_${prefix}_BASE_URL`]?.trim() || sharedBase;
    const apiKey = env[`CORTEX_${prefix}_API_KEY`]?.trim() || sharedKey;
    const trimmedModel = model?.trim();
    return {
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(trimmedModel ? { model: trimmedModel } : {}),
    };
  };
  const dim = Number(env.CORTEX_EMBEDDING_DIM ?? "");
  const concurrency = Number(env.CORTEX_INGEST_CONCURRENCY ?? "");
  return {
    embedding: role("EMBEDDING", env.CORTEX_EMBEDDING_MODEL),
    rerank: role("RERANK", env.CORTEX_RERANK_MODEL),
    ingest: role("INGEST", env.CORTEX_INGEST_MODEL),
    ingestConcurrency:
      Number.isFinite(concurrency) && concurrency > 0
        ? Math.trunc(concurrency)
        : 32,
    embeddingDim: Number.isFinite(dim) && dim > 0 ? Math.trunc(dim) : 0,
  };
}

export interface BeirFactoryContext {
  arm: BeirArm;
  datasetId: string;
  unitId: string;
  envConfig: BeirEnvConfig;
}

export interface BeirEnrichScopeInput {
  engine: CortexEngine;
  scopeId: string;
  signer: PrincipalKeypair;
  datasetId: string;
  unitId: string;
  documents: readonly BeirCorpusDocument[];
  evidenceIdByDocId: ReadonlyMap<string, string>;
}

export interface BeirIngestEnricher {
  id: string;
  enrichScope(input: BeirEnrichScopeInput): Promise<void>;
}

export type BeirEmbedderFactory = (ctx: BeirFactoryContext) => Embedder | Promise<Embedder>;
export type BeirRerankerFactory = (
  ctx: BeirFactoryContext,
) => Reranker | null | Promise<Reranker | null>;
export type BeirEnricherFactory = (
  ctx: BeirFactoryContext,
) => BeirIngestEnricher | null | Promise<BeirIngestEnricher | null>;
export type BeirDecomposerFactory = (
  ctx: BeirFactoryContext,
) => QueryDecomposer | null | Promise<QueryDecomposer | null>;

interface ResolvedArmStack {
  arm: BeirArm;
  embedder?: Embedder;
  reranker?: Reranker;
  enricher?: BeirIngestEnricher;
  decomposer?: QueryDecomposer;
  embedderId: string;
  embedderDim: number;
  rerankerId: string;
  enricherId: string;
  decomposerId: string;
  degradedRoles: Partial<
    Record<"embedder" | "reranker" | "ingestModel" | "decomposerModel", string>
  >;
}

interface WorkerBeirEnricherOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  concurrency: number;
  embedConcurrency: number;
}

class WorkerBeirEnricher implements BeirIngestEnricher {
  readonly id: string;
  private readonly options: WorkerBeirEnricherOptions;

  constructor(options: WorkerBeirEnricherOptions) {
    this.options = options;
    this.id = `enrich:${sanitizeModelId(options.model)}`;
  }

  async enrichScope(input: BeirEnrichScopeInput): Promise<void> {
    const llm = new OpenAICompatibleCompilerClient({
      baseUrl: this.options.baseUrl,
      model: this.options.model,
      ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
    });
    const worker = new GraphEnrichmentWorker({
      engine: input.engine,
      signer: input.signer,
      llm,
      scopeId: input.scopeId,
      concurrency: this.options.concurrency,
      chunksPerCall: 12,
      maxWindowChars: 14_000,
      retireAutoScaffolding: true,
      extractBeliefs: true,
      minCommunitySize: 4,
      embedConcurrency: this.options.embedConcurrency,
    });
    await worker.run();
  }
}

function sanitizeModelId(model: string): string {
  const trimmed = model.trim();
  const tail = trimmed.split(/[/\\]/u).filter(Boolean).pop() ?? trimmed;
  return (
    tail
      .replace(/^(https?|wss?):/iu, "")
      .replace(/^[a-z0-9.-]+:\d+\/?/iu, "")
      .replace(/sk-[A-Za-z0-9_-]+/gu, "redacted-key")
      .slice(0, 80) || "unnamed-model"
  );
}

async function resolveArmStack(
  arm: BeirArm,
  datasetId: string,
  options: RunBeirEvaluationOptions,
  envConfig: BeirEnvConfig,
): Promise<ResolvedArmStack> {
  if (arm === "bm25") {
    return {
      arm,
      embedderId: "bm25-okapi",
      embedderDim: 0,
      rerankerId: "none:bm25",
      enricherId: "none:bm25",
      decomposerId: "none:bm25",
      degradedRoles: {},
    };
  }
  const ctx: BeirFactoryContext = {
    arm,
    datasetId,
    unitId: datasetId,
    envConfig,
  };
  const tier: "A" | "B" | "C" | "D" = arm === "cortex_tier_a"
    ? "A"
    : arm === "cortex_tier_b"
      ? "B"
      : arm === "cortex_tier_c"
        ? "C"
        : "D";
  const degradedRoles: ResolvedArmStack["degradedRoles"] = {};

  let embedder: Embedder;
  if (options.embedderFactory) {
    embedder = await options.embedderFactory(ctx);
  } else if (tier === "C" || tier === "D") {
    if (envConfig.embedding.baseUrl && envConfig.embedding.model) {
      embedder = new HttpOpenAIEmbedder({
        baseUrl: envConfig.embedding.baseUrl,
        model: envConfig.embedding.model,
        ...(envConfig.embeddingDim > 0 ? { dim: envConfig.embeddingDim } : {}),
        ...(envConfig.embedding.apiKey
          ? { apiKey: envConfig.embedding.apiKey }
          : {}),
        queryPrefixEnabled: true,
      });
    } else {
      embedder = new DeterministicMultilingualEmbedder(256);
      degradedRoles.embedder = "embedding_endpoint_missing";
    }
  } else {
    embedder = new DeterministicMultilingualEmbedder(256);
  }

  let reranker: Reranker;
  if (options.rerankerFactory) {
    const resolved = await options.rerankerFactory(ctx);
    reranker = resolved ?? new CpuCrossFeatureReranker();
  } else if (tier === "A") {
    reranker = new CpuCrossFeatureReranker();
  } else if (envConfig.rerank.baseUrl && envConfig.rerank.model) {
    reranker = new HttpReranker({
      baseUrl: envConfig.rerank.baseUrl,
      model: envConfig.rerank.model,
      ...(envConfig.rerank.apiKey ? { apiKey: envConfig.rerank.apiKey } : {}),
    });
  } else {
    reranker = new CpuCrossFeatureReranker();
    degradedRoles.reranker = "rerank_endpoint_missing";
  }

  let enricher: BeirIngestEnricher | undefined;
  if (tier === "D") {
    if (options.enricherFactory) {
      const resolved = await options.enricherFactory(ctx);
      enricher = resolved ?? undefined;
    } else if (envConfig.ingest.baseUrl && envConfig.ingest.model) {
      enricher = new WorkerBeirEnricher({
        baseUrl: envConfig.ingest.baseUrl,
        model: envConfig.ingest.model,
        ...(envConfig.ingest.apiKey ? { apiKey: envConfig.ingest.apiKey } : {}),
        concurrency: envConfig.ingestConcurrency,
        embedConcurrency: 8,
      });
    } else {
      degradedRoles.ingestModel = "ingest_endpoint_missing";
    }
  }

  let decomposer: QueryDecomposer | undefined;
  const isFullD = arm === "cortex_tier_d_full";
  if (isFullD) {
    if (options.decomposerFactory) {
      const resolved = await options.decomposerFactory(ctx);
      decomposer = resolved ?? undefined;
    } else if (envConfig.ingest.baseUrl && envConfig.ingest.model) {
      decomposer = new HttpQueryDecomposer({
        baseUrl: envConfig.ingest.baseUrl,
        model: envConfig.ingest.model,
        ...(envConfig.ingest.apiKey ? { apiKey: envConfig.ingest.apiKey } : {}),
      });
    } else {
      degradedRoles.decomposerModel = "decomposer_endpoint_missing";
    }
  }

  return {
    arm,
    embedder,
    reranker,
    ...(enricher ? { enricher } : {}),
    ...(decomposer ? { decomposer } : {}),
    embedderId: embedder.id,
    embedderDim: embedder.dim,
    rerankerId: reranker.id,
    enricherId: enricher?.id ?? "none:auto-graph",
    decomposerId: decomposer?.id ?? "none:no-decomposer",
    degradedRoles,
  };
}

/* ------------------------------------------------------------------------- */
/* Evaluation orchestration + cortex/benchmark-manifest@1                    */
/* ------------------------------------------------------------------------- */

export interface BeirManifestOptions {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  profile?: BenchmarkProfile;
  status?: BenchmarkRunStatus;
  environment?: RunEnvironmentReceipt;
  models?: BenchmarkModelsInput;
  flags?: Record<string, BenchmarkFlagValue>;
}

export interface BeirArmAccounting {
  wallMs: number;
  ingestMs: number;
  enrichMs: number;
  queryMs: number;
  embedTexts: number;
  rerankCalls: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  providerErrors: number;
  skippedCases: number;
  failedCases: number;
}

export interface BeirArmUnitResult {
  unitId: string;
  n: number;
  metrics: BeirMetricsSummary;
}

export interface BeirArmResult {
  arm: BeirArm;
  /** Dataset-level macro score: single unit, or equal mean over CQADupStack's 12 subforums. */
  metrics: BeirMetricsSummary;
  perUnit: BeirArmUnitResult[];
  /** Combined per-query primary (nDCG@10) score map for paired comparisons. */
  perQueryNdcg10: Record<string, number>;
  model: {
    embedder: string;
    embedderDim: number;
    reranker: string;
    enricher: string;
    decomposer: string;
    degradedRoles: Partial<
      Record<"embedder" | "reranker" | "ingestModel" | "decomposerModel", string>
    >;
  };
  accounting: BeirArmAccounting;
}

export interface BeirArmComparison extends BeirPairedComparison {
  arm: BeirArm;
  baselineArm: BeirArm;
}

export interface RunBeirEvaluationOptions extends BeirBootstrapOptions {
  arms?: readonly BeirArm[];
  split?: BeirSplit;
  datasetId?: string;
  baselineArm?: BeirArm;
  primaryArm?: BeirArm;
  /** Ranking depth requested from every arm (default 100 for Recall@100). */
  topK?: number;
  bm25?: { k1?: number; b?: number };
  ndcgGainMode?: BeirNdcgGainMode;
  ignoreIdenticalIds?: boolean;
  embedderFactory?: BeirEmbedderFactory;
  rerankerFactory?: BeirRerankerFactory;
  enricherFactory?: BeirEnricherFactory;
  decomposerFactory?: BeirDecomposerFactory;
  env?: Record<string, string | undefined>;
  envConfig?: BeirEnvConfig;
  manifest?: Partial<BeirManifestOptions>;
  flags?: Record<string, BenchmarkFlagValue>;
}

export interface BeirEvaluationResult {
  datasetId: string;
  split: BeirSplit;
  nDocuments: number;
  nQueries: number;
  primaryArm: BeirArm;
  baselineArm: BeirArm;
  arms: Partial<Record<BeirArm, BeirArmResult>>;
  armOrder: BeirArm[];
  comparisons: BeirArmComparison[];
  accounting: RunAccountingReceipt;
  manifest: BenchmarkManifest;
  manifestVerification: VerifyBenchmarkManifestResult;
}

function detectEnvironment(): RunEnvironmentReceipt {
  let runtime = "bun";
  try {
    const version = (globalThis as { Bun?: { version?: string } }).Bun?.version;
    if (typeof version === "string") runtime = `bun ${version}`;
  } catch {
    // default runtime label
  }
  return {
    runtime,
    os: platform(),
    arch: osArch(),
    cpuCount: Math.max(1, cpus().length),
    totalMemoryMb: Math.round(totalmem() / (1024 * 1024)),
  };
}

function readCortexVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const packagePath = resolve(here, "..", "..", "..", "package.json");
    const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // fall through
  }
  return "unknown";
}

function zeroAccounting(): BeirArmAccounting {
  return {
    wallMs: 0,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: 0,
    embedTexts: 0,
    rerankCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
  };
}

function addAccounting(target: BeirArmAccounting, delta: BeirArmAccounting): void {
  target.wallMs += delta.wallMs;
  target.ingestMs += delta.ingestMs;
  target.enrichMs += delta.enrichMs;
  target.queryMs += delta.queryMs;
  target.embedTexts += delta.embedTexts;
  target.rerankCalls += delta.rerankCalls;
  target.llmCalls += delta.llmCalls;
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.providerErrors += delta.providerErrors;
  target.skippedCases += delta.skippedCases;
  target.failedCases += delta.failedCases;
}

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}

interface ArmUnitEvaluation {
  metrics: BeirMetricsSummary;
  rankings: Record<string, string[]>;
  accounting: BeirArmAccounting;
}

async function evaluateBm25Unit(
  unit: BeirDatasetUnit,
  opts: {
    topK: number;
    bm25?: { k1?: number; b?: number };
    bootstrapSeed: number;
    bootstrapResamples: number;
    ndcgGainMode: BeirNdcgGainMode;
    ignoreIdenticalIds: boolean;
  },
): Promise<ArmUnitEvaluation> {
  const startedAt = performance.now();
  const queryText = new Map(unit.queries.map((query) => [query.id, query.text]));
  const judgedQueries: BeirQuery[] = unit.judgedQueryIds.map((id) => ({
    id,
    text: queryText.get(id) ?? "",
  }));
  const indexStartedAt = performance.now();
  const index = buildBeirBm25Index(unit.corpus, opts.bm25 ?? {});
  const ingestMs = performance.now() - indexStartedAt;
  const queryStartedAt = performance.now();
  const rankings: Record<string, string[]> = {};
  for (const query of judgedQueries) {
    rankings[query.id] = bm25SearchBeirIndex(index, query.text, opts.topK);
  }
  const queryMs = performance.now() - queryStartedAt;
  const qrelsRecord: Record<string, Record<string, number>> = {};
  for (const qrel of unit.qrels) {
    const docs = qrelsRecord[qrel.queryId] ?? {};
    docs[qrel.docId] = Math.max(docs[qrel.docId] ?? 0, qrel.relevance);
    qrelsRecord[qrel.queryId] = docs;
  }
  // Restrict qrels to judged queries actually present in queries.jsonl.
  const judgedSet = new Set(unit.judgedQueryIds);
  const filteredQrels: Record<string, Record<string, number>> = {};
  for (const [queryId, docs] of Object.entries(qrelsRecord)) {
    if (judgedSet.has(queryId)) filteredQrels[queryId] = docs;
  }
  const metrics = computeBeirMetrics(filteredQrels, rankings, {
    seed: opts.bootstrapSeed,
    resamples: opts.bootstrapResamples,
    ndcgGainMode: opts.ndcgGainMode,
    ignoreIdenticalIds: opts.ignoreIdenticalIds,
  });
  const accounting: BeirArmAccounting = {
    ...zeroAccounting(),
    wallMs: roundMs(performance.now() - startedAt),
    ingestMs: roundMs(ingestMs),
    queryMs: roundMs(queryMs),
  };
  return { metrics, rankings, accounting };
}

async function evaluateCortexUnit(
  unit: BeirDatasetUnit,
  datasetId: string,
  stack: ResolvedArmStack,
  opts: {
    topK: number;
    bootstrapSeed: number;
    bootstrapResamples: number;
    ndcgGainMode: BeirNdcgGainMode;
    ignoreIdenticalIds: boolean;
  },
): Promise<ArmUnitEvaluation> {
  const startedAt = performance.now();
  const accounting = zeroAccounting();
  const engine = new CortexEngine({
    dbPath: ":memory:",
    ...(stack.embedder ? { embedder: stack.embedder } : {}),
    ...(stack.reranker ? { reranker: stack.reranker } : {}),
    ...(stack.decomposer ? { queryDecomposer: stack.decomposer } : {}),
    embedConcurrency: 8,
  });
  try {
    const human = generateKeypair(`human:beir:${datasetId}:${unit.id}`, "human");
    const extractor = generateKeypair(
      `agent:beir:${datasetId}:${unit.id}`,
      "agent",
      "machine-benchmark",
      human.principalId,
    );
    engine.registerPrincipal(human);
    engine.registerPrincipal(extractor);
    const scopeId = `scope:beir:${datasetId}:${unit.id}`;
    engine.createScope(
      {
        id: scopeId,
        name: `BEIR ${datasetId}/${unit.id}`,
        kind: "private",
      },
      human,
    );

    const ingestStartedAt = performance.now();
    const evidenceToDoc = new Map<string, string>();
    const docToEvidence = new Map<string, string>();
    const batchSize = 256;
    for (let start = 0; start < unit.corpus.length; start += batchSize) {
      const docs = unit.corpus.slice(start, start + batchSize);
      const inputs = docs.map((doc) => {
        const content = `${doc.title}\n${doc.text}`.trim();
        return {
          scopeId,
          content: content.length > 0 ? content : doc.id,
          sourceUri: `beir://${encodeURIComponent(datasetId)}/${encodeURIComponent(unit.id)}/${encodeURIComponent(doc.id)}`,
          sourceClass: "benchmark:beir",
          assertedBy: extractor.principalId,
          integrity: "verified_internal" as const,
          cryptoShred: false,
          metadata: {
            beirDataset: datasetId,
            beirUnit: unit.id,
            beirDocId: doc.id,
          },
        };
      });
      const result = await engine.recordEvidenceBatch(inputs, extractor);
      for (const record of [...result.records, ...result.duplicates]) {
        const metadataDocId =
          typeof record.metadata?.beirDocId === "string"
            ? record.metadata.beirDocId
            : null;
        let docId = metadataDocId;
        if (docId === null && typeof record.sourceUri === "string") {
          const parts = record.sourceUri.split("/");
          const last = parts[parts.length - 1];
          if (last) {
            try {
              docId = decodeURIComponent(last);
            } catch {
              docId = last;
            }
          }
        }
        if (docId !== null) {
          evidenceToDoc.set(record.id, docId);
          docToEvidence.set(docId, record.id);
        }
      }
    }
    engine.promoteAutoGraph(scopeId, {
      maxEntities: 800,
      maxRelations: 4_000,
      minCooccurrence: 2,
    });
    accounting.ingestMs = roundMs(performance.now() - ingestStartedAt);

    if (stack.enricher) {
      const enrichStartedAt = performance.now();
      await stack.enricher.enrichScope({
        engine,
        scopeId,
        signer: extractor,
        datasetId,
        unitId: unit.id,
        documents: unit.corpus,
        evidenceIdByDocId: docToEvidence,
      });
      accounting.enrichMs = roundMs(performance.now() - enrichStartedAt);
    }

    const queryText = new Map(unit.queries.map((query) => [query.id, query.text]));
    const rankings: Record<string, string[]> = {};
    const queryStartedAt = performance.now();
    const useDecomposer =
      stack.arm === "cortex_tier_d_full" && stack.decomposer !== undefined;
    for (const queryId of unit.judgedQueryIds) {
      const text = queryText.get(queryId) ?? "";
      try {
        const response = await engine.recall({
          scopeId,
          query: text,
          k: opts.topK,
          maxTokens: 100_000,
          rerank: stack.reranker !== undefined,
          ...(useDecomposer ? { useDecomposer: true } : {}),
        });
        accounting.rerankCalls += stack.reranker ? 1 : 0;
        accounting.llmCalls += response.stats.router?.llmCalls ?? 0;
        const ranked: string[] = [];
        const seen = new Set<string>();
        for (const item of response.items) {
          if (item.type !== "evidence") continue;
          const docId = evidenceToDoc.get(item.id);
          if (docId === undefined || seen.has(docId)) continue;
          seen.add(docId);
          ranked.push(docId);
          if (ranked.length >= opts.topK) break;
        }
        rankings[queryId] = ranked;
      } catch {
        accounting.failedCases += 1;
        rankings[queryId] = [];
      }
    }
    accounting.queryMs = roundMs(performance.now() - queryStartedAt);
    accounting.embedTexts =
      (stack.embedder ? unit.corpus.length + unit.judgedQueryIds.length : 0);
    accounting.wallMs = roundMs(performance.now() - startedAt);

    const qrelsRecord: Record<string, Record<string, number>> = {};
    const judgedSet = new Set(unit.judgedQueryIds);
    for (const qrel of unit.qrels) {
      if (!judgedSet.has(qrel.queryId)) continue;
      const docs = qrelsRecord[qrel.queryId] ?? {};
      docs[qrel.docId] = Math.max(docs[qrel.docId] ?? 0, qrel.relevance);
      qrelsRecord[qrel.queryId] = docs;
    }
    const metrics = computeBeirMetrics(qrelsRecord, rankings, {
      seed: opts.bootstrapSeed,
      resamples: opts.bootstrapResamples,
      ndcgGainMode: opts.ndcgGainMode,
      ignoreIdenticalIds: opts.ignoreIdenticalIds,
    });
    return { metrics, rankings, accounting };
  } finally {
    engine.close();
  }
}

function emptyMetricsSummary(
  options: {
    seed: number;
    resamples: number;
    ndcgGainMode: BeirNdcgGainMode;
  },
): BeirMetricsSummary {
  return computeBeirMetrics({}, {}, {
    seed: options.seed,
    resamples: options.resamples,
    ndcgGainMode: options.ndcgGainMode,
  });
}

function bootstrapMacroCi95(
  unitMetricsList: readonly BeirMetricsSummary[],
  metricName: BeirMetricName,
  opts: { seed: number; resamples: number },
): BeirCi95 {
  if (unitMetricsList.length === 0) return [0, 0];
  const units = unitMetricsList.map((metrics) =>
    metrics.queryIds.map(
      (queryId) => metrics.perQuery[queryId]?.[metricName] ?? 0,
    ),
  );
  const rng = createMulberry32(opts.seed);
  const resamples = Math.max(1, Math.trunc(opts.resamples));
  const samples = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let macroSum = 0;
    for (const values of units) {
      const n = values.length;
      if (n === 0) continue;
      let sum = 0;
      for (let i = 0; i < n; i += 1) {
        const index = Math.floor(rng() * n);
        sum += values[index] ?? 0;
      }
      macroSum += sum / n;
    }
    samples[r] = macroSum / units.length;
  }
  samples.sort((a, b) => a - b);
  return [quantileSorted(samples, 0.025), quantileSorted(samples, 0.975)];
}

/**
 * CQADupStack aggregation: every subforum is averaged EQUALLY into one
 * CQADupStack score (never query-micro-averaged across uneven subforum
 * sizes). For a normal single-unit dataset this is just that unit's metrics.
 */
function aggregateDatasetMetrics(
  unitResults: readonly BeirArmUnitResult[],
  options: { seed: number; resamples: number; ndcgGainMode: BeirNdcgGainMode },
): BeirMetricsSummary {
  if (unitResults.length === 1 && unitResults[0]) {
    return unitResults[0].metrics;
  }
  if (unitResults.length === 0) {
    return emptyMetricsSummary(options);
  }
  const unitMetrics = unitResults.map((row) => row.metrics);
  const aggregateMetric: Record<BeirMetricName, number> = {
    ndcg_cut_10: 0,
    ndcg_cut_10_trec_eval: 0,
    ndcg_cut_10_exponential: 0,
    recall_10: 0,
    recall_100: 0,
    mrr_10: 0,
    map_100: 0,
  };
  for (const name of BEIR_METRIC_NAMES) {
    let sum = 0;
    for (const metrics of unitMetrics) {
      sum += metrics[name];
    }
    aggregateMetric[name] = sum / unitMetrics.length;
  }
  const ci95 = emptyCi95();
  for (const name of BEIR_METRIC_NAMES) {
    ci95[name] = bootstrapMacroCi95(unitMetrics, name, {
      seed: options.seed,
      resamples: options.resamples,
    });
  }
  const perQuery: Record<string, BeirQueryMetrics> = {};
  const perQueryNdcg10: Record<string, number> = {};
  const prefixedIds: string[] = [];
  for (const row of unitResults) {
    for (const queryId of row.metrics.queryIds) {
      const key = `${row.unitId}/${queryId}`;
      prefixedIds.push(key);
      const metrics = row.metrics.perQuery[queryId];
      if (metrics) {
        perQuery[key] = { ...metrics, queryId: key };
        perQueryNdcg10[key] = metrics.ndcg_cut_10;
      }
    }
  }
  return {
    n: prefixedIds.length,
    queryIds: prefixedIds,
    ndcg_cut_10: aggregateMetric.ndcg_cut_10,
    ndcg_cut_10_trec_eval: aggregateMetric.ndcg_cut_10_trec_eval,
    ndcg_cut_10_exponential: aggregateMetric.ndcg_cut_10_exponential,
    recall_10: aggregateMetric.recall_10,
    recall_100: aggregateMetric.recall_100,
    mrr_10: aggregateMetric.mrr_10,
    map_100: aggregateMetric.map_100,
    ci95,
    perQuery,
    perQueryNdcg10,
    ndcgGainMode: options.ndcgGainMode,
    bootstrap: { seed: options.seed, resamples: options.resamples },
  };
}

function modelRoleInput(
  model: string,
  degradedReason: string | undefined,
): ModelRoleInput {
  if (degradedReason) {
    return { model, degraded: true, degradedReason };
  }
  return model;
}

function buildManifestModels(
  primary: BeirArmResult | undefined,
  override: BenchmarkModelsInput | undefined,
): BenchmarkModelsInput {
  if (override) return override;
  const model = primary?.model;
  const degradedRoles = model?.degradedRoles ?? {};
  return {
    embedder: modelRoleInput(
      model?.embedder ?? "bm25-okapi",
      degradedRoles.embedder,
    ),
    embedderDim: model?.embedderDim ?? 0,
    reranker: modelRoleInput(
      model?.reranker ?? "none:retrieval-only",
      degradedRoles.reranker,
    ),
    ingestModel: modelRoleInput(
      model?.enricher ?? "none:ingest",
      degradedRoles.ingestModel,
    ),
    decomposerModel: modelRoleInput(
      model?.decomposer ?? "none:no-decomposer",
      degradedRoles.decomposerModel,
    ),
    readerModel: "none:retrieval-only",
    judgeModel: "none:retrieval-only",
  };
}

function upstreamRefForDataset(dataset: LoadedBeirDataset): string {
  if (dataset.metadata) {
    if (dataset.metadata.accessStatus === "public" && dataset.metadata.url) {
      return dataset.metadata.url;
    }
    return dataset.metadata.reproductionUrl ?? dataset.metadata.homepage;
  }
  return `local:${dataset.datasetId}`;
}

/**
 * Run the selected fair baseline arms on the exact same dataset, emit paired
 * arm comparisons, and build + verify a `cortex/benchmark-manifest@1`.
 */
export async function runBeirEvaluation(
  datasetInput: LoadedBeirDataset | string,
  options: RunBeirEvaluationOptions = {},
): Promise<BeirEvaluationResult> {
  const arms = options.arms && options.arms.length > 0
    ? [...options.arms]
    : (["bm25", "cortex_tier_a"] as BeirArm[]);
  const seenArms = new Set<string>();
  for (const arm of arms) {
    if (!isBeirArm(arm)) {
      throw new Error(
        `unknown BEIR arm "${arm}"; allowed arms: ${BEIR_ARMS.join(", ")}`,
      );
    }
    if (seenArms.has(arm)) {
      throw new Error(`duplicate BEIR arm "${arm}"`);
    }
    seenArms.add(arm);
  }

  const loaded = typeof datasetInput === "string"
    ? await loadBeirDataset(datasetInput, {
        split: options.split,
        ...(options.datasetId ? { datasetId: options.datasetId } : {}),
      })
    : datasetInput;

  const seed = options.seed ?? BEIR_DEFAULT_BOOTSTRAP_SEED;
  const resamples = Math.max(
    1,
    Math.trunc(options.resamples ?? BEIR_DEFAULT_BOOTSTRAP_RESAMPLES),
  );
  const ndcgGainMode = options.ndcgGainMode ?? "linear";
  const ignoreIdenticalIds = options.ignoreIdenticalIds !== false;
  const topK = Math.max(10, Math.trunc(options.topK ?? 100));
  const envConfig = options.envConfig ?? readBeirEnvConfig(options.env ?? process.env);
  const baselineArm =
    options.baselineArm ??
    (arms.includes("bm25") ? "bm25" : arms[0]!);
  if (!seenArms.has(baselineArm)) {
    throw new Error(`baselineArm "${baselineArm}" is not in the requested arms`);
  }
  const primaryArm =
    options.primaryArm ??
    (arms.includes("cortex_tier_a")
      ? "cortex_tier_a"
      : arms.find((arm) => arm !== "bm25") ?? arms[0]!);
  if (!seenArms.has(primaryArm)) {
    throw new Error(`primaryArm "${primaryArm}" is not in the requested arms`);
  }

  const armResults: Partial<Record<BeirArm, BeirArmResult>> = {};
  const totalAccounting = zeroAccounting();
  const runStartedAt = performance.now();

  for (const arm of arms) {
    const stack = await resolveArmStack(arm, loaded.datasetId, options, envConfig);
    const armAccumulator = zeroAccounting();
    const perUnit: BeirArmUnitResult[] = [];
    for (const unit of loaded.units) {
      const unitEval =
        arm === "bm25"
          ? await evaluateBm25Unit(unit, {
              topK,
              ...(options.bm25 ? { bm25: options.bm25 } : {}),
              bootstrapSeed: seed,
              bootstrapResamples: resamples,
              ndcgGainMode,
              ignoreIdenticalIds,
            })
          : await evaluateCortexUnit(unit, loaded.datasetId, stack, {
              topK,
              bootstrapSeed: seed,
              bootstrapResamples: resamples,
              ndcgGainMode,
              ignoreIdenticalIds,
            });
      addAccounting(armAccumulator, unitEval.accounting);
      perUnit.push({
        unitId: unit.id,
        n: unitEval.metrics.n,
        metrics: unitEval.metrics,
      });
    }
    const metrics = aggregateDatasetMetrics(perUnit, {
      seed,
      resamples,
      ndcgGainMode,
    });
    const perQueryNdcg10: Record<string, number> = {};
    if (loaded.isCqadupstack) {
      for (const unitResult of perUnit) {
        for (const [queryId, score] of Object.entries(unitResult.metrics.perQueryNdcg10)) {
          perQueryNdcg10[`${unitResult.unitId}/${queryId}`] = score;
        }
      }
    } else {
      for (const [queryId, score] of Object.entries(metrics.perQueryNdcg10)) {
        perQueryNdcg10[queryId] = score;
      }
    }
    const armResult: BeirArmResult = {
      arm,
      metrics,
      perUnit,
      perQueryNdcg10,
      model: {
        embedder: stack.embedderId,
        embedderDim: stack.embedderDim,
        reranker: stack.rerankerId,
        enricher: stack.enricherId,
        decomposer: stack.decomposerId,
        degradedRoles: stack.degradedRoles,
      },
      accounting: armAccumulator,
    };
    armResults[arm] = armResult;
    addAccounting(totalAccounting, armAccumulator);
  }
  totalAccounting.wallMs = roundMs(performance.now() - runStartedAt);

  const baselineResult = armResults[baselineArm];
  if (!baselineResult) throw new Error(`baseline arm ${baselineArm} produced no result`);
  const comparisons: BeirArmComparison[] = [];
  for (const arm of arms) {
    if (arm === baselineArm) continue;
    const candidate = armResults[arm];
    if (!candidate) continue;
    const comparison = compareBeirPairedScores(
      baselineResult.perQueryNdcg10,
      candidate.perQueryNdcg10,
      { seed, resamples },
    );
    comparisons.push({ arm, baselineArm, ...comparison });
  }
  const comparisonByArm = new Map(comparisons.map((row) => [row.arm, row]));

  /* ---------------------------- manifest ---------------------------- */
  const manifestOptions = options.manifest ?? {};
  const environment =
    manifestOptions.environment ?? detectEnvironment();
  const executedAt =
    manifestOptions.executedAt ?? new Date().toISOString();
  const gitCommit = manifestOptions.gitCommit ?? "working-tree";
  const gitDirty = manifestOptions.gitDirty ?? true;
  const cortexVersion =
    manifestOptions.cortexVersion ?? readCortexVersion();
  const primaryResult = armResults[primaryArm];
  const status: BenchmarkRunStatus =
    manifestOptions.status ??
    (totalAccounting.failedCases > 0 ? "partial" : "complete");

  const fixture = manifestOptions.flags?.fixture === true || options.flags?.fixture === true;
  const origin = fixture ? "cortex_authored" : "external";
  const datasetReceipt: DatasetReceipt = {
    id: loaded.datasetId,
    origin,
    upstreamRef: fixture ? "cortex://evals/external-bench/src/runner.ts#fixture-beir" : upstreamRefForDataset(loaded),
    license: loaded.metadata?.license ?? "local-fixture",
    accessStatus: loaded.metadata?.accessStatus ?? "local_fixture",
    contentSha256: loaded.contentSha256,
    splitHash: loaded.splitHash,
    splitRule: fixture ? "Cortex-authored local fixture; not an official BEIR split" : loaded.isCqadupstack
      ? `official BEIR qrels/${loaded.split}.tsv; all judged queries over entire corpus; 12 subforums equally averaged into one CQADupStack score`
      : `official BEIR qrels/${loaded.split}.tsv; all judged queries over entire corpus; zero query/document slicing`,
    nDocuments: loaded.nDocuments,
    nQueries: loaded.nQueries,
  };

  const suites: SuiteResultReceipt[] = arms.map((arm) => {
    const armResult = armResults[arm];
    if (!armResult) {
      return {
        id: `beir/${loaded.datasetId}/${arm}`,
        origin,
        n: loaded.nQueries,
        primaryMetric: "ndcg_cut_10",
        score: 0,
        status: "failed" as const,
      };
    }
    const comparison = comparisonByArm.get(arm);
    const suite: SuiteResultReceipt = {
      id: `beir/${loaded.datasetId}/${arm}`,
      origin,
      n: armResult.metrics.n,
      primaryMetric: "ndcg_cut_10",
      score: armResult.metrics.ndcg_cut_10,
      ci95: [
        armResult.metrics.ci95.ndcg_cut_10[0],
        armResult.metrics.ci95.ndcg_cut_10[1],
      ],
      status:
        armResult.accounting.failedCases > 0 ? "partial" : "complete",
      ...(comparison
        ? {
            wins: comparison.wins,
            losses: comparison.losses,
            ties: comparison.ties,
          }
        : {}),
    };
    return suite;
  });

  const flags: Record<string, BenchmarkFlagValue> = {
    arms: arms.join(","),
    baselineArm,
    primaryArm,
    topK,
    ndcgGainMode,
    bm25K1: options.bm25?.k1 ?? BEIR_BM25_DEFAULTS.k1,
    bm25B: options.bm25?.b ?? BEIR_BM25_DEFAULTS.b,
    cqadupstackSubforums: loaded.isCqadupstack ? CQADUPSTACK_SUBFORUMS.length : 0,
    ...(manifestOptions.flags ?? {}),
    ...(options.flags ?? {}),
    ...(fixture ? { fixture: true } : {}),
  };

  const manifest = buildBenchmarkManifest({
    gitCommit,
    gitDirty,
    cortexVersion,
    executedAt,
    profile: manifestOptions.profile ?? "external",
    status,
    datasets: [datasetReceipt],
    models: buildManifestModels(primaryResult, manifestOptions.models),
    flags,
    environment,
    seeds: { bootstrapSeed: seed, samplingSeed: seed, resamples },
    accounting: totalAccounting,
    suites,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `BEIR run produced an invalid ${BENCHMARK_MANIFEST_SCHEMA}: ${verification.errors.join("; ")}`,
    );
  }

  return {
    datasetId: loaded.datasetId,
    split: loaded.split,
    nDocuments: loaded.nDocuments,
    nQueries: loaded.nQueries,
    primaryArm,
    baselineArm,
    arms: armResults,
    armOrder: arms,
    comparisons,
    accounting: totalAccounting,
    manifest,
    manifestVerification: verification,
  };
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

export interface BeirCliOptions {
  dataset: string;
  cacheDir: string;
  datasetDir?: string;
  split: BeirSplit;
  arms: BeirArm[];
  out?: string;
  baselineArm?: BeirArm;
  primaryArm?: BeirArm;
  topK: number;
  help: boolean;
}

export const BEIR_CLI_USAGE = [
  "Full official BEIR adapter — Cortex Wave 48 external benchmarks",
  "",
  "Usage: bun run evals/external-bench/src/beir.ts --dataset scifact --cache-dir <dir> --arms bm25,cortex_tier_a --out <file.json>",
  "",
  "  --dataset <id>        BEIR dataset id (default: scifact)",
  "  --cache-dir <dir>     Dataset cache root; dataset lives at <cache>/<dataset> (default: $CORTEX_BENCH_CACHE_DIR or ~/.local/state/cortex-bench-cache)",
  "  --dataset-dir <dir>   Explicit extracted dataset directory (overrides cache path)",
  "  --split <split>       qrels split: test|dev|train (default: test)",
  "  --arms <a,b,...>      Comma-separated arms: bm25,cortex_tier_a,cortex_tier_b,cortex_tier_c,cortex_tier_d_graph_only,cortex_tier_d_full (default: bm25,cortex_tier_a)",
  "  --baseline <arm>      Baseline arm for paired comparisons (default: bm25 when present, else first arm)",
  "  --primary <arm>       Primary arm represented in manifest models (default: cortex_tier_a when present, else first non-bm25 arm)",
  "  --topk <n>            Ranking depth per query (default: 100)",
  "  --out <file>          Write JSON result (including verified manifest); omit to print JSON to stdout",
  "  --help                Show this help",
].join("\n");

export function parseBeirCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): BeirCliOptions {
  const cacheDir =
    env.CORTEX_BENCH_CACHE_DIR?.trim() ||
    join(homedir(), ".local", "state", "cortex-bench-cache");
  const options: BeirCliOptions = {
    dataset: "scifact",
    cacheDir,
    split: "test",
    arms: ["bm25", "cortex_tier_a"],
    topK: 100,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const nextValue = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`missing value for ${arg}`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--dataset":
        options.dataset = nextValue().trim();
        break;
      case "--cache-dir":
      case "--cache":
        options.cacheDir = nextValue().trim();
        break;
      case "--dataset-dir":
        options.datasetDir = nextValue().trim();
        break;
      case "--split": {
        const split = nextValue().trim();
        if (split !== "test" && split !== "dev" && split !== "train") {
          throw new Error(`--split must be test, dev or train (got "${split}")`);
        }
        options.split = split;
        break;
      }
      case "--arms": {
        const raw = nextValue();
        const parsed = raw
          .split(",")
          .map((value) => value.trim())
          .filter((value) => value.length > 0);
        if (parsed.length === 0) throw new Error("--arms needs at least one arm");
        for (const arm of parsed) {
          if (!isBeirArm(arm)) {
            throw new Error(
              `unknown arm "${arm}"; allowed: ${BEIR_ARMS.join(", ")}`,
            );
          }
        }
        options.arms = parsed as BeirArm[];
        break;
      }
      case "--out":
        options.out = nextValue().trim();
        break;
      case "--baseline": {
        const arm = nextValue().trim();
        if (!isBeirArm(arm)) throw new Error(`unknown baseline arm "${arm}"`);
        options.baselineArm = arm;
        break;
      }
      case "--primary": {
        const arm = nextValue().trim();
        if (!isBeirArm(arm)) throw new Error(`unknown primary arm "${arm}"`);
        options.primaryArm = arm;
        break;
      }
      case "--topk": {
        const raw = nextValue();
        const parsed = Number.parseInt(raw, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`--topk must be a positive integer (got "${raw}")`);
        }
        options.topK = parsed;
        break;
      }
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        if (arg.startsWith("--dataset=")) {
          options.dataset = arg.slice("--dataset=".length).trim();
          break;
        }
        if (arg.startsWith("--cache-dir=")) {
          options.cacheDir = arg.slice("--cache-dir=".length).trim();
          break;
        }
        if (arg.startsWith("--arms=")) {
          const parsed = arg
            .slice("--arms=".length)
            .split(",")
            .map((value) => value.trim())
            .filter((value) => value.length > 0);
          for (const arm of parsed) {
            if (!isBeirArm(arm)) {
              throw new Error(`unknown arm "${arm}"; allowed: ${BEIR_ARMS.join(", ")}`);
            }
          }
          if (parsed.length > 0) options.arms = parsed as BeirArm[];
          break;
        }
        throw new Error(`unknown flag ${arg}`);
    }
  }
  return options;
}

function gitInfo(): { gitCommit: string; gitDirty: boolean } {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "..", "..", "..");
  const commitRun = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const statusRun = spawnSync("git", ["status", "--porcelain"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const gitCommit =
    commitRun.status === 0 && (commitRun.stdout ?? "").trim().length > 0
      ? (commitRun.stdout ?? "").trim()
      : "unknown";
  const statusOutput = statusRun.status === 0 ? (statusRun.stdout ?? "") : "";
  return { gitCommit, gitDirty: statusRun.status !== 0 || statusOutput.trim().length > 0 };
}

export async function runBeirCli(argv: readonly string[]): Promise<number> {
  const options = parseBeirCliArgs(argv);
  if (options.help) {
    console.log(BEIR_CLI_USAGE);
    return 0;
  }
  const datasetDir = options.datasetDir ?? join(options.cacheDir, options.dataset);
  if (!existsSync(datasetDir)) {
    const metadata = getBeirDatasetMetadata(options.dataset);
    const hint = metadata
      ? metadata.accessStatus === "public" && metadata.url
        ? `download and extract ${metadata.url} (md5 ${metadata.md5 ?? "n/a"}) into ${datasetDir}`
        : `access-restricted; follow ${metadata.reproductionUrl ?? metadata.homepage}`
      : "extract the BEIR dataset there";
    throw new Error(`BEIR dataset directory not found: ${datasetDir} — ${hint}`);
  }
  const dataset = await loadBeirDataset(datasetDir, {
    datasetId: options.dataset,
    split: options.split,
  });
  const git = gitInfo();
  const result = await runBeirEvaluation(dataset, {
    arms: options.arms,
    ...(options.baselineArm ? { baselineArm: options.baselineArm } : {}),
    ...(options.primaryArm ? { primaryArm: options.primaryArm } : {}),
    topK: options.topK,
    manifest: {
      gitCommit: git.gitCommit,
      gitDirty: git.gitDirty,
      cortexVersion: readCortexVersion(),
      executedAt: new Date().toISOString(),
      profile: "external",
      status: "complete",
    },
  });
  const payload = JSON.stringify(result, null, 2);
  if (options.out) {
    const outPath = resolve(options.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${payload}\n`, "utf8");
    const lines = [
      `BEIR ${result.datasetId} (${result.split}): ${result.nQueries} judged queries / ${result.nDocuments} docs`,
      ...result.armOrder.map((arm) => {
        const armResult = result.arms[arm];
        return armResult
          ? `  ${arm}: ndcg_cut_10=${armResult.metrics.ndcg_cut_10.toFixed(4)} recall@100=${armResult.metrics.recall_100.toFixed(4)} mrr@10=${armResult.metrics.mrr_10.toFixed(4)}`
          : `  ${arm}: failed`;
      }),
      `  manifest: ${result.manifest.manifestSha256} (verified=${result.manifestVerification.ok})`,
      `  wrote ${outPath}`,
    ];
    console.log(lines.join("\n"));
  } else {
    console.log(payload);
  }
  return 0;
}

if (import.meta.main) {
  runBeirCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`beir: ${message}`);
      process.exit(1);
    });
}
