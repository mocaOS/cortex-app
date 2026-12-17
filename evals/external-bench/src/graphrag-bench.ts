#!/usr/bin/env bun
/**
 * GraphRAG-Bench adapters (variant-pinned) for Cortex's Wave 48 external
 * benchmark campaign.
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4.
 *
 * CRITICAL name-collision disambiguation:
 * Two distinct 2025 public benchmarks are both called "GraphRAG-Bench":
 *
 *   Variant A — arXiv:2506.02404 (Xiao et al., repository
 *     `jeremycp3/GraphRAG-Bench`): 1,018 textbook questions across domains;
 *     accuracy + LLM-judged rationale; NO nDCG@10 / qrels; repository license
 *     unverified.
 *
 *   Variant B — arXiv:2506.05690 (Xiang et al., repository
 *     `GraphRAG-Bench/GraphRAG-Benchmark`): 4,072 medical/novel rows; answer
 *     generation + evidence evaluation; code MIT, dataset license unclear.
 *
 * An unqualified `"graphrag-bench"` (or any missing/unknown variant) is
 * REFUSED. Callers must pass an explicit `variant: "2506.02404" | "2506.05690"`.
 *
 * Neither variant is misrepresented as pure nDCG@10 qrel retrieval: both run
 * their actual task shape — task-typed items (fact retrieval, complex
 * reasoning, contextual summarization, creative generation) evaluated through
 * an injectable `AnswerReader` and `RationaleJudge`; Variant B additionally
 * scores evidence recall/precision when retrieval is supplied. Both emit a
 * verified `cortex/benchmark-manifest@1` with explicit license-review caveats.
 *
 * `KGQA_DEFERRED_RECORD` records WebQSP and ComplexWebQuestions as `deferred`
 * (KGQA is not currently a Cortex product claim) with a defined revisit
 * trigger.
 *
 * Zero new CORTEX_* environment variables are read or written. Importing this
 * module performs no I/O and no dataset downloads.
 */

import {
  buildBenchmarkManifest,
  computeContentDigest,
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
  wilsonCi95,
} from "../../credibility/src/stats.ts";

/* ---------------------------------------------------- variants & refusal */

export const GRAPHRAG_BENCH_VARIANTS = ["2506.02404", "2506.05690"] as const;
export type GraphRagBenchVariant = (typeof GRAPHRAG_BENCH_VARIANTS)[number];

export const GRAPHRAG_BENCH_TASK_TYPES = [
  "fact_retrieval",
  "complex_reasoning",
  "contextual_summarization",
  "creative_generation",
] as const;
export type GraphRagBenchTaskType = (typeof GRAPHRAG_BENCH_TASK_TYPES)[number];

export const GRAPHRAG_BENCH_DEFAULT_BOOTSTRAP_SEED = DEFAULT_SEED;
export const GRAPHRAG_BENCH_DEFAULT_BOOTSTRAP_RESAMPLES = DEFAULT_RESAMPLES;

export const GRAPHRAG_BENCH_NAME_COLLISION_NOTE =
  "Two distinct public benchmarks are named GraphRAG-Bench: arXiv:2506.02404 " +
  "(jeremycp3/GraphRAG-Bench, 1,018 textbook questions, accuracy + LLM-judged " +
  "rationale, no nDCG@10/qrels, repository license unverified) and " +
  "arXiv:2506.05690 (GraphRAG-Bench/GraphRAG-Benchmark, 4,072 medical/novel " +
  "rows, generation + evidence evaluation, code MIT, dataset license unclear). " +
  "An unpinned 'graphrag-bench' request is refused; always pass an explicit " +
  "variant arxiv id.";

export interface GraphRagBenchVariantMetadata {
  variant: GraphRagBenchVariant;
  arxivId: string;
  arxivUrl: string;
  leadAuthor: string;
  repository: string;
  upstreamUrl: string;
  officialRows: number;
  corpusSummary: string;
  taskShapes: readonly GraphRagBenchTaskType[];
  /** Both variants lack standard nDCG@10 qrels. */
  hasQRels: false;
  usesNdcgAt10: false;
  primaryMetrics: readonly string[];
  codeLicense: string;
  datasetLicenseStatus: "unverified" | "unclear";
  license: string;
  licenseCaveat: string;
  caveats: readonly string[];
}

export const GRAPHRAG_BENCH_VARIANT_METADATA: Readonly<
  Record<GraphRagBenchVariant, GraphRagBenchVariantMetadata>
