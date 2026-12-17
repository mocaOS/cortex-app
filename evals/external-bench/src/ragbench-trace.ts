#!/usr/bin/env bun
/**
 * RAGBench / TRACe adapter (Wave 48, Priority 2).
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 * Registry entry: `ragbench_trace` (external citation/grounding benchmark,
 * 12 component datasets across 5 domains).
 *
 * Official protocol pins (`galileo-ai/ragbench`, CC BY 4.0):
 *   - 12 component datasets, 5 domains (general, healthcare, legal, finance,
 *     customer_service).
 *   - Four official TRACe metrics at sentence/span granularity:
 *       Utilization  — fraction of retrieved context sentences utilized in the
 *                      response.
 *       Relevance    — fraction of retrieved context sentences relevant to the
 *                      query.
 *       Adherence    — boolean/rate whether ALL response sentences are grounded
 *                      in retrieved context (official binary adherence plus the
 *                      grounded-response rate).
 *       Completeness — fraction of relevant context sentences actually utilized.
 *   - Sentence-level judgments are delegated to a pluggable `TraceJudge`
 *     (live runs use the pinned RAGBench/GPT-4-aligned judge; hermetic unit
 *     tests use deterministic fixtures or the built-in lexical judge).
 *   - Emits a verified `cortex/benchmark-manifest@1`.
 *
 * Caveats logged on every run:
 *   - Upstream RAGBench annotations are GPT-4-generated, not human gold.
 *     DelucionQA human validation reported adherence F1 0.96 and relevance
 *     agreement 0.76 (RAGBench paper).
 *   - TRACe measures grounding and context use, NOT factual correctness.
 *
 * Zero new CORTEX_* environment variables are read or written.
 */

import { cpus, totalmem } from "node:os";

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
  DEFAULT_RESAMPLES,
  DEFAULT_SEED,
  meanBootstrapCi95,
} from "../../credibility/src/stats.ts";

/* ------------------------------------------------------------- constants */

export const RAGBENCH_UPSTREAM = "galileo-ai/ragbench";
export const RAGBENCH_DATASET_URL = "https://huggingface.co/datasets/galileo-ai/ragbench";
export const RAGBENCH_LICENSE =
  "CC BY 4.0 (RAGBench dataset card; upstream source datasets may carry additional terms)";
export const RAGBENCH_COMPONENT_DATASET_COUNT = 12;

export type RagbenchDomain =
  | "general"
  | "healthcare"
  | "legal"
  | "finance"
  | "customer_service";

export const RAGBENCH_DOMAINS: readonly RagbenchDomain[] = [
  "general",
  "healthcare",
  "legal",
  "finance",
  "customer_service",
];

export type RagbenchDatasetId =
  | "covidqa"
  | "cuad"
  | "delucionqa"
  | "emanual"
  | "finqa"
  | "hotpotqa"
  | "nfcorpus"
  | "pubmedqa"
  | "squad"
  | "tat_qa"
  | "touche2020"
  | "triviaqa";

export interface RagbenchDatasetSpec {
  id: RagbenchDatasetId;
  domain: RagbenchDomain;
  upstreamSource: string;
}

/** The 12 RAGBench component datasets grouped across 5 domains. */
export const RAGBENCH_DATASETS: readonly RagbenchDatasetSpec[] = [
  { id: "hotpotqa", domain: "general", upstreamSource: "HotpotQA (multi-hop QA)" },
  { id: "squad", domain: "general", upstreamSource: "SQuAD" },
  { id: "triviaqa", domain: "general", upstreamSource: "TriviaQA" },
  { id: "nfcorpus", domain: "general", upstreamSource: "NFCorpus (bio-medical retrieval)" },
  { id: "touche2020", domain: "general", upstreamSource: "Webis-Touche2020 (argument retrieval)" },
  { id: "covidqa", domain: "healthcare", upstreamSource: "CovidQA" },
  { id: "pubmedqa", domain: "healthcare", upstreamSource: "PubMedQA" },
  { id: "cuad", domain: "legal", upstreamSource: "CUAD (contract review)" },
  { id: "finqa", domain: "finance", upstreamSource: "FinQA" },
  { id: "tat_qa", domain: "finance", upstreamSource: "TAT-QA" },
  { id: "delucionqa", domain: "customer_service", upstreamSource: "DelucionQA" },
  { id: "emanual", domain: "customer_service", upstreamSource: "EManual" },
] as const;

