import { describe, expect, test } from "bun:test";

import { DeterministicMultilingualEmbedder } from "@mocaos/cortex-core";

import { verifyBenchmarkManifest } from "../../credibility/src/manifest.ts";
import {
  BRIGHT_DATASETS,
  BRIGHT_DATASET_IDS,
  BRIGHT_HF_DATASET,
  BRIGHT_OFFICIAL_TOTAL_QUERIES,
  BRIGHT_REVISION_HISTORY,
  BRIGHT_SETTING,
  buildBrightManifest,
  createBm25Arm,
  createCortexTierAArm,
  createNeuralArm,
  createRerankArm,
  createTierDArm,
  evaluateBright,
  evaluateBrightArm,
  filterExcludedRanked,
  parseBrightCliArgs,
  scoreBrightQuery,
  validateBrightRevision,
  type BrightDatasetId,
  type BrightDatasetSlice,
  type BrightDocument,
  type BrightQuery,
  type BrightRetrievalArm,
  type BrightRunMetadata,
  type BrightSetting,
} from "../src/bright.ts";
import {
  buildMtebManifest,
  createMtebEngV2RetrievalSpec,
  evaluateMtebRetrieval,
  MTEB_ENG_V2_BENCHMARK,
  MTEB_ENG_V2_RETRIEVAL_PRESET,
  normalizeMtebBenchmarkSpec,
  validateMtebBenchmarkSpec,
  type MtebBenchmarkSpec,
  type MtebDocument,
  type MtebQuery,
  type MtebRunMetadata,
  type MtebTaskSlice,
  type MtebTaskSpec,
} from "../src/mteb.ts";

const TEST_REVISION = "0123456789abcdef0123456789abcdef01234567";
const TEST_ENV = {
  runtime: "bun test",
  os: "linux",
  arch: "x64",
  cpuCount: 4,
  totalMemoryMb: 8192,
};
const BRIGHT_METADATA: BrightRunMetadata = {
  gitCommit: "e912c6600000000000000000000000000000000000",
  gitDirty: false,
  cortexVersion: "2.1.1",
  executedAt: "2026-12-17T12:00:00.000Z",
  environment: TEST_ENV,
  bootstrapSeed: 42,
  samplingSeed: 42,
  resamples: 2000,
};
const MTEB_METADATA: MtebRunMetadata = {
  gitCommit: "e912c6600000000000000000000000000000000000",
  gitDirty: false,
  cortexVersion: "2.1.1",
  executedAt: "2026-12-17T12:00:00.000Z",
  environment: TEST_ENV,
  bootstrapSeed: 42,
  samplingSeed: 42,
  resamples: 2000,
};

function makeSyntheticBrightSlices(options: {
  queryCounts?: Partial<Record<BrightDatasetId, number>>;
  withExcluded?: boolean;
} = {}): BrightDatasetSlice[] {
  return BRIGHT_DATASETS.map((spec) => {
    const count = options.queryCounts?.[spec.id] ?? 2;
    const documents: BrightDocument[] = [];
    const queries: BrightQuery[] = [];
    for (let qi = 0; qi < count; qi += 1) {
      const goldId = `${spec.id}_gold_${qi}`;
      documents.push({
        id: `${spec.id}_doc_${qi}`,
        content: `unique topic ${spec.id} sample ${qi} background material`,
      });
      documents.push({
        id: goldId,
        content: `gold reasoning answer for ${spec.id} query ${qi} concept beta${qi}`,
      });
      documents.push({
        id: `${spec.id}_noise_${qi}`,
        content: `unrelated noise document ${spec.id} ${qi} gamma`,
      });
      const excludedIds: string[] = [];
      if (options.withExcluded) {
        const excludedId = `${spec.id}_excluded_${qi}`;
        documents.push({
          id: excludedId,
          content: `excluded near-duplicate document for ${spec.id} query ${qi}`,
        });
        excludedIds.push(excludedId);
      }
      queries.push({
        id: `q${qi}`,
        query: `reasoning query ${spec.id} concept beta${qi}`,
        goldIds: [goldId],
        excludedIds,
      });
    }
    return { dataset: spec.id, documents, queries, setting: BRIGHT_SETTING };
  });
}