> = {
  "2506.02404": {
    variant: "2506.02404",
    arxivId: "2506.02404",
    arxivUrl: "https://arxiv.org/abs/2506.02404",
    leadAuthor: "Xiao et al.",
    repository: "jeremycp3/GraphRAG-Bench",
    upstreamUrl: "https://github.com/jeremycp3/GraphRAG-Bench",
    officialRows: 1018,
    corpusSummary: "1,018 textbook questions across 16 disciplines",
    taskShapes: [...GRAPHRAG_BENCH_TASK_TYPES],
    hasQRels: false,
    usesNdcgAt10: false,
    primaryMetrics: ["answer accuracy", "LLM-judged rationale"],
    codeLicense: "unverified (repository declares no license)",
    datasetLicenseStatus: "unverified",
    license: "Unverified (arXiv:2506.02404 repository declares no license)",
    licenseCaveat:
      "arXiv:2506.02404 repository license is unverified/unstated; treat the dataset as license_review before redistribution.",
    caveats: [
      "Variant A arXiv:2506.02404 (Xiao et al., jeremycp3/GraphRAG-Bench): 1,018 textbook questions; accuracy + LLM-judged rationale.",
      "No nDCG@10 and no qrels: do not report this variant as retrieval nDCG/qrel scoring.",
      "Repository license is unverified/unstated; treat data terms as license_review.",
    ],
  },
  "2506.05690": {
    variant: "2506.05690",
    arxivId: "2506.05690",
    arxivUrl: "https://arxiv.org/abs/2506.05690",
    leadAuthor: "Xiang et al.",
    repository: "GraphRAG-Bench/GraphRAG-Benchmark",
    upstreamUrl: "https://github.com/GraphRAG-Bench/GraphRAG-Benchmark",
    officialRows: 4072,
    corpusSummary: "4,072 medical/novel rows",
    taskShapes: [...GRAPHRAG_BENCH_TASK_TYPES],
    hasQRels: false,
    usesNdcgAt10: false,
    primaryMetrics: ["answer generation accuracy", "evidence evaluation"],
    codeLicense: "MIT",
    datasetLicenseStatus: "unclear",
    license:
      "MIT (repository code only); dataset license unclear/unstated",
    licenseCaveat:
      "arXiv:2506.05690 code is MIT, but the dataset license is unclear/unstated; treat data terms as license_review before redistribution.",
    caveats: [
      "Variant B arXiv:2506.05690 (Xiang et al., GraphRAG-Bench/GraphRAG-Benchmark): 4,072 medical/novel rows; generation + evidence evaluation.",
      "No nDCG@10 and no standard qrels: report generation/evidence metrics, never pure nDCG qrel retrieval.",
      "Repository code is MIT; dataset license is unclear/unstated — license_review required before redistribution.",
    ],
  },
};

function formatVariantsForError(): string {
  return GRAPHRAG_BENCH_VARIANTS.map((variant) => {
    const meta = GRAPHRAG_BENCH_VARIANT_METADATA[variant];
    return `"${variant}" (arXiv:${variant}, ${meta.repository}, ${meta.officialRows} rows)`;
  }).join(" OR ");
}

export function isGraphRagBenchVariant(value: unknown): value is GraphRagBenchVariant {
  return (
    typeof value === "string" &&
    (GRAPHRAG_BENCH_VARIANTS as readonly string[]).includes(value.trim())
  );
}

/**
 * Resolve an explicit GraphRAG-Bench variant. Missing, empty, unqualified
 * `"graphrag-bench"` and unknown values are refused loudly.
 */
export function resolveGraphRagBenchVariant(
  variant: unknown,
): GraphRagBenchVariant {
  if (typeof variant === "string") {
    const trimmed = variant.trim();
    if ((GRAPHRAG_BENCH_VARIANTS as readonly string[]).includes(trimmed)) {
      return trimmed as GraphRagBenchVariant;
    }
  }
  throw new Error(
    `GraphRAG-Bench variant is ambiguous or unset: got ${JSON.stringify(variant)}. ` +
      `Refusing unpinned "graphrag-bench"; pass variant: ${formatVariantsForError()}. ` +
      GRAPHRAG_BENCH_NAME_COLLISION_NOTE,
  );
}

export function getGraphRagBenchVariantMetadata(
  variant: unknown,
): GraphRagBenchVariantMetadata {
  return GRAPHRAG_BENCH_VARIANT_METADATA[resolveGraphRagBenchVariant(variant)];
}

/* --------------------------------------------------------------- item/IO */

export interface GraphRagBenchEvidence {
  id: string;
  title?: string;
  text: string;
}

export interface GraphRagBenchItem {
  id: string;
  task: GraphRagBenchTaskType;
  question: string;
  corpus?: string;
  discipline?: string;
  referenceAnswer?: string;
  referenceRationale?: string;
  goldEvidenceIds?: readonly string[];
}

export interface GraphRagBenchReaderRequest {
  variant: GraphRagBenchVariant;
  item: GraphRagBenchItem;
  retrievedEvidence: readonly GraphRagBenchEvidence[];
}

export interface GraphRagBenchReaderAnswer {
  answer: string;
  rationale?: string;
}

export type GraphRagBenchReaderResponse =
  | string
  | GraphRagBenchReaderAnswer;

export interface GraphRagBenchAnswerReader {
  id: string;
  revision?: string;
  read(
    request: GraphRagBenchReaderRequest,
  ): Promise<GraphRagBenchReaderResponse> | GraphRagBenchReaderResponse;
}

export interface GraphRagBenchJudgeRequest {
  variant: GraphRagBenchVariant;
  item: GraphRagBenchItem;
  answer: string;
  rationale?: string;
  retrievedEvidence: readonly GraphRagBenchEvidence[];
}

export interface GraphRagBenchJudgment {
  answerCorrect: boolean;
  /** Rationale/answer quality score in [0, 1]. */
  rationaleScore: number;
  rationale?: string;
  notes?: string;
}

export interface GraphRagBenchRationaleJudge {
  id: string;
  revision?: string;
  judge(
    request: GraphRagBenchJudgeRequest,
  ): Promise<GraphRagBenchJudgment> | GraphRagBenchJudgment;
}