export const RAGBENCH_DATASET_IDS: readonly RagbenchDatasetId[] =
  RAGBENCH_DATASETS.map((dataset) => dataset.id);

const RAGBENCH_DATASET_BY_ID = new Map<RagbenchDatasetId, RagbenchDatasetSpec>(
  RAGBENCH_DATASETS.map((dataset) => [dataset.id, dataset]),
);

export function getRagbenchDatasetSpec(id: RagbenchDatasetId): RagbenchDatasetSpec {
  const spec = RAGBENCH_DATASET_BY_ID.get(id);
  if (!spec) throw new Error(`unknown RAGBench dataset id: ${String(id)}`);
  return spec;
}

export const RAGBENCH_TRACE_CAVEATS = [
  "Upstream RAGBench annotations are GPT-4-generated, not human gold; DelucionQA human validation reported adherence F1 0.96 and relevance agreement 0.76 (RAGBench paper).",
  "TRACe measures grounding and context use, not factual correctness: a grounded, relevant response can still be factually wrong.",
  "TRACe consists of Utilization, Relevance, Adherence and Completeness; all four require a generated response and a judge, so this is not judge-free — pin reader and judge models/revisions and the scoring implementation.",
  "Adherence is reported both as the official binary all-response-sentences-grounded indicator and as the grounded-response-sentence rate.",
  "Report all four TRACe dimensions separately; a single aggregate can hide completeness or adherence regressions.",
  "RAGBench aggregates existing datasets with mixed upstream source terms; verify per-domain/per-source licenses before redistribution.",
  "Pin the split/config and context formatting; response-level scoring depends on prompt and retrieved-context formatting.",
] as const;

/* --------------------------------------------------------- sentence split */

const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+/u;