describe("BRIGHT-12 registry and pinning", () => {
  test("exports all 12 official dataset ids with 1,384 queries and short setting", () => {
    expect(BRIGHT_HF_DATASET).toBe("xlangai/BRIGHT");
    expect(BRIGHT_SETTING).toBe("short");
    expect(BRIGHT_DATASET_IDS).toEqual([
      "biology",
      "earth_science",
      "economics",
      "psychology",
      "robotics",
      "stackoverflow",
      "sustainable_living",
      "pony",
      "leetcode",
      "aops",
      "theoremqa_theorems",
      "theoremqa_questions",
    ]);
    expect(BRIGHT_DATASETS).toHaveLength(12);
    for (const dataset of BRIGHT_DATASETS) {
      expect(dataset.setting).toBe("short");
      expect(dataset.hfConfig).toBe("examples");
      expect(dataset.documentConfig).toBe("documents");
      expect(dataset.longDocumentConfig).toBe("long_documents");
      expect(dataset.queries).toBeGreaterThan(0);
    }
    const totalQueries = BRIGHT_DATASETS.reduce(
      (total, dataset) => total + dataset.queries,
      0,
    );
    expect(totalQueries).toBe(BRIGHT_OFFICIAL_TOTAL_QUERIES);
    expect(totalQueries).toBe(1384);
    const counts = Object.fromEntries(
      BRIGHT_DATASETS.map((dataset) => [dataset.id, dataset.queries]),
    );
    expect(counts).toEqual({
      biology: 103,
      earth_science: 116,
      economics: 103,
      psychology: 101,
      robotics: 101,
      stackoverflow: 117,
      sustainable_living: 108,
      pony: 112,
      leetcode: 142,
      aops: 111,
      theoremqa_theorems: 76,
      theoremqa_questions: 194,
    });
    const excludedRequired = BRIGHT_DATASETS.filter(
      (dataset) => dataset.excludedIdsRequired,
    ).map((dataset) => dataset.id);
    expect(excludedRequired).toEqual([
      "leetcode",
      "aops",
      "theoremqa_theorems",
      "theoremqa_questions",
    ]);
  });

  test("requires an explicit datasetRevision pin and records HF label corrections", () => {
    expect(validateBrightRevision(TEST_REVISION)).toBe(TEST_REVISION);
    expect(validateBrightRevision("  hf-snapshot-2026-11-18  ")).toBe(
      "hf-snapshot-2026-11-18",
    );
    for (const bad of ["", "   ", "main", "master", "latest", "head", "N/A", "none"]) {
      expect(() => validateBrightRevision(bad)).toThrow(/datasetRevision/i);
    }
    expect(() => validateBrightRevision(undefined)).toThrow(/datasetRevision/i);
    const dates = BRIGHT_REVISION_HISTORY.map((entry) => entry.date);
    expect(dates).toContain("2026-11-07");
    expect(dates).toContain("2026-11-18");
  });

  test("parses the CLI arguments", () => {
    const parsed = parseBrightCliArgs([
      "--cache-dir",
      "/tmp/bright-cache",
      "--revision",
      TEST_REVISION,
      "--arms",
      "bm25,cortex_tier_a",
      "--out",
      "/tmp/bright-out",
    ]);
    expect(parsed.cacheDir).toBe("/tmp/bright-cache");
    expect(parsed.revision).toBe(TEST_REVISION);
    expect(parsed.arms).toEqual(["bm25", "cortex_tier_a"]);
    expect(parsed.out).toBe("/tmp/bright-out");
    expect(() => parseBrightCliArgs(["--revision", TEST_REVISION, "--out", "x"])).toThrow(
      /cache-dir/,
    );
  });
});