export type GraphRagBenchRetrieveFn = (request: {
  variant: GraphRagBenchVariant;
  item: GraphRagBenchItem;
  corpus: readonly GraphRagBenchEvidence[];
  k: number;
}) => Promise<readonly string[]> | readonly string[];

/* -------------------------------------------------------------- scoring */

export interface GraphRagBenchBinarySummary {
  passed: number;
  n: number;
  rate: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export interface GraphRagBenchContinuousSummary {
  n: number;
  mean: number;
  ci95: [number, number];
  lowSampleWarning: boolean;
}

export interface GraphRagBenchQueryResult {
  itemId: string;
  variant: GraphRagBenchVariant;
  task: GraphRagBenchTaskType;
  corpus?: string;
  discipline?: string;
  answer: string;
  rationale?: string;
  answerCorrect: boolean;
  rationaleScore: number;
  judgeNotes?: string;
  retrievedEvidenceIds: string[];
  evidenceRecallAtK?: number;
  evidencePrecisionAtK?: number;
}

export interface GraphRagBenchTaskSummary {
  task: GraphRagBenchTaskType;
  n: number;
  answerAccuracy: GraphRagBenchBinarySummary;
  rationaleScore: GraphRagBenchContinuousSummary;
  evidenceRecallAtK?: GraphRagBenchContinuousSummary;
  evidencePrecisionAtK?: GraphRagBenchContinuousSummary;
  lowSampleWarning: boolean;
}

export interface GraphRagBenchOverallSummary {
  n: number;
  answerAccuracy: GraphRagBenchBinarySummary;
  rationaleScore: GraphRagBenchContinuousSummary;
  evidenceRecallAtK?: GraphRagBenchContinuousSummary;
  evidencePrecisionAtK?: GraphRagBenchContinuousSummary;
}

export interface GraphRagBenchEvaluation {
  variant: GraphRagBenchVariant;
  arxivId: GraphRagBenchVariant;
  metadata: GraphRagBenchVariantMetadata;
  hasQRels: false;
  usesNdcgAt10: false;
  taskOrder: GraphRagBenchTaskType[];
  tasks: Partial<Record<GraphRagBenchTaskType, GraphRagBenchTaskSummary>>;
  overall: GraphRagBenchOverallSummary;
  queryResults: GraphRagBenchQueryResult[];
  readerId: string;
  readerRevision?: string;
  judgeId: string;
  judgeRevision?: string;
  evidenceK: number;
  evidenceEvaluated: boolean;
  nDocuments: number;
  datasetRevision: string;
  contentSha256: string;
  splitHash: string;
  seed: number;
  resamples: number;
  elapsedMs: number;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateVariantShape(
  variant: GraphRagBenchVariant,
  items: readonly GraphRagBenchItem[],
): void {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`GraphRAG-Bench ${variant}: evaluation requires at least one item`);
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item.id !== "string" || item.id.trim().length === 0) {
      throw new Error(`GraphRAG-Bench ${variant}: item has empty id`);
    }
    if (seen.has(item.id)) {
      throw new Error(`GraphRAG-Bench ${variant}: duplicate item id ${JSON.stringify(item.id)}`);
    }
    seen.add(item.id);
    if (
      !(GRAPHRAG_BENCH_TASK_TYPES as readonly string[]).includes(item.task)
    ) {
      throw new Error(
        `GraphRAG-Bench ${variant}: item ${JSON.stringify(item.id)} has unknown task ${JSON.stringify(item.task)}; expected one of ${GRAPHRAG_BENCH_TASK_TYPES.join(", ")}`,
      );
    }
    if (typeof item.question !== "string" || item.question.trim().length === 0) {
      throw new Error(
        `GraphRAG-Bench ${variant}: item ${JSON.stringify(item.id)} has empty question`,
      );
    }
  }
}

function validateCorpus(
  corpus: readonly GraphRagBenchEvidence[] | undefined,
): readonly GraphRagBenchEvidence[] {
  if (corpus === undefined) return [];
  const seen = new Set<string>();
  for (const evidence of corpus) {
    if (typeof evidence.id !== "string" || evidence.id.trim().length === 0) {
      throw new Error("GraphRAG-Bench corpus evidence has empty id");
    }
    if (seen.has(evidence.id)) {
      throw new Error(`GraphRAG-Bench corpus has duplicate evidence id ${JSON.stringify(evidence.id)}`);
    }
    seen.add(evidence.id);
    if (typeof evidence.text !== "string") {
      throw new Error(`GraphRAG-Bench corpus evidence ${JSON.stringify(evidence.id)} has non-string text`);
    }
  }
  return corpus;
}

function validateReaderAndJudge(
  reader: GraphRagBenchAnswerReader,
  judge: GraphRagBenchRationaleJudge,
): void {
  if (!reader || typeof reader !== "object" || typeof reader.read !== "function") {
    throw new Error("GraphRAG-Bench requires an injectable AnswerReader with read()");
  }
  if (typeof reader.id !== "string" || reader.id.trim().length === 0) {
    throw new Error("GraphRAG-Bench AnswerReader requires a non-empty id");
  }
  if (!judge || typeof judge !== "object" || typeof judge.judge !== "function") {
    throw new Error("GraphRAG-Bench requires an injectable RationaleJudge with judge()");
  }
  if (typeof judge.id !== "string" || judge.id.trim().length === 0) {
    throw new Error("GraphRAG-Bench RationaleJudge requires a non-empty id");
  }
}