export function splitTraceSentences(text: string): string[] {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  const sentences: string[] = [];
  for (const line of normalized.split(/\n+/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    for (const part of trimmed.split(SENTENCE_SPLIT_RE)) {
      const sentence = part.trim();
      if (sentence.length > 0) sentences.push(sentence);
    }
  }
  return sentences;
}

/* ------------------------------------------------------------ TRACe judge */

/**
 * Sentence/span-level judge for TRACe. Live runs plug in the pinned
 * RAGBench/GPT-4-aligned scorer; unit tests plug deterministic fixtures.
 */
export interface TraceJudge {
  id?: string;
  relevance(query: string, contextSentence: string): boolean | Promise<boolean>;
  utilization(
    contextSentence: string,
    responseSentences: readonly string[],
  ): boolean | Promise<boolean>;
  grounding(
    responseSentence: string,
    contextSentences: readonly string[],
  ): boolean | Promise<boolean>;
}

const TRACE_TOKEN_RE = /[\p{L}\p{N}]+/gu;

function traceTokens(text: string): string[] {
  const source = String(text ?? "").toLowerCase();
  return source.match(TRACE_TOKEN_RE) ?? [];
}

function sharedTokenCount(haystack: readonly string[], needle: readonly string[]): number {
  const haySet = new Set(haystack);
  let shared = 0;
  for (const token of new Set(needle)) {
    if (haySet.has(token)) shared += 1;
  }
  return shared;
}

export interface LexicalTraceJudgeOptions {
  id?: string;
  minSharedTokens?: number;
}

/**
 * Deterministic lexical-overlap judge for offline/synthetic TRACe runs. Not a
 * substitute for the pinned official judge; report its id in every manifest.
 */
export function createLexicalTraceJudge(
  options: LexicalTraceJudgeOptions = {},
): TraceJudge {
  const minShared = Math.max(1, Math.floor(options.minSharedTokens ?? 1));
  return {
    id: options.id ?? `lexical-overlap-v1(minShared=${minShared})`,
    relevance(query, contextSentence) {
      const shared = sharedTokenCount(traceTokens(contextSentence), traceTokens(query));
      return shared >= minShared;
    },
    utilization(contextSentence, responseSentences) {
      const contextTokens = traceTokens(contextSentence);
      for (const sentence of responseSentences) {
        const shared = sharedTokenCount(contextTokens, traceTokens(sentence));
        if (shared >= minShared) return true;
      }
      return false;
    },
    grounding(responseSentence, contextSentences) {
      const responseTokens = traceTokens(responseSentence);
      for (const sentence of contextSentences) {
        const shared = sharedTokenCount(traceTokens(sentence), responseTokens);
        if (shared >= minShared) return true;
      }
      return false;
    },
  };
}

/* -------------------------------------------------------------- scoring */

export interface TraceExample {
  id: string;
  query: string;
  /** Retrieved context sentences/spans (one sentence or span per entry). */
  retrievedContext: readonly string[];
  response: string;
}

export interface TraceExampleScore {
  exampleId: string;
  dataset: RagbenchDatasetId;
  domain: RagbenchDomain;
  contextSentenceCount: number;
  relevantContextCount: number;
  utilizedContextCount: number;
  relevantUtilizedContextCount: number;
  responseSentenceCount: number;
  groundedResponseCount: number;
  utilization: number;
  relevance: number;
  /** Official adherence: 1 iff there is a response and ALL sentences grounded. */
  adherence: number;
  /** Fraction of response sentences grounded in retrieved context. */
  adherenceRate: number;
  completeness: number;
}

export interface ScoreTraceExampleParams {
  dataset: RagbenchDatasetId;
  example: TraceExample;
  judge: TraceJudge;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function validateTraceJudge(judge: TraceJudge): string {
  if (!judge || typeof judge !== "object") {
    throw new Error("RAGBench TRACe requires a TraceJudge object");
  }
  for (const method of ["relevance", "utilization", "grounding"] as const) {
    if (typeof judge[method] !== "function") {
      throw new Error(`RAGBench TRACe judge must implement ${method}()`);
    }
  }
  return typeof judge.id === "string" && judge.id.trim().length > 0
    ? judge.id.trim()
    : "unnamed_trace_judge";
}

/**
 * Score one RAGBench example with the four official TRACe metrics at
 * sentence/span granularity.
 */
export async function scoreTraceExample(
  params: ScoreTraceExampleParams,
): Promise<TraceExampleScore> {
  const spec = getRagbenchDatasetSpec(params.dataset);
  const example = params.example;
  if (!example || typeof example.query !== "string" || typeof example.response !== "string") {
    throw new Error(`RAGBench ${spec.id}: example requires query and response strings`);
  }
  if (!Array.isArray(example.retrievedContext)) {
    throw new Error(`RAGBench ${spec.id} example ${example.id}: retrievedContext must be an array`);
  }
  const contextSentences = example.retrievedContext.filter(
    (sentence) => typeof sentence === "string" && sentence.trim().length > 0,
  );
  const responseSentences = splitTraceSentences(example.response);
  const judge = params.judge;

  let relevantContextCount = 0;
  let utilizedContextCount = 0;
  let relevantUtilizedContextCount = 0;
  for (const contextSentence of contextSentences) {
    const relevant = Boolean(
      await Promise.resolve(judge.relevance(example.query, contextSentence)),
    );
    const utilized = Boolean(
      await Promise.resolve(judge.utilization(contextSentence, responseSentences)),
    );
    if (relevant) relevantContextCount += 1;
    if (utilized) utilizedContextCount += 1;
    if (relevant && utilized) relevantUtilizedContextCount += 1;
  }

  let groundedResponseCount = 0;
  for (const responseSentence of responseSentences) {
    const grounded = Boolean(
      await Promise.resolve(judge.grounding(responseSentence, contextSentences)),
    );
    if (grounded) groundedResponseCount += 1;
  }

  const contextCount = contextSentences.length;
  const responseCount = responseSentences.length;
  const utilization = contextCount > 0 ? utilizedContextCount / contextCount : 0;
  const relevance = contextCount > 0 ? relevantContextCount / contextCount : 0;
  const adherence =
    responseCount > 0 && groundedResponseCount === responseCount ? 1 : 0;
  const adherenceRate = responseCount > 0 ? groundedResponseCount / responseCount : 0;
  const completeness =
    relevantContextCount > 0
      ? relevantUtilizedContextCount / relevantContextCount
      : 0;

  return {
    exampleId: example.id,
    dataset: spec.id,
    domain: spec.domain,
    contextSentenceCount: contextCount,
    relevantContextCount,
    utilizedContextCount,
    relevantUtilizedContextCount,
    responseSentenceCount: responseCount,
    groundedResponseCount,
    utilization: round6(utilization),
    relevance: round6(relevance),
    adherence,
    adherenceRate: round6(adherenceRate),
    completeness: round6(completeness),
  };
}

/* ------------------------------------------------------------ aggregation */

export interface TraceBootstrapSummary {
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

function summarize(
  values: readonly number[],
  seed: number,
  resamples: number,
): TraceBootstrapSummary {
  const result = meanBootstrapCi95(values, { seed, resamples });
  return {
    n: result.n,
    mean: result.mean,
    ci95: result.ci95,
    lowSampleWarning: result.lowSampleWarning,
  };
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export interface RagbenchDatasetEvaluation {
  dataset: RagbenchDatasetId;
  spec: RagbenchDatasetSpec;
  domain: RagbenchDomain;
  n: number;
  utilization: TraceBootstrapSummary;
  relevance: TraceBootstrapSummary;
  adherence: TraceBootstrapSummary;
  adherenceRate: TraceBootstrapSummary;
  completeness: TraceBootstrapSummary;
  examples: TraceExampleScore[];
  judgeId: string;
  seed: number;
  resamples: number;
  elapsedMs: number;
}

export interface EvaluateRagbenchDatasetParams {
  dataset: RagbenchDatasetId;
  examples: readonly TraceExample[];
  judge: TraceJudge;
  seed?: number;
  resamples?: number;
}

/**
 * Evaluate one RAGBench component dataset with the four TRACe metrics.
 */
export async function evaluateRagbenchDataset(
  params: EvaluateRagbenchDatasetParams,
): Promise<RagbenchDatasetEvaluation> {
  const spec = getRagbenchDatasetSpec(params.dataset);
  const judgeId = validateTraceJudge(params.judge);
  if (!Array.isArray(params.examples) || params.examples.length === 0) {
    throw new Error(`RAGBench ${spec.id}: evaluation requires at least one example`);
  }
  const seenIds = new Set<string>();
  for (const example of params.examples) {
    if (seenIds.has(example.id)) {
      throw new Error(`RAGBench ${spec.id}: duplicate example id ${JSON.stringify(example.id)}`);
    }
    seenIds.add(example.id);
  }
  const seed = params.seed ?? DEFAULT_SEED;
  const resamples = params.resamples ?? DEFAULT_RESAMPLES;
  const started = nowMs();
  const scores: TraceExampleScore[] = [];
  for (const example of params.examples) {
    scores.push(
      await scoreTraceExample({
        dataset: spec.id,
        example,
        judge: params.judge,
      }),
    );
  }
  const elapsedMs = Number((nowMs() - started).toFixed(3));
  return {
    dataset: spec.id,
    spec,
    domain: spec.domain,
    n: scores.length,
    utilization: summarize(scores.map((score) => score.utilization), seed, resamples),
    relevance: summarize(scores.map((score) => score.relevance), seed, resamples),
    adherence: summarize(scores.map((score) => score.adherence), seed, resamples),
    adherenceRate: summarize(scores.map((score) => score.adherenceRate), seed, resamples),
    completeness: summarize(scores.map((score) => score.completeness), seed, resamples),
    examples: scores,
    judgeId,
    seed,
    resamples,
    elapsedMs,
  };
}

export interface RagbenchDomainEvaluation {
  domain: RagbenchDomain;
  n: number;
  utilization: TraceBootstrapSummary;
  relevance: TraceBootstrapSummary;
  adherence: TraceBootstrapSummary;
  adherenceRate: TraceBootstrapSummary;
  completeness: TraceBootstrapSummary;
}

export interface RagbenchDatasetInput {
  dataset: RagbenchDatasetId;
  examples: readonly TraceExample[];
}

export interface EvaluateRagbenchParams {
  datasets: readonly RagbenchDatasetInput[];
  judge: TraceJudge;
  seed?: number;
  resamples?: number;
}

export interface RagbenchEvaluation {
  datasets: RagbenchDatasetEvaluation[];
  datasetOrder: RagbenchDatasetId[];
  domainOrder: RagbenchDomain[];
  perDomain: Record<string, RagbenchDomainEvaluation>;
  totalExamples: number;
  judgeId: string;
  caveats: readonly string[];
  seed: number;
  resamples: number;
  elapsedMs: number;
}

/**
 * Evaluate one or more RAGBench component datasets and report per-dataset plus
 * per-domain TRACe metrics. Domains are never blended into a single headline.
 */
export async function evaluateRagbench(
  params: EvaluateRagbenchParams,
): Promise<RagbenchEvaluation> {
  const judgeId = validateTraceJudge(params.judge);
  if (!Array.isArray(params.datasets) || params.datasets.length === 0) {
    throw new Error("RAGBench evaluation requires at least one dataset");
  }
  const seenDatasets = new Set<RagbenchDatasetId>();
  for (const entry of params.datasets) {
    if (seenDatasets.has(entry.dataset)) {
      throw new Error(`RAGBench evaluation has duplicate dataset ${entry.dataset}`);
    }
    seenDatasets.add(entry.dataset);
  }
  const seed = params.seed ?? DEFAULT_SEED;
  const resamples = params.resamples ?? DEFAULT_RESAMPLES;
  const started = nowMs();
  const evaluations: RagbenchDatasetEvaluation[] = [];
  for (const entry of params.datasets) {
    evaluations.push(
      await evaluateRagbenchDataset({
        dataset: entry.dataset,
        examples: entry.examples,
        judge: params.judge,
        seed,
        resamples,
      }),
    );
  }

  const byDomain = new Map<RagbenchDomain, TraceExampleScore[]>();
  for (const evaluation of evaluations) {
    const bucket = byDomain.get(evaluation.domain) ?? [];
    for (const score of evaluation.examples) bucket.push(score);
    byDomain.set(evaluation.domain, bucket);
  }
  const perDomain: Record<string, RagbenchDomainEvaluation> = {};
  const domainOrder: RagbenchDomain[] = [];
  for (const domain of RAGBENCH_DOMAINS) {
    const scores = byDomain.get(domain);
    if (!scores || scores.length === 0) continue;
    domainOrder.push(domain);
    perDomain[domain] = {
      domain,
      n: scores.length,
      utilization: summarize(scores.map((score) => score.utilization), seed, resamples),
      relevance: summarize(scores.map((score) => score.relevance), seed, resamples),
      adherence: summarize(scores.map((score) => score.adherence), seed, resamples),
      adherenceRate: summarize(scores.map((score) => score.adherenceRate), seed, resamples),
      completeness: summarize(scores.map((score) => score.completeness), seed, resamples),
    };
  }
  const elapsedMs = Number((nowMs() - started).toFixed(3));
  return {
    datasets: evaluations,
    datasetOrder: evaluations.map((evaluation) => evaluation.dataset),
    domainOrder,
    perDomain,
    totalExamples: evaluations.reduce((total, evaluation) => total + evaluation.n, 0),
    judgeId,
    caveats: RAGBENCH_TRACE_CAVEATS,
    seed,
    resamples,
    elapsedMs,
  };
}

/* --------------------------------------------------------------- manifest */

export function defaultRagbenchEnvironment(): RunEnvironmentReceipt {
  const runtime =
    typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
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

export interface RagbenchRunMetadata {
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

export interface BuildRagbenchManifestOptions {
  evaluation: RagbenchEvaluation;
  metadata: RagbenchRunMetadata;
  datasetInputs?: readonly RagbenchDatasetInput[];
}

function modelReceipt(model: string, revision?: string): ModelRoleReceipt {
  const receipt: ModelRoleReceipt = { model };
  if (revision !== undefined && revision.trim().length > 0) {
    receipt.revision = revision.trim();
  }
  return receipt;
}

function ragbenchSplitDigest(entry: {
  dataset: RagbenchDatasetId;
  examples: readonly TraceExample[];
}): string {
  return computeContentDigest({
    dataset: entry.dataset,
    examples: entry.examples
      .map((example) => ({
        id: example.id,
        querySha256: sha256Hex(example.query),
        responseSha256: sha256Hex(example.response),
        retrievedContext: example.retrievedContext.map((sentence) =>
          sha256Hex(sentence),
        ),
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
  });
}

function buildRagbenchDatasetReceipts(
  evaluation: RagbenchEvaluation,
  inputs: ReadonlyMap<RagbenchDatasetId, readonly TraceExample[]>,
): DatasetReceipt[] {
  const receipts: DatasetReceipt[] = [];
  for (const datasetEval of evaluation.datasets) {
    const examples = inputs.get(datasetEval.dataset) ?? [];
    const spec = datasetEval.spec;
    let contextSentenceTotal = 0;
    let exampleDigestRows: Array<{
      id: string;
      contextSentenceCount: number;
      responseSentenceCount: number;
    }> = [];
    for (const example of examples) {
      contextSentenceTotal += example.retrievedContext.length;
    }
    exampleDigestRows = datasetEval.examples
      .map((score) => ({
        id: score.exampleId,
        contextSentenceCount: score.contextSentenceCount,
        responseSentenceCount: score.responseSentenceCount,
      }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const contentSha256 =
      examples.length > 0
        ? computeContentDigest({
            dataset: spec.id,
            domain: spec.domain,
            examples: examples
              .map((example) => ({
                id: example.id,
                retrievedContext: example.retrievedContext.map((sentence) =>
                  sha256Hex(sentence),
                ),
              }))
              .sort((left, right) =>
                left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
              ),
          })
        : computeContentDigest({
            dataset: spec.id,
            domain: spec.domain,
            rows: exampleDigestRows,
          });
    receipts.push({
      id: `ragbench_${spec.id}`,
      origin: "external",
      upstreamRef: `${RAGBENCH_UPSTREAM} (${spec.id})`,
      license: RAGBENCH_LICENSE,
      accessStatus: "public_huggingface_ragbench",
      contentSha256,
      splitHash: ragbenchSplitDigest({ dataset: spec.id, examples }),
      splitRule:
        `RAGBench ${spec.domain} domain component dataset ${spec.id} (${spec.upstreamSource}); ` +
        `TRACe sentence/span granularity; judge=${evaluation.judgeId}; metrics=Utilization,Relevance,Adherence,Completeness`,
      nDocuments: contextSentenceTotal,
      nQueries: datasetEval.n,
    });
  }
  return receipts;
}

function traceSuite(
  id: string,
  n: number,
  primaryMetric: string,
  summary: TraceBootstrapSummary,
): SuiteResultReceipt {
  return {
    id,
    origin: "external",
    n,
    primaryMetric,
    score: summary.mean,
    ci95: summary.ci95,
    lowSampleWarning:
      summary.n < LOW_SAMPLE_N_THRESHOLD || summary.lowSampleWarning,
    status: "complete",
  };
}

function buildRagbenchSuites(evaluation: RagbenchEvaluation): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  for (const datasetEval of evaluation.datasets) {
    const id = datasetEval.dataset;
    suites.push(
      traceSuite(
        `ragbench_${id}_utilization`,
        datasetEval.n,
        "TRACe Utilization (retrieved context sentences utilized in response)",
        datasetEval.utilization,
      ),
      traceSuite(
        `ragbench_${id}_relevance`,
        datasetEval.n,
        "TRACe Relevance (retrieved context sentences relevant to query)",
        datasetEval.relevance,
      ),
      traceSuite(
        `ragbench_${id}_adherence`,
        datasetEval.n,
        "TRACe Adherence (1 iff ALL response sentences grounded)",
        datasetEval.adherence,
      ),
      traceSuite(
        `ragbench_${id}_adherence_rate`,
        datasetEval.n,
        "TRACe Adherence grounded-response rate",
        datasetEval.adherenceRate,
      ),
      traceSuite(
        `ragbench_${id}_completeness`,
        datasetEval.n,
        "TRACe Completeness (relevant context sentences utilized)",
        datasetEval.completeness,
      ),
    );
  }
  return suites;
}

/**
 * Emit a verified `cortex/benchmark-manifest@1` for a RAGBench/TRACe
 * evaluation. Throws if verification reports any error.
 */
export function buildRagbenchTraceManifest(
  options: BuildRagbenchManifestOptions,
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  if (evaluation.datasets.length === 0) {
    throw new Error("RAGBench manifest requires at least one evaluated dataset");
  }
  const inputs = new Map<RagbenchDatasetId, readonly TraceExample[]>();
  if (options.datasetInputs) {
    for (const input of options.datasetInputs) {
      inputs.set(input.dataset, input.examples);
    }
  } else {
    for (const datasetEval of evaluation.datasets) {
      inputs.set(datasetEval.dataset, []);
    }
  }
  const datasets = buildRagbenchDatasetReceipts(evaluation, inputs);
  const defaultModels: BenchmarkModelsInput = {
    embedder: modelReceipt("not_used"),
    embedderDim: 0,
    reranker: modelReceipt("not_used"),
    ingestModel: modelReceipt("not_used"),
    decomposerModel: modelReceipt("not_used"),
    readerModel: modelReceipt("not_used"),
    judgeModel: modelReceipt(evaluation.judgeId),
  };
  const models: BenchmarkModelsInput = {
    ...defaultModels,
    ...(metadata.models ?? {}),
  };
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
    dataset: RAGBENCH_UPSTREAM,
    datasets: evaluation.datasetOrder.join(","),
    domains: evaluation.domainOrder.join(","),
    componentDatasetCount: RAGBENCH_COMPONENT_DATASET_COUNT,
    domainCount: RAGBENCH_DOMAINS.length,
    judge: evaluation.judgeId,
    traceMetrics: "Utilization,Relevance,Adherence,Completeness",
    upstreamAnnotationsAreGpt4: true,
    measuresFactualCorrectness: false,
    caveats: RAGBENCH_TRACE_CAVEATS.join(" | "),
    ...(metadata.flags ?? {}),
  };
  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets,
    models,
    flags,
    environment: metadata.environment ?? defaultRagbenchEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.seed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting,
    suites: buildRagbenchSuites(evaluation),
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `RAGBench TRACe manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}