describe("BRIGHT excluded_ids protocol", () => {
  test("filters excluded_ids out before nDCG@10 / Recall@10 / MRR@10 scoring", () => {
    expect(filterExcludedRanked(["a", "b", "a", "c"], ["a"])).toEqual(["b", "c"]);
    const query: BrightQuery = {
      id: "q-excl",
      query: "reasoning query",
      goldIds: ["gold"],
      excludedIds: ["excluded-doc"],
    };
    const score = scoreBrightQuery({
      dataset: "aops",
      query,
      rankedIds: ["excluded-doc", "gold", "other"],
    });
    expect(score.excludedFiltered).toBe(1);
    expect(score.rankedTop10).toEqual(["gold", "other"]);
    expect(score.ndcgAt10).toBe(1);
    expect(score.recallAt10).toBe(1);
    expect(score.mrrAt10).toBe(1);

    // If the excluded doc had NOT been filtered, it would occupy rank 1 and
    // degrade nDCG/MRR. Prove the difference explicitly.
    const unfiltered = scoreBrightQuery({
      dataset: "aops",
      query: { ...query, excludedIds: [] },
      rankedIds: ["excluded-doc", "gold", "other"],
    });
    expect(unfiltered.excludedFiltered).toBe(0);
    expect(unfiltered.ndcgAt10).toBeLessThan(1);
    expect(unfiltered.mrrAt10).toBeCloseTo(0.5, 6);
    expect(score.ndcgAt10).toBeGreaterThan(unfiltered.ndcgAt10);
  });

  test("honors excluded_ids end-to-end and preserves top-10 after filtering", async () => {
    const slices = makeSyntheticBrightSlices({ withExcluded: true, queryCounts: { aops: 1 } });
    const maliciousArm: BrightRetrievalArm = {
      id: "excluded-first",
      kind: "scripted",
      retrieve(request) {
        const excludedFirst = [...request.query.excludedIds];
        const gold = [...request.query.goldIds];
        const rest = request.documents
          .map((document) => document.id)
          .filter(
            (id) =>
              !request.query.excludedIds.includes(id) &&
              !request.query.goldIds.includes(id),
          );
        return [...excludedFirst, ...gold, ...rest];
      },
    };
    const evaluation = await evaluateBrightArm({
      arm: maliciousArm,
      slices,
      datasetRevision: TEST_REVISION,
      resamples: 200,
    });
    for (const score of evaluation.queryScores) {
      expect(score.excludedFiltered).toBe(1);
    }
    const aopsScore = evaluation.queryScores.find((score) => score.dataset === "aops");
    expect(aopsScore?.rankedTop10).not.toContain("aops_excluded_0");
    const aops = evaluation.datasets.aops;
    expect(aops.excludedFiltered).toBe(1);
    expect(aops.ndcgAt10.mean).toBe(1);
    expect(aops.recallAt10.mean).toBe(1);
    expect(aops.mrrAt10.mean).toBe(1);
  });
});

describe("BRIGHT macro averaging across all 12 datasets", () => {
  test("macro-averages per-dataset nDCG@10 equally (never query-pooled)", async () => {
    const queryCounts: Partial<Record<BrightDatasetId, number>> = {
      biology: 2,
      economics: 4,
    };
    for (const datasetId of BRIGHT_DATASET_IDS) {
      if (queryCounts[datasetId] === undefined) queryCounts[datasetId] = 1;
    }
    const slices = makeSyntheticBrightSlices({ queryCounts });
    const scriptedArm: BrightRetrievalArm = {
      id: "scripted",
      kind: "scripted",
      retrieve(request) {
        const gold = request.query.goldIds[0];
        if (request.dataset === "biology" && request.query.id === "q0" && gold) {
          return [gold];
        }
        return request.documents
          .map((document) => document.id)
          .filter((id) => !request.query.goldIds.includes(id));
      },
    };
    const evaluation = await evaluateBrightArm({
      arm: scriptedArm,
      slices,
      datasetRevision: TEST_REVISION,
      resamples: 200,
    });
    expect(evaluation.datasetOrder).toEqual([...BRIGHT_DATASET_IDS]);
    expect(evaluation.datasets.biology.nQueries).toBe(2);
    expect(evaluation.datasets.biology.ndcgAt10.mean).toBeCloseTo(0.5, 6);
    expect(evaluation.datasets.economics.nQueries).toBe(4);
    expect(evaluation.datasets.economics.ndcgAt10.mean).toBe(0);
    expect(evaluation.datasets.biology.ndcgAt10.ci95[0]).toBeLessThanOrEqual(
      evaluation.datasets.biology.ndcgAt10.ci95[1],
    );
    expect(evaluation.datasets.biology.ndcgAt10.lowSampleWarning).toBe(true);

    const datasetMeans = BRIGHT_DATASET_IDS.map(
      (dataset) => evaluation.datasets[dataset].ndcgAt10.mean,
    );
    const expectedMacro =
      datasetMeans.reduce((total, value) => total + value, 0) / datasetMeans.length;
    expect(evaluation.macroNdcgAt10).toBeCloseTo(expectedMacro, 6);
    expect(evaluation.macroNdcgAt10).toBeCloseTo(0.5 / 12, 6);
    expect(evaluation.macroNdcgAt10Ci95[0]).toBeLessThanOrEqual(
      evaluation.macroNdcgAt10Ci95[1],
    );

    // Query-pooled average differs: 1 hit out of 16 queries.
    const totalQueries = evaluation.totalQueries;
    expect(totalQueries).toBe(16);
    const queryPooled = 1 / totalQueries;
    expect(evaluation.macroNdcgAt10).not.toBeCloseTo(queryPooled, 4);
  });

  test("requires all 12 datasets and refuses the long-document setting", async () => {
    const slices = makeSyntheticBrightSlices();
    const arm: BrightRetrievalArm = {
      id: "noop",
      kind: "scripted",
      retrieve: () => [],
    };
    await expect(
      evaluateBrightArm({
        arm,
        slices: slices.slice(0, 11),
        datasetRevision: TEST_REVISION,
      }),
    ).rejects.toThrow(/all 12 datasets/i);
    const badSetting = slices.map((slice) =>
      slice.dataset === "biology"
        ? { ...slice, setting: "long" as unknown as BrightSetting }
        : slice,
    );
    await expect(
      evaluateBrightArm({
        arm,
        slices: badSetting,
        datasetRevision: TEST_REVISION,
      }),
    ).rejects.toThrow(/short-document setting|long/i);
    await expect(
      evaluateBrightArm({
        arm,
        slices,
        datasetRevision: "main",
      }),
    ).rejects.toThrow(/datasetRevision/i);
  });
});