function normalizeReaderResponse(
  response: GraphRagBenchReaderResponse,
  label: string,
): GraphRagBenchReaderAnswer {
  if (typeof response === "string") return { answer: response };
  if (
    response !== null &&
    typeof response === "object" &&
    typeof response.answer === "string"
  ) {
    const normalized: GraphRagBenchReaderAnswer = { answer: response.answer };
    if (typeof response.rationale === "string") normalized.rationale = response.rationale;
    return normalized;
  }
  throw new Error(
    `GraphRAG-Bench AnswerReader returned an invalid response for ${label}: expected string or {answer, rationale?}`,
  );
}

function normalizeJudgment(
  judgment: GraphRagBenchJudgment,
  label: string,
): GraphRagBenchJudgment {
  if (!judgment || typeof judgment !== "object") {
    throw new Error(`GraphRAG-Bench RationaleJudge returned no judgment for ${label}`);
  }
  if (typeof judgment.answerCorrect !== "boolean") {
    throw new Error(`GraphRAG-Bench RationaleJudge must return boolean answerCorrect for ${label}`);
  }
  const score = judgment.rationaleScore;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    throw new Error(
      `GraphRAG-Bench RationaleJudge rationaleScore must be a finite number in [0, 1] for ${label}`,
    );
  }
  return judgment;
}