describe("BRIGHT fair arms and manifest emission", () => {
  test("synthetic BM25 vs Cortex Tier A comparison emits verified manifests", async () => {
    const slices = makeSyntheticBrightSlices({ withExcluded: true });
    const bm25 = createBm25Arm();
    const tierA = createCortexTierAArm();
    expect(bm25.kind).toBe("bm25");
    expect(tierA.kind).toBe("cortex_tier_a");
    expect(tierA.embedder?.model).toBe(new DeterministicMultilingualEmbedder().id);
    expect(tierA.reranker?.model).toBe("rerank:cpu-cross-v1");

    const evaluation = await evaluateBright({
      slices,
      arms: [bm25, tierA],
      datasetRevision: TEST_REVISION,
      baselineArmId: "bm25",
    });
    expect(evaluation.setting).toBe("short");
    expect(evaluation.datasetRevision).toBe(TEST_REVISION);
    expect(evaluation.armOrder).toEqual(["bm25", "cortex_tier_a"]);
    expect(Object.keys(evaluation.arms).sort()).toEqual(["bm25", "cortex_tier_a"]);

    const bm25Eval = evaluation.arms.bm25;
    const tierAEval = evaluation.arms["cortex_tier_a"];
    expect(bm25Eval).toBeDefined();
    expect(tierAEval).toBeDefined();
    if (!bm25Eval || !tierAEval) throw new Error("missing arm evaluation");
    for (const armEval of [bm25Eval, tierAEval]) {
      expect(armEval.totalQueries).toBe(24);
      expect(armEval.macroNdcgAt10).toBeGreaterThan(0.5);
      expect(armEval.macroNdcgAt10).toBeLessThanOrEqual(1);
      expect(armEval.macroNdcgAt10Ci95[0]).toBeLessThanOrEqual(
        armEval.macroNdcgAt10Ci95[1],
      );
      expect(armEval.datasetReceipts).toHaveLength(12);
      expect(armEval.datasetReceipts.every((receipt) => receipt.origin === "external")).toBe(true);
    }
    const paired = evaluation.paired["cortex_tier_a"];
    expect(paired).toBeDefined();
    if (!paired) throw new Error("missing paired comparison");
    expect(paired.n).toBe(24);
    expect(paired.wins + paired.losses + paired.ties).toBe(24);

    const bm25Manifest = buildBrightManifest({
      evaluation: bm25Eval,
      metadata: BRIGHT_METADATA,
    });
    const bm25Verification = verifyBenchmarkManifest(bm25Manifest);
    expect(bm25Verification.ok).toBe(true);
    expect(bm25Verification.errors).toEqual([]);
    expect(bm25Manifest.schema).toBe("cortex/benchmark-manifest@1");
    expect(bm25Manifest.datasets).toHaveLength(12);
    expect(bm25Manifest.datasets.every((dataset) => dataset.origin === "external")).toBe(true);
    expect(bm25Manifest.datasets[0]?.upstreamRef).toBe(
      `xlangai/BRIGHT@${TEST_REVISION}`,
    );
    expect(bm25Manifest.datasets[0]?.splitRule).toContain("short-document");
    expect(bm25Manifest.datasets[0]?.splitRule).toContain(TEST_REVISION);
    expect(bm25Manifest.flags.setting).toBe("short");
    expect(bm25Manifest.flags.datasetRevision).toBe(TEST_REVISION);
    expect(bm25Manifest.flags.excludedIdsHonored).toBe(true);
    expect(bm25Manifest.flags.armKind).toBe("bm25");
    expect(bm25Manifest.suites.filter((suite) => suite.id.startsWith("bright_"))).toHaveLength(13);
    const macroSuite = bm25Manifest.suites.find(
      (suite) => suite.id === "bright_macro_ndcg10",
    );
    expect(macroSuite?.score).toBeCloseTo(bm25Eval.macroNdcgAt10, 6);
    expect(macroSuite?.ci95).toEqual(bm25Eval.macroNdcgAt10Ci95);
    const perDatasetSuites = bm25Manifest.suites.filter(
      (suite) => suite.id !== "bright_macro_ndcg10",
    );
    for (const suite of perDatasetSuites) {
      expect(suite.primaryMetric).toBe("nDCG@10");
      expect(suite.status).toBe("complete");
      expect(suite.lowSampleWarning).toBe(true);
    }

    const tierAManifest = buildBrightManifest({
      evaluation: tierAEval,
      metadata: BRIGHT_METADATA,
    });
    const tierAVerification = verifyBenchmarkManifest(tierAManifest);
    expect(tierAVerification.ok).toBe(true);
    expect(tierAVerification.errors).toEqual([]);
    expect(tierAManifest.models.embedder.model).toBe(
      new DeterministicMultilingualEmbedder().id,
    );
    expect(tierAManifest.models.embedderDim).toBe(256);
    expect(tierAManifest.models.reranker.model).toBe("rerank:cpu-cross-v1");
    expect(tierAManifest.flags.armKind).toBe("cortex_tier_a");
    // Tier A manifests are canonical eligible on a clean complete run.
    expect(tierAManifest.canonicalEligible).toBe(true);
    expect(tierAVerification.canonicalEligible).toBe(true);
  });

  test("supports injectable neural, rerank and Tier D arms", async () => {
    const slices = makeSyntheticBrightSlices();
    const embedder = new DeterministicMultilingualEmbedder(64);
    const neural = createNeuralArm(embedder, { id: "neural_test" });
    expect(neural.kind).toBe("neural");
    const reranked = createRerankArm({
      base: neural,
      reranker: {
        id: "test-reranker",
        rerank(_query, candidates) {
          return candidates.map((candidate) => ({
            id: candidate.id,
            score: candidate.content.includes("gold") ? 10 : 1,
          }));
        },
      },
      id: "neural_rerank_test",
    });
    expect(reranked.kind).toBe("rerank");
    const tierD = createTierDArm({
      id: "tier_d_test",
      mode: "graph_only",
      retrieve: () => sliceFirstDocIdsForQuery(slices[0]!),
    });
    expect(tierD.kind).toBe("cortex_tier_d");
    expect(tierD.id).toBe("tier_d_test");
    const evaluation = await evaluateBright({
      slices,
      arms: [neural, reranked, tierD],
      datasetRevision: TEST_REVISION,
      resamples: 200,
    });
    expect(evaluation.armOrder).toEqual(["neural_test", "neural_rerank_test", "tier_d_test"]);
    for (const armId of evaluation.armOrder) {
      expect(evaluation.arms[armId]?.totalQueries).toBe(24);
    }
    expect(evaluation.paired["neural_rerank_test"]?.n).toBe(24);
    expect(evaluation.paired["tier_d_test"]?.n).toBe(24);
  });
});

function sliceFirstDocIdsForQuery(slice: BrightDatasetSlice): string[] {
  return slice.documents.slice(0, 3).map((document) => document.id);
}

/* -------------------------------------------------------------------- MTEB */

const TEST_MTEB_TASKS: readonly MtebTaskSpec[] = [
  {
    name: "ArguAna",
    hfDataset: "mteb/arguana",
    revision: "6c1bcf74b13dfd823aff056b79d4d93e702f19c7",
    split: "test",
    license: "cc-by-sa-4.0",
  },
  {
    name: "FiQA2018",
    hfDataset: "mteb/fiqa",
    revision: "5e59eeb3a7df6b85882112b747008547c21587ea",
    split: "test",
    license: "not-declared-on-hf-card (verify upstream FiQA2018 terms)",
  },
];

function makeTestMtebSpec(): MtebBenchmarkSpec {
  return {
    benchmark: MTEB_ENG_V2_BENCHMARK,
    mtebVersion: "2.28.9",
    mtebRevision: "mteb-release-2.28.9",
    tasks: TEST_MTEB_TASKS,
    aggregation: "macro_task_ndcg10",
    excludedTasks: [
      { name: "MS MARCO", reason: "common fine-tuning corpus, explicitly excluded" },
      { name: "NQ", reason: "common fine-tuning corpus, explicitly excluded" },
    ],
    licenseNotes: ["Per-task dataset licenses vary."],
  };
}