function dedupeStringIds(ids: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function summarizeBinary(
  passed: number,
  n: number,
): GraphRagBenchBinarySummary {
  if (n <= 0) {
    return { passed: 0, n: 0, rate: 0, ci95: [0, 0], lowSampleWarning: true };
  }
  return {
    passed,
    n,
    rate: passed / n,
    ci95: wilsonCi95(passed, n),
    lowSampleWarning: n < 30,
  };
}

function summarizeContinuous(
  values: readonly number[],
  seed: number,
  resamples: number,
): GraphRagBenchContinuousSummary {
  if (values.length === 0) {
    return { n: 0, mean: 0, ci95: [0, 0], lowSampleWarning: true };
  }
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

/* ---------------------------------------------------------- shared runner */

interface GraphRagBenchRunOptions {
  variant: GraphRagBenchVariant;
  items: readonly GraphRagBenchItem[];
  corpus?: readonly GraphRagBenchEvidence[];
  reader: GraphRagBenchAnswerReader;
  judge: GraphRagBenchRationaleJudge;
  retrieveEvidence?: GraphRagBenchRetrieveFn;
  retrievedEvidenceByItem?: Readonly<Record<string, readonly string[]>>;
  evidenceK?: number;
  datasetRevision?: string;
  seed?: number;
  resamples?: number;
}

async function runGraphRagBenchEvaluation(
  options: GraphRagBenchRunOptions,
  evaluateEvidence: boolean,
): Promise<GraphRagBenchEvaluation> {
  const variant = resolveGraphRagBenchVariant(options.variant);
  const metadata = GRAPHRAG_BENCH_VARIANT_METADATA[variant];
  validateVariantShape(variant, options.items);
  validateReaderAndJudge(options.reader, options.judge);
  const corpus = validateCorpus(options.corpus);
  if (options.retrieveEvidence && corpus.length === 0) {
    throw new Error(
      `GraphRAG-Bench ${variant}: retrieveEvidence requires a non-empty corpus`,
    );
  }
  const evidenceK = Math.max(1, Math.trunc(options.evidenceK ?? 10));
  const seed = options.seed ?? GRAPHRAG_BENCH_DEFAULT_BOOTSTRAP_SEED;
  const resamples = options.resamples ?? GRAPHRAG_BENCH_DEFAULT_BOOTSTRAP_RESAMPLES;
  const corpusById = new Map<string, GraphRagBenchEvidence>();
  for (const evidence of corpus) corpusById.set(evidence.id, evidence);
  const evidenceEvaluated =
    evaluateEvidence &&
    (options.retrieveEvidence !== undefined ||
      options.retrievedEvidenceByItem !== undefined);
  const datasetRevision =
    options.datasetRevision ?? `variant-pinned:arXiv:${variant}`;

  const started = nowMs();
  const queryResults: GraphRagBenchQueryResult[] = [];

  for (const item of [...options.items].sort((left, right) =>
    compareStrings(left.id, right.id),
  )) {
    let retrievedIds: string[] = [];
    if (options.retrievedEvidenceByItem) {
      retrievedIds = dedupeStringIds(
        options.retrievedEvidenceByItem[item.id] ?? [],
      ).slice(0, evidenceK);
    } else if (options.retrieveEvidence) {
      const raw = await Promise.resolve(
        options.retrieveEvidence({
          variant,
          item,
          corpus,
          k: evidenceK,
        }),
      );
      if (!Array.isArray(raw)) {
        throw new Error(
          `GraphRAG-Bench ${variant}: retrieveEvidence must return an array of evidence ids`,
        );
      }
      retrievedIds = dedupeStringIds(raw).slice(0, evidenceK);
    }
    const retrievedEvidence: GraphRagBenchEvidence[] = [];
    for (const id of retrievedIds) {
      const evidence = corpusById.get(id);
      if (evidence) retrievedEvidence.push(evidence);
    }

    const rawAnswer = await Promise.resolve(
      options.reader.read({ variant, item, retrievedEvidence }),
    );
    const readerAnswer = normalizeReaderResponse(rawAnswer, `item ${item.id}`);
    const rawJudgment = await Promise.resolve(
      options.judge.judge({
        variant,
        item,
        answer: readerAnswer.answer,
        rationale: readerAnswer.rationale,
        retrievedEvidence,
      }),
    );
    const judgment = normalizeJudgment(rawJudgment, `item ${item.id}`);

    const result: GraphRagBenchQueryResult = {
      itemId: item.id,
      variant,
      task: item.task,
      answer: readerAnswer.answer,
      answerCorrect: judgment.answerCorrect,
      rationaleScore: judgment.rationaleScore,
      retrievedEvidenceIds: retrievedIds,
    };
    if (item.corpus !== undefined) result.corpus = item.corpus;
    if (item.discipline !== undefined) result.discipline = item.discipline;
    if (readerAnswer.rationale !== undefined) result.rationale = readerAnswer.rationale;
    if (judgment.notes !== undefined) result.judgeNotes = judgment.notes;

    if (evidenceEvaluated) {
      const gold = new Set(item.goldEvidenceIds ?? []);
      if (gold.size > 0) {
        let hits = 0;
        for (const id of retrievedIds) {
          if (gold.has(id)) hits += 1;
        }
        result.evidenceRecallAtK = hits / gold.size;
        result.evidencePrecisionAtK =
          retrievedIds.length === 0 ? 0 : hits / retrievedIds.length;
      }
    }
    queryResults.push(result);
  }

  const taskOrder: GraphRagBenchTaskType[] = [];
  const tasks: Partial<Record<GraphRagBenchTaskType, GraphRagBenchTaskSummary>> = {};
  for (const task of GRAPHRAG_BENCH_TASK_TYPES) {
    const taskResults = queryResults.filter((row) => row.task === task);
    if (taskResults.length === 0) continue;
    taskOrder.push(task);
    const passed = taskResults.filter((row) => row.answerCorrect).length;
    const summary: GraphRagBenchTaskSummary = {
      task,
      n: taskResults.length,
      answerAccuracy: summarizeBinary(passed, taskResults.length),
      rationaleScore: summarizeContinuous(
        taskResults.map((row) => row.rationaleScore),
        seed,
        resamples,
      ),
      lowSampleWarning: taskResults.length < 30,
    };
    if (evidenceEvaluated) {
      const recallValues = taskResults
        .map((row) => row.evidenceRecallAtK)
        .filter((value): value is number => value !== undefined);
      const precisionValues = taskResults
        .map((row) => row.evidencePrecisionAtK)
        .filter((value): value is number => value !== undefined);
      if (recallValues.length > 0) {
        summary.evidenceRecallAtK = summarizeContinuous(
          recallValues,
          seed,
          resamples,
        );
      }
      if (precisionValues.length > 0) {
        summary.evidencePrecisionAtK = summarizeContinuous(
          precisionValues,
          seed,
          resamples,
        );
      }
    }
    tasks[task] = summary;
  }

  const overallPassed = queryResults.filter((row) => row.answerCorrect).length;
  const overall: GraphRagBenchOverallSummary = {
    n: queryResults.length,
    answerAccuracy: summarizeBinary(overallPassed, queryResults.length),
    rationaleScore: summarizeContinuous(
      queryResults.map((row) => row.rationaleScore),
      seed,
      resamples,
    ),
  };
  if (evidenceEvaluated) {
    const recallValues = queryResults
      .map((row) => row.evidenceRecallAtK)
      .filter((value): value is number => value !== undefined);
    const precisionValues = queryResults
      .map((row) => row.evidencePrecisionAtK)
      .filter((value): value is number => value !== undefined);
    if (recallValues.length > 0) {
      overall.evidenceRecallAtK = summarizeContinuous(recallValues, seed, resamples);
    }
    if (precisionValues.length > 0) {
      overall.evidencePrecisionAtK = summarizeContinuous(
        precisionValues,
        seed,
        resamples,
      );
    }
  }

  const contentSha256 = computeContentDigest({
    variant,
    corpus: [...corpus]
      .map((evidence) => ({
        id: evidence.id,
        title: evidence.title ?? "",
        text: evidence.text,
      }))
      .sort((left, right) => compareStrings(left.id, right.id)),
    items: [...options.items]
      .map((item) => ({
        id: item.id,
        task: item.task,
        question: item.question,
        corpus: item.corpus ?? "",
        discipline: item.discipline ?? "",
        referenceAnswer: item.referenceAnswer ?? "",
        referenceRationale: item.referenceRationale ?? "",
        goldEvidenceIds: [...new Set(item.goldEvidenceIds ?? [])].sort(
          compareStrings,
        ),
      }))
      .sort((left, right) => compareStrings(left.id, right.id)),
  });
  const splitHash = computeContentDigest({
    variant,
    datasetRevision,
    items: [...options.items]
      .map((item) => ({
        id: item.id,
        task: item.task,
        goldEvidenceIds: [...new Set(item.goldEvidenceIds ?? [])].sort(
          compareStrings,
        ),
      }))
      .sort((left, right) => compareStrings(left.id, right.id)),
  });
  const elapsedMs = Number((nowMs() - started).toFixed(3));

  const evaluation: GraphRagBenchEvaluation = {
    variant,
    arxivId: variant,
    metadata,
    hasQRels: false,
    usesNdcgAt10: false,
    taskOrder,
    tasks,
    overall,
    queryResults,
    readerId: options.reader.id,
    judgeId: options.judge.id,
    evidenceK,
    evidenceEvaluated,
    nDocuments: corpus.length,
    datasetRevision,
    contentSha256,
    splitHash,
    seed,
    resamples,
    elapsedMs,
  };
  if (options.reader.revision !== undefined) {
    evaluation.readerRevision = options.reader.revision;
  }
  if (options.judge.revision !== undefined) {
    evaluation.judgeRevision = options.judge.revision;
  }
  return evaluation;
}

/* ------------------------------------------------- variant A / B adapters */

export interface EvaluateGraphRagBenchVariantAOptions {
  variant: "2506.02404";
  items: readonly GraphRagBenchItem[];
  corpus?: readonly GraphRagBenchEvidence[];
  reader: GraphRagBenchAnswerReader;
  judge: GraphRagBenchRationaleJudge;
  retrieveEvidence?: GraphRagBenchRetrieveFn;
  retrievedEvidenceByItem?: Readonly<Record<string, readonly string[]>>;
  evidenceK?: number;
  datasetRevision?: string;
  seed?: number;
  resamples?: number;
}

/**
 * Variant A (`arXiv:2506.02404`) adapter: 1,018 textbook questions with
 * answer accuracy + LLM-judged rationale. No nDCG@10 and no qrels.
 */
export async function evaluateGraphRagBenchVariantA(
  options: EvaluateGraphRagBenchVariantAOptions,
): Promise<GraphRagBenchEvaluation> {
  const variant = resolveGraphRagBenchVariant(options.variant);
  if (variant !== "2506.02404") {
    throw new Error(
      `evaluateGraphRagBenchVariantA requires variant "2506.02404"; got ${JSON.stringify(options.variant)}`,
    );
  }
  return runGraphRagBenchEvaluation(
    { ...options, variant },
    false,
  );
}

export interface EvaluateGraphRagBenchVariantBOptions {
  variant: "2506.05690";
  items: readonly GraphRagBenchItem[];
  corpus?: readonly GraphRagBenchEvidence[];
  reader: GraphRagBenchAnswerReader;
  judge: GraphRagBenchRationaleJudge;
  retrieveEvidence?: GraphRagBenchRetrieveFn;
  retrievedEvidenceByItem?: Readonly<Record<string, readonly string[]>>;
  evidenceK?: number;
  datasetRevision?: string;
  seed?: number;
  resamples?: number;
}

/**
 * Variant B (`arXiv:2506.05690`) adapter: 4,072 medical/novel rows with
 * generation + evidence evaluation. Evidence recall/precision@k are computed
 * only when retrieval ids are supplied.
 */
export async function evaluateGraphRagBenchVariantB(
  options: EvaluateGraphRagBenchVariantBOptions,
): Promise<GraphRagBenchEvaluation> {
  const variant = resolveGraphRagBenchVariant(options.variant);
  if (variant !== "2506.05690") {
    throw new Error(
      `evaluateGraphRagBenchVariantB requires variant "2506.05690"; got ${JSON.stringify(options.variant)}`,
    );
  }
  return runGraphRagBenchEvaluation(
    { ...options, variant },
    true,
  );
}

export type EvaluateGraphRagBenchOptions =
  | EvaluateGraphRagBenchVariantAOptions
  | EvaluateGraphRagBenchVariantBOptions;

/**
 * Variant-pinned dispatcher. Refuses unqualified/missing variants via
 * `resolveGraphRagBenchVariant` before dispatching to the matching adapter.
 */
export async function evaluateGraphRagBench(
  options: EvaluateGraphRagBenchOptions,
): Promise<GraphRagBenchEvaluation> {
  const variant = resolveGraphRagBenchVariant(options.variant);
  if (variant === "2506.02404") {
    return evaluateGraphRagBenchVariantA({
      ...options,
      variant,
    } as EvaluateGraphRagBenchVariantAOptions);
  }
  return evaluateGraphRagBenchVariantB({
    ...options,
    variant,
  } as EvaluateGraphRagBenchVariantBOptions);
}

/* ---------------------------------------------------------------- manifest */

export function defaultGraphRagBenchEnvironment(): RunEnvironmentReceipt {
  const runtime =
    typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
  return {
    runtime,
    os: process.platform,
    arch: process.arch,
    cpuCount: 1,
    totalMemoryMb: 0,
  };
}

export interface GraphRagBenchRunMetadata {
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

export interface BuildGraphRagBenchManifestOptions {
  evaluation: GraphRagBenchEvaluation;
  metadata: GraphRagBenchRunMetadata;
}

function modelReceipt(
  model: string,
  revision?: string,
  degraded?: { reason: string },
): ModelRoleReceipt {
  const receipt: ModelRoleReceipt = { model };
  if (revision !== undefined && revision.trim().length > 0) {
    receipt.revision = revision.trim();
  }
  if (degraded) {
    receipt.degraded = true;
    receipt.degradedReason = degraded.reason;
  }
  return receipt;
}

function defaultGraphRagBenchModels(
  evaluation: GraphRagBenchEvaluation,
  override?: Partial<BenchmarkModelsInput>,
): BenchmarkModelsInput {
  const models: BenchmarkModelsInput = {
    embedder: "not_used",
    embedderDim: 0,
    reranker: "not_used",
    ingestModel: "not_used",
    decomposerModel: "not_used",
    readerModel: modelReceipt(evaluation.readerId, evaluation.readerRevision),
    judgeModel: modelReceipt(evaluation.judgeId, evaluation.judgeRevision),
  };
  if (!override) return models;
  return { ...models, ...override };
}

function buildGraphRagBenchDatasetReceipt(
  evaluation: GraphRagBenchEvaluation,
): DatasetReceipt {
  const meta = evaluation.metadata;
  return {
    id: `graphrag_bench_${evaluation.variant.replace(/\./g, "_")}`,
    origin: "external",
    upstreamRef: `arXiv:${evaluation.variant} (${meta.repository})`,
    license: meta.license,
    accessStatus: "license_review",
    contentSha256: evaluation.contentSha256,
    splitHash: evaluation.splitHash,
    splitRule:
      `GraphRAG-Bench variant arXiv:${evaluation.variant} (${meta.leadAuthor}, ${meta.repository}); ` +
      `datasetRevision=${evaluation.datasetRevision}; tasks=${GRAPHRAG_BENCH_TASK_TYPES.join(",")}; ` +
      `generation + injectable AnswerReader/RationaleJudge scoring (Variant B adds evidence recall/precision@${evaluation.evidenceK}); ` +
      `hasQrels=false; usesNdcgAt10=false; license_review required`,
    nDocuments: evaluation.nDocuments,
    nQueries: evaluation.queryResults.length,
  };
}

function buildGraphRagBenchSuites(
  evaluation: GraphRagBenchEvaluation,
): SuiteResultReceipt[] {
  const suites: SuiteResultReceipt[] = [];
  const variant = evaluation.variant;
  const pushTaskSuites = (
    key: string,
    n: number,
    summary: GraphRagBenchTaskSummary | GraphRagBenchOverallSummary,
    prefix: string,
  ): void => {
    suites.push({
      id: `${prefix}/${variant}/${key}/answer_accuracy`,
      origin: "external",
      n,
      primaryMetric: "answer_accuracy (LLM-judged; no nDCG@10/qrels)",
      score: summary.answerAccuracy.rate,
      ci95: summary.answerAccuracy.ci95,
      lowSampleWarning: summary.answerAccuracy.lowSampleWarning,
      status: "complete",
    });
    suites.push({
      id: `${prefix}/${variant}/${key}/rationale_score`,
      origin: "external",
      n,
      primaryMetric: "rationale_score (LLM-judged; no nDCG@10/qrels)",
      score: summary.rationaleScore.mean,
      ci95: summary.rationaleScore.ci95,
      lowSampleWarning: summary.rationaleScore.lowSampleWarning,
      status: "complete",
    });
    if (summary.evidenceRecallAtK) {
      suites.push({
        id: `${prefix}/${variant}/${key}/evidence_recall@${evaluation.evidenceK}`,
        origin: "external",
        n: summary.evidenceRecallAtK.n,
        primaryMetric: `evidence_recall@${evaluation.evidenceK}`,
        score: summary.evidenceRecallAtK.mean,
        ci95: summary.evidenceRecallAtK.ci95,
        lowSampleWarning: summary.evidenceRecallAtK.lowSampleWarning,
        status: "complete",
      });
    }
    if (summary.evidencePrecisionAtK) {
      suites.push({
        id: `${prefix}/${variant}/${key}/evidence_precision@${evaluation.evidenceK}`,
        origin: "external",
        n: summary.evidencePrecisionAtK.n,
        primaryMetric: `evidence_precision@${evaluation.evidenceK}`,
        score: summary.evidencePrecisionAtK.mean,
        ci95: summary.evidencePrecisionAtK.ci95,
        lowSampleWarning: summary.evidencePrecisionAtK.lowSampleWarning,
        status: "complete",
      });
    }
  };
  for (const task of evaluation.taskOrder) {
    const summary = evaluation.tasks[task];
    if (!summary) continue;
    pushTaskSuites(task, summary.n, summary, "graphrag_bench");
  }
  pushTaskSuites(
    "overall",
    evaluation.overall.n,
    evaluation.overall,
    "graphrag_bench",
  );
  return suites;
}

/**
 * Emit a verified `cortex/benchmark-manifest@1` for a GraphRAG-Bench
 * evaluation. The variant must be explicit; license-review caveats are
 * recorded as manifest flags and dataset receipt fields.
 */
export function buildGraphRagBenchManifest(
  options: BuildGraphRagBenchManifestOptions,
): BenchmarkManifest {
  const evaluation = options.evaluation;
  const metadata = options.metadata;
  const variant = resolveGraphRagBenchVariant(evaluation.variant);
  const variantMeta = GRAPHRAG_BENCH_VARIANT_METADATA[variant];
  const models = defaultGraphRagBenchModels(evaluation, metadata.models);
  const accountOverrides = metadata.accounting ?? {};
  const accounting: RunAccountingReceipt = {
    wallMs: evaluation.elapsedMs,
    ingestMs: 0,
    enrichMs: 0,
    queryMs: evaluation.elapsedMs,
    embedTexts: 0,
    rerankCalls: 0,
    llmCalls: evaluation.queryResults.length,
    inputTokens: 0,
    outputTokens: 0,
    providerErrors: 0,
    skippedCases: 0,
    failedCases: 0,
    ...accountOverrides,
  };
  const flags: Record<string, BenchmarkFlagValue> = {
    graphragBenchVariant: variant,
    arxivId: variant,
    repository: variantMeta.repository,
    leadAuthor: variantMeta.leadAuthor,
    officialRows: variantMeta.officialRows,
    corpusSummary: variantMeta.corpusSummary,
    hasQrels: false,
    usesNdcgAt10: false,
    ndcg10Used: false,
    metricGuard: "no_nDCG@10_no_qrels_generation_plus_judge",
    licenseReviewRequired: true,
    licenseStatus: variantMeta.datasetLicenseStatus,
    codeLicense: variantMeta.codeLicense,
    datasetLicense: variantMeta.license,
    licenseCaveat: variantMeta.licenseCaveat,
    readerId: evaluation.readerId,
    judgeId: evaluation.judgeId,
    evidenceK: evaluation.evidenceK,
    evidenceEvaluated: evaluation.evidenceEvaluated,
    nDocuments: evaluation.nDocuments,
    datasetRevision: evaluation.datasetRevision,
  };
  for (const task of evaluation.taskOrder) {
    const summary = evaluation.tasks[task];
    if (!summary) continue;
    flags[`task_${task}_n`] = summary.n;
    flags[`task_${task}_answerAccuracy`] = summary.answerAccuracy.rate;
    flags[`task_${task}_rationaleScore`] = summary.rationaleScore.mean;
    if (summary.evidenceRecallAtK) {
      flags[`task_${task}_evidenceRecallAt${evaluation.evidenceK}`] =
        summary.evidenceRecallAtK.mean;
    }
  }
  Object.assign(flags, metadata.flags ?? {});

  const manifest = buildBenchmarkManifest({
    gitCommit: metadata.gitCommit,
    gitDirty: metadata.gitDirty,
    cortexVersion: metadata.cortexVersion,
    executedAt: metadata.executedAt,
    profile: metadata.profile ?? "external",
    status: metadata.status ?? "complete",
    datasets: [buildGraphRagBenchDatasetReceipt(evaluation)],
    models,
    flags,
    environment: metadata.environment ?? defaultGraphRagBenchEnvironment(),
    seeds: {
      bootstrapSeed: metadata.bootstrapSeed ?? evaluation.seed,
      samplingSeed: metadata.samplingSeed ?? evaluation.seed,
      resamples: metadata.resamples ?? evaluation.resamples,
    },
    accounting,
    suites: buildGraphRagBenchSuites(evaluation),
    allowHistoricalTimestamp: metadata.allowHistoricalTimestamp,
  });
  const verification = verifyBenchmarkManifest(manifest);
  if (!verification.ok) {
    throw new Error(
      `GraphRAG-Bench ${variant} manifest failed verification: ${verification.errors.join("; ")}`,
    );
  }
  return manifest;
}

/* --------------------------------------------------- deferred KGQA record */

export interface KgqaDeferredDataset {
  id: "webqsp" | "complexwebquestions";
  name: string;
  status: "deferred";
  priority: "deferred";
  category: "graph";
  officialQueries: number;
  primaryMetric: string;
  reason: string;
  blockingPrerequisite: string;
  revisitTrigger: string;
}

export interface KgqaDeferredRecord {
  status: "deferred";
  source: string;
  reason: string;
  revisitTrigger: string;
  datasets: readonly KgqaDeferredDataset[];
}

const KGQA_REVISIT_TRIGGER =
  "Revisit when KGQA becomes a product claim (e.g. Cortex ships SPARQL/Freebase/Wikidata " +
  "question answering or multi-hop KGQA accuracy is promised to a consumer), or when a " +
  "published Cortex claim cites KGQA. Then build pinned adapters against Freebase " +
  "2015-08-09 with SPARQL execution and report official per-dataset metrics with " +
  "licensing review complete.";

/**
 * Explicit deferred record for KGQA benchmarks (WebQSP, ComplexWebQuestions):
 * KGQA is not currently a Cortex product claim, so no adapters are shipped.
 */
export const KGQA_DEFERRED_RECORD: KgqaDeferredRecord = {
  status: "deferred",
  source: "docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §4",
  reason:
    "KGQA is not currently a Cortex product claim; no adapter until KGQA becomes a claim (docs/v2/22 §4).",
  revisitTrigger: KGQA_REVISIT_TRIGGER,
  datasets: [
    {
      id: "webqsp",
      name: "WebQuestionsSP (WebQSP)",
      status: "deferred",
      priority: "deferred",
      category: "graph",
      officialQueries: 4737,
      primaryMetric:
        "Average precision / average recall / average per-question F1 (official eval.py)",
      reason:
        "Deferred: KGQA over Freebase is not currently a Cortex product claim; no adapter until KGQA becomes a claim.",
      blockingPrerequisite:
        "Freebase 2015-08-09 dump (~400GB full) plus SPARQL execution and license confirmation.",
      revisitTrigger: KGQA_REVISIT_TRIGGER,
    },
    {
      id: "complexwebquestions",
      name: "ComplexWebQuestions (CWQ)",
      status: "deferred",
      priority: "deferred",
      category: "graph",
      officialQueries: 34689,
      primaryMetric:
        "Answer accuracy and/or SPARQL semantic-parsing accuracy (official protocol)",
      reason:
        "Deferred: KGQA over Freebase is not currently a Cortex product claim; no adapter until KGQA becomes a claim.",
      blockingPrerequisite:
        "Freebase 2015-08-09 plus SPARQL execution; test answers are by request and no license is stated.",
      revisitTrigger: KGQA_REVISIT_TRIGGER,
    },
  ],
};