function makeTestMtebSlices(): MtebTaskSlice[] {
  const taskOneDocs: MtebDocument[] = [
    { id: "a1", text: "alpha beta gamma reasoning argument support" },
    { id: "a2", text: "unrelated historical economics passage about markets" },
    { id: "a3", text: "omega standalone unusual token passage" },
  ];
  const taskOneQueries: MtebQuery[] = [
    { id: "aq1", text: "alpha beta reasoning", relevance: { a1: 1 } },
    { id: "aq2", text: "omega standalone", relevance: { a3: 1 } },
  ];
  const taskTwoDocs: MtebDocument[] = [
    { id: "f1", text: "personal finance mortgage interest rate guidance" },
    { id: "f2", text: "quantum mechanics wave function notes" },
  ];
  const taskTwoQueries: MtebQuery[] = [
    { id: "fq1", text: "mortgage interest finance", relevance: { f1: 1 } },
  ];
  return [
    { taskName: "ArguAna", documents: taskOneDocs, queries: taskOneQueries },
    { taskName: "FiQA2018", documents: taskTwoDocs, queries: taskTwoQueries },
  ];
}

describe("MTEB pinned spec validation and preset", () => {
  test("refuses unpinned mteb specs and unpinned task revisions", () => {
    expect(() => validateMtebBenchmarkSpec({ benchmark: "mteb" })).toThrow(
      /mtebVersion|unpinned/i,
    );
    expect(() =>
      validateMtebBenchmarkSpec({
        benchmark: "MTEB(eng, v2)",
        mtebVersion: "latest",
        mtebRevision: "mteb-release-2.28.9",
        tasks: TEST_MTEB_TASKS,
      }),
    ).toThrow(/mtebVersion/i);
    expect(() =>
      validateMtebBenchmarkSpec({
        benchmark: "MTEB(eng, v2)",
        mtebVersion: "2.28.9",
        mtebRevision: "main",
        tasks: TEST_MTEB_TASKS,
      }),
    ).toThrow(/mtebRevision/i);
    expect(() =>
      validateMtebBenchmarkSpec({
        benchmark: "mteb",
        mtebVersion: "2.28.9",
        mtebRevision: "mteb-release-2.28.9",
        tasks: [],
      }),
    ).toThrow(/tasks/i);
    expect(() =>
      validateMtebBenchmarkSpec({
        benchmark: "MTEB(eng, v2)",
        mtebVersion: "2.28.9",
        mtebRevision: "mteb-release-2.28.9",
        tasks: [{ ...TEST_MTEB_TASKS[0]!, revision: "main" }],
      }),
    ).toThrow(/revision/i);
    expect(() =>
      validateMtebBenchmarkSpec({
        benchmark: "MTEB(eng, v2)",
        mtebVersion: "2.28.9",
        mtebRevision: "mteb-release-2.28.9",
        tasks: [{ ...TEST_MTEB_TASKS[0]!, license: "" }],
      }),
    ).toThrow(/license/i);
    expect(() =>
      validateMtebBenchmarkSpec({
        benchmark: "MTEB(eng, v2)",
        mtebVersion: "2.28.9",
        mtebRevision: "mteb-release-2.28.9",
        tasks: [TEST_MTEB_TASKS[0]!, TEST_MTEB_TASKS[0]!],
      }),
    ).toThrow(/duplicate/i);
    expect(() =>
      normalizeMtebBenchmarkSpec({
        benchmark: "mteb",
        mtebVersion: "2.28.9",
        mtebRevision: "mteb-release-2.28.9",
        tasks: TEST_MTEB_TASKS,
        aggregation: "query_pooled_ndcg10",
      }),
    ).toThrow(/aggregation/i);
  });

  test("built-in MTEB(eng, v2) retrieval preset is pinned, licensed and excludes MS MARCO/NQ", () => {
    const preset = createMtebEngV2RetrievalSpec();
    expect(() => validateMtebBenchmarkSpec(preset)).not.toThrow();
    expect(preset.benchmark).toBe("MTEB(eng, v2)");
    expect(preset.mtebVersion).toBe("2.28.9");
    expect(preset.mtebRevision.length).toBeGreaterThan(0);
    expect(preset.tasks).toHaveLength(10);
    expect(preset.tasks.map((task) => task.name)).toEqual([
      "ArguAna",
      "CQADupstackGamingRetrieval",
      "CQADupstackUnixRetrieval",
      "ClimateFEVERHardNegatives",
      "FEVERHardNegatives",
      "FiQA2018",
      "HotpotQAHardNegatives",
      "SCIDOCS",
      "TRECCOVID",
      "Touche2020Retrieval.v3",
    ]);
    for (const task of preset.tasks) {
      expect(task.hfDataset.startsWith("mteb/")).toBe(true);
      expect(task.revision.length).toBeGreaterThanOrEqual(40);
      expect(task.split).toBe("test");
      expect(task.license.trim().length).toBeGreaterThan(0);
    }
    expect(preset.tasks.some((task) => /MS.?MARCO/i.test(task.name))).toBe(false);
    expect(preset.tasks.some((task) => /^NQ$/i.test(task.name))).toBe(false);
    const excludedNames = (preset.excludedTasks ?? []).map((task) => task.name);
    expect(excludedNames.some((name) => /MS MARCO/i.test(name))).toBe(true);
    expect(excludedNames.some((name) => /^NQ$/i.test(name))).toBe(true);
    for (const excluded of preset.excludedTasks ?? []) {
      expect(excluded.reason.length).toBeGreaterThan(0);
    }
    expect(preset.tasks.find((task) => task.name === "FEVERHardNegatives")?.nonCommercial).toBe(
      true,
    );
    expect((preset.licenseNotes ?? []).join(" ")).toContain("Apache-2.0");
    expect((preset.licenseNotes ?? []).join(" ")).toContain("non-commercial");
    expect(MTEB_ENG_V2_RETRIEVAL_PRESET.tasks).toHaveLength(10);
  });
});

describe("MTEB embedder-only dense retrieval evaluation", () => {
  test("evaluates a DeterministicMultilingualEmbedder with pure dense cosine and emits a verified manifest", async () => {
    const embedder = new DeterministicMultilingualEmbedder(64);
    const spec = makeTestMtebSpec();
    const slices = makeTestMtebSlices();
    const evaluation = await evaluateMtebRetrieval({
      spec,
      slices,
      embedder,
      seed: 42,
      resamples: 2000,
    });
    expect(evaluation.retrievalMode).toBe("dense_cosine_embedder_only");
    expect(evaluation.benchmark).toBe("MTEB(eng, v2)");
    expect(evaluation.mtebVersion).toBe("2.28.9");
    expect(evaluation.mtebRevision).toBe("mteb-release-2.28.9");
    expect(evaluation.embedder).toEqual({ id: embedder.id, dim: 64 });
    expect(evaluation.tasks.map((task) => task.taskName)).toEqual(["ArguAna", "FiQA2018"]);
    expect(evaluation.taskList).toEqual(["ArguAna", "FiQA2018"]);
    expect(evaluation.totalQueries).toBe(3);
    expect(evaluation.totalDocuments).toBe(5);
    expect(evaluation.queryScores).toHaveLength(3);

    for (const task of evaluation.tasks) {
      expect(task.ndcgAt10.n).toBeGreaterThan(0);
      expect(task.ndcgAt10.mean).toBeGreaterThanOrEqual(0);
      expect(task.ndcgAt10.mean).toBeLessThanOrEqual(1);
      expect(task.ndcgAt10.ci95[0]).toBeLessThanOrEqual(task.ndcgAt10.ci95[1]);
      expect(task.recallAt10.ci95[0]).toBeLessThanOrEqual(task.recallAt10.ci95[1]);
      expect(task.mrrAt10.ci95[0]).toBeLessThanOrEqual(task.mrrAt10.ci95[1]);
      expect(task.ndcgAt10.lowSampleWarning).toBe(true);
      expect(task.embedTexts).toBe(task.nDocuments + task.nQueries);
      expect(task.embedMs).toBeGreaterThanOrEqual(0);
      expect(task.textsPerSecond).toBeGreaterThan(0);
      expect(task.contentSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(task.splitHash).toMatch(/^[0-9a-f]{64}$/);
    }
    // Dense cosine should retrieve the lexically matching unique-token doc.
    expect(evaluation.queryScores[0]?.rankedTop10[0]).toBe("a1");
    expect(evaluation.queryScores[1]?.rankedTop10[0]).toBe("a3");
    expect(evaluation.queryScores[2]?.rankedTop10[0]).toBe("f1");
    expect(evaluation.macroNdcgAt10).toBeCloseTo(1, 6);
    expect(evaluation.macroNdcgAt10Ci95[0]).toBeLessThanOrEqual(
      evaluation.macroNdcgAt10Ci95[1],
    );

    expect(evaluation.throughput.dim).toBe(64);
    expect(evaluation.throughput.documentTexts).toBe(5);
    expect(evaluation.throughput.queryTexts).toBe(3);
    expect(evaluation.throughput.embedTexts).toBe(8);
    expect(evaluation.throughput.embedMs).toBeGreaterThanOrEqual(0);
    expect(evaluation.throughput.meanMsPerText).toBeGreaterThan(0);
    expect(evaluation.throughput.textsPerSecond).toBeGreaterThan(0);
    expect(Number.isFinite(evaluation.throughput.textsPerSecond)).toBe(true);

    // Deterministic repeat at fixed seed gives identical metrics.
    const repeat = await evaluateMtebRetrieval({
      spec,
      slices,
      embedder,
      seed: 42,
      resamples: 2000,
    });
    expect(repeat.tasks.map((task) => task.ndcgAt10)).toEqual(
      evaluation.tasks.map((task) => task.ndcgAt10),
    );

    const manifest = buildMtebManifest({ evaluation, metadata: MTEB_METADATA });
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(manifest.schema).toBe("cortex/benchmark-manifest@1");
    expect(manifest.datasets).toHaveLength(2);
    expect(manifest.datasets.every((dataset) => dataset.origin === "external")).toBe(true);
    expect(manifest.datasets[0]?.splitRule).toContain("dense_cosine_embedder_only");
    expect(manifest.datasets[0]?.splitRule).toContain(TEST_MTEB_TASKS[0]!.revision);
    expect(manifest.datasets[1]?.license).toBe(TEST_MTEB_TASKS[1]!.license);
    expect(manifest.models.embedder.model).toBe(embedder.id);
    expect(manifest.models.embedderDim).toBe(64);
    expect(manifest.models.reranker.model).toContain("embedder-only");
    expect(manifest.flags.retrievalMode).toBe("dense_cosine_embedder_only");
    expect(manifest.flags.denseOnly).toBe(true);
    expect(manifest.flags.mtebVersion).toBe("2.28.9");
    expect(manifest.flags.mtebRevision).toBe("mteb-release-2.28.9");
    expect(manifest.flags.benchmark).toBe("MTEB(eng, v2)");
    expect(manifest.flags.taskList).toBe("ArguAna,FiQA2018");
    expect(manifest.flags.rerankCalls).toBe(0);
    expect(manifest.flags.llmCalls).toBe(0);
    expect(manifest.accounting.embedTexts).toBe(8);
    expect(manifest.accounting.rerankCalls).toBe(0);
    expect(manifest.accounting.llmCalls).toBe(0);
    expect(manifest.accounting.providerErrors).toBe(0);
    expect(manifest.suites.map((suite) => suite.id)).toEqual([
      "mteb_ArguAna",
      "mteb_FiQA2018",
      "mteb_macro_ndcg10",
    ]);
    const macroSuite = manifest.suites.find((suite) => suite.id === "mteb_macro_ndcg10");
    expect(macroSuite?.score).toBeCloseTo(evaluation.macroNdcgAt10, 6);
    expect(macroSuite?.ci95).toEqual(evaluation.macroNdcgAt10Ci95);
  });

  test("refuses unpinned specs and task-list mismatches at evaluation time", async () => {
    const embedder = new DeterministicMultilingualEmbedder(64);
    const slices = makeTestMtebSlices();
    await expect(
      evaluateMtebRetrieval({
        spec: { benchmark: "mteb" } as unknown as MtebBenchmarkSpec,
        slices,
        embedder,
      }),
    ).rejects.toThrow(/mtebVersion|unpinned/i);
    await expect(
      evaluateMtebRetrieval({
        spec: makeTestMtebSpec(),
        slices: slices.slice(0, 1),
        embedder,
      }),
    ).rejects.toThrow(/missing slices/i);
    await expect(
      evaluateMtebRetrieval({
        spec: makeTestMtebSpec(),
        slices: [
          ...slices,
          {
            taskName: "NotPinnedTask",
            documents: [{ id: "x", text: "x" }],
            queries: [{ id: "q", text: "x", relevance: { x: 1 } }],
          },
        ],
        embedder,
      }),
    ).rejects.toThrow(/not in the pinned task list/i);
    await expect(
      evaluateMtebRetrieval({
        spec: makeTestMtebSpec(),
        slices,
        embedder: new DeterministicMultilingualEmbedder(64),
        // valid run check not needed here
      }),
    ).resolves.toBeDefined();
  });

  test("buildMtebManifest refuses to emit an invalid manifest", async () => {
    const embedder = new DeterministicMultilingualEmbedder(64);
    const evaluation = await evaluateMtebRetrieval({
      spec: makeTestMtebSpec(),
      slices: makeTestMtebSlices(),
      embedder,
      resamples: 200,
    });
    expect(() =>
      buildMtebManifest({
        evaluation,
        metadata: { ...MTEB_METADATA, gitCommit: "" },
      }),
    ).toThrow(/failed verification/i);
  });
});
