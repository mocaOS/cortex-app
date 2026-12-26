import { describe, expect, test } from "bun:test";

import {
  BENCHMARK_MANIFEST_SCHEMA,
  verifyBenchmarkManifest,
  type BenchmarkManifest,
  type RunEnvironmentReceipt,
} from "../../credibility/src/manifest.ts";
import {
  buildGraphRagBenchManifest,
  evaluateGraphRagBench,
  evaluateGraphRagBenchVariantA,
  evaluateGraphRagBenchVariantB,
  getGraphRagBenchVariantMetadata,
  GRAPHRAG_BENCH_NAME_COLLISION_NOTE,
  GRAPHRAG_BENCH_VARIANT_METADATA,
  GRAPHRAG_BENCH_VARIANTS,
  KGQA_DEFERRED_RECORD,
  resolveGraphRagBenchVariant,
  type GraphRagBenchAnswerReader,
  type GraphRagBenchEvidence,
  type GraphRagBenchItem,
  type GraphRagBenchRationaleJudge,
  type GraphRagBenchRunMetadata,
} from "../src/graphrag-bench.ts";
import {
  buildStarkManifest,
  createStarkBm25Arm,
  createStarkCortexTierAArm,
  createStarkCortexTierCArm,
  createStarkCortexTierDArm,
  evaluateStark,
  evaluateStarkArm,
  flattenStarkNodeText,
  mapStarkKbToCortex,
  scoreStarkQuery,
  selectStarkQueries,
  splitStarkQueriesByProvenance,
  STARK_DEFAULT_DATASET_REVISION,
  STARK_DOMAINS,
  STARK_DOMAIN_METADATA,
  STARK_HUMAN_VERIFIED_QUERY_COUNT,
  STARK_METRIC_NAMES,
  STARK_PRIMARY_METRIC,
  STARK_TEST_SUBSAMPLE_FRACTION,
  STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES,
  STARK_USES_NDCG_AT_10,
  starkEntityName,
  summarizeStarkSlice,
  type StarkDatasetSlice,
  type StarkKnowledgeBase,
  type StarkQuery,
  type StarkRetrievalArm,
  type StarkRunMetadata,
} from "../src/stark.ts";

const FIXED_ENVIRONMENT: RunEnvironmentReceipt = {
  runtime: "bun test",
  os: "linux",
  arch: "x64",
  cpuCount: 4,
  totalMemoryMb: 8192,
};

const STARK_METADATA: StarkRunMetadata = {
  gitCommit: "a27a27a27a27a27a27a27a27a27a27a27a27a27a27",
  gitDirty: false,
  cortexVersion: "2.3.0",
  executedAt: "2026-12-17T12:00:00.000Z",
  environment: FIXED_ENVIRONMENT,
  bootstrapSeed: 42,
  samplingSeed: 42,
  resamples: 2000,
};

const GRAPHRAG_METADATA: GraphRagBenchRunMetadata = {
  gitCommit: "a27a27a27a27a27a27a27a27a27a27a27a27a27a27",
  gitDirty: false,
  cortexVersion: "2.3.0",
  executedAt: "2026-12-17T12:00:00.000Z",
  environment: FIXED_ENVIRONMENT,
  bootstrapSeed: 42,
  samplingSeed: 42,
  resamples: 2000,
};

function makeStarkKb(domain: StarkDatasetSlice["domain"]): StarkKnowledgeBase {
  return {
    domain,
    kbMode: "full_kb",
    nodes: [
      {
        id: "n1",
        type: "product",
        attributes: {
          name: "Solar lantern",
          description: "portable solar lantern with bright light",
          brand: "sunbeam",
        },
      },
      {
        id: "n2",
        type: "product",
        attributes: {
          name: "Wind turbine",
          description: "wind turbine blade inspection and maintenance",
          brand: "aero",
        },
      },
      {
        id: "n3",
        type: "product",
        attributes: {
          name: "Battery cooler",
          description: "lithium battery thermal cooling cold plate",
          brand: "cold",
        },
      },
    ],
    edges: [
      { from: "n1", predicate: "also_bought", to: "n3", weight: 0.7 },
      { from: "n2", predicate: "also_viewed", to: "n1" },
    ],
  };
}

function makeStarkSlice(domain: StarkDatasetSlice["domain"]): StarkDatasetSlice {
  return {
    domain,
    kb: makeStarkKb(domain),
    testMode: "full_test",
    queries: [
      {
        id: "h1",
        query: "solar lantern bright light",
        provenance: "human_verified",
        answerNodeIds: ["n1"],
      },
      {
        id: "s1",
        query: "wind turbine maintenance",
        provenance: "synthesized",
        answerNodeIds: ["n2"],
      },
    ],
  };
}

/* ------------------------------------------------------------------------- */
/* STaRK metadata & official metric protocol                                  */
/* ------------------------------------------------------------------------- */

describe("STaRK protocol metadata", () => {
  test("covers amazon/mag/prime with official metrics (NOT nDCG@10) and 263 human-verified queries", () => {
    expect([...STARK_DOMAINS]).toEqual(["amazon", "mag", "prime"]);
    expect(STARK_HUMAN_VERIFIED_QUERY_COUNT).toBe(263);
    expect([...STARK_METRIC_NAMES]).toEqual(["Hit@1", "Hit@5", "Recall@20", "MRR"]);
    expect(STARK_METRIC_NAMES as readonly string[]).not.toContain("nDCG@10");
    expect(STARK_USES_NDCG_AT_10).toBe(false);
    expect(STARK_PRIMARY_METRIC).toBe("Hit@1");

    expect(STARK_UPSTREAM_LLM_EXTRACTION_VERIFICATION_RATES).toEqual({
      amazon: 0.866,
      mag: 0.989,
      prime: 0.923,
    });
    expect(STARK_DOMAIN_METADATA.amazon.llmExtractionVerificationPercent).toBe("86.6%");
    expect(STARK_DOMAIN_METADATA.mag.llmExtractionVerificationPercent).toBe("98.9%");
    expect(STARK_DOMAIN_METADATA.prime.llmExtractionVerificationPercent).toBe("92.3%");
    for (const domain of STARK_DOMAINS) {
      expect(STARK_DOMAIN_METADATA[domain].id).toBe(domain);
      expect(STARK_DOMAIN_METADATA[domain].llmExtractionVerificationRate).toBeGreaterThan(0.8);
      expect(STARK_DOMAIN_METADATA[domain].license).toContain("MIT");
    }
  });

  test("scores Hit@1, Hit@5, Recall@20 and MRR with exact hand-calculated values", () => {
    const query: StarkQuery = {
      id: "q-multi",
      query: "multi answer query",
      provenance: "human_verified",
      answerNodeIds: ["a1", "a2", "a3"],
    };
    // a1 at rank 3 (inside top5), a2 at rank 25 (outside top20), a3 absent.
    const ranking = [
      "x1",
      "x2",
      "a1",
      ...Array.from({ length: 21 }, (_, index) => `y${index}`),
      "a2",
    ];
    const score = scoreStarkQuery("amazon", query, ranking);
    expect(score.hitAt1).toBe(0);
    expect(score.hitAt5).toBe(1);
    expect(score.mrr).toBeCloseTo(1 / 3, 12);
    // Only a1 is inside top20: 1 of 3 relevant answers found.
    expect(score.recallAt20).toBeCloseTo(1 / 3, 12);
    expect(score.answerCount).toBe(3);
    expect(score.rankedTop20).toHaveLength(20);
    expect(score.rankedTop1).toBe("x1");
    expect("ndcgAt10" in score).toBe(false);

    const perfect = scoreStarkQuery(
      "amazon",
      { ...query, answerNodeIds: ["a1"] },
      ["a1", "x"],
    );
    expect(perfect.hitAt1).toBe(1);
    expect(perfect.hitAt5).toBe(1);
    expect(perfect.recallAt20).toBe(1);
    expect(perfect.mrr).toBe(1);

    // Answer at rank exactly 20 counts for Recall@20; rank 21 does not.
    const rank20 = Array.from({ length: 19 }, (_, index) => `z${index}`);
    rank20.push("a1");
    const atTwenty = scoreStarkQuery(
      "mag",
      { ...query, answerNodeIds: ["a1"] },
      rank20,
    );
    expect(atTwenty.recallAt20).toBe(1);
    expect(atTwenty.hitAt5).toBe(0);
    expect(atTwenty.mrr).toBeCloseTo(1 / 20, 12);
  });

  test("maps semi-structured KB nodes and typed edges into Cortex evidence/entities/relations", () => {
    const kb = makeStarkKb("amazon");
    const mapped = mapStarkKbToCortex(kb, { scopeId: "scope-stark" });
    expect(mapped.evidence).toHaveLength(3);
    expect(mapped.entities).toHaveLength(3);
    expect(mapped.relations).toHaveLength(2);

    const nodeText = flattenStarkNodeText(kb.nodes[0]!);
    expect(nodeText).toContain("name: Solar lantern");
    expect(nodeText).toContain("description: portable solar lantern with bright light");
    const firstEvidence = mapped.evidence[0];
    expect(firstEvidence?.scopeId).toBe("scope-stark");
    expect(firstEvidence?.sourceUri).toBe("stark://amazon/n1");
    expect(firstEvidence?.sourceClass).toBe("stark_kb_node");
    expect(firstEvidence?.content).toBe(nodeText);
    expect(firstEvidence?.metadata?.starkDomain).toBe("amazon");
    expect(firstEvidence?.metadata?.starkNodeId).toBe("n1");
    expect(firstEvidence?.metadata?.starkKbMode).toBe("full_kb");

    expect(mapped.entities[0]).toEqual({
      name: starkEntityName("amazon", "n1"),
      kind: "product",
    });
    expect(starkEntityName("amazon", "n1")).toBe("stark:amazon:n1");
    expect(mapped.relations[0]).toEqual({
      from: "stark:amazon:n1",
      predicate: "also_bought",
      to: "stark:amazon:n3",
      weight: 0.7,
    });
    expect(mapped.relations[1]).toEqual({
      from: "stark:amazon:n2",
      predicate: "also_viewed",
      to: "stark:amazon:n1",
      weight: 1,
    });

    const badKb: StarkKnowledgeBase = {
      ...kb,
      edges: [{ from: "n1", predicate: "dangling", to: "missing" }],
    };
    expect(() => mapStarkKbToCortex(badKb)).toThrow(/unknown target node/i);
  });
});

/* ------------------------------------------------------------------------- */
/* STaRK provenance separation & subsample labeling                           */
/* ------------------------------------------------------------------------- */

describe("STaRK provenance separation and subsample labeling", () => {
  test("strictly separates human-verified from synthesized queries in evaluation and manifest", async () => {
    const slice = makeStarkSlice("amazon");
    const split = splitStarkQueriesByProvenance(slice.queries);
    expect(split.human_verified.map((entry) => entry.id)).toEqual(["h1"]);
    expect(split.synthesized.map((entry) => entry.id)).toEqual(["s1"]);

    // Scripted arm ranks s1's answer first and h1's answer third.
    const scripted: StarkRetrievalArm = {
      id: "scripted-split",
      kind: "scripted",
      retrieve(request) {
        if (request.query.provenance === "human_verified") {
          return ["n2", "n3", "n1"];
        }
        return ["n2", "n1", "n3"];
      },
    };
    const evaluation = await evaluateStarkArm({
      arm: scripted,
      slices: [slice],
      resamples: 200,
    });
    const amazon = evaluation.domains.amazon;
    expect(amazon).toBeDefined();
    if (!amazon) throw new Error("expected amazon evaluation");
    expect(amazon.fullKb).toBe(true);
    expect(amazon.testSubsample10Pct).toBe(false);
    expect(amazon.splits.human_verified.nQueriesSelected).toBe(1);
    expect(amazon.splits.synthesized.nQueriesSelected).toBe(1);
    expect(amazon.splits.human_verified.metrics.hitAt1.mean).toBe(0);
    expect(amazon.splits.human_verified.metrics.hitAt5.mean).toBe(1);
    expect(amazon.splits.human_verified.metrics.mrr.mean).toBeCloseTo(1 / 3, 6);
    expect(amazon.splits.synthesized.metrics.hitAt1.mean).toBe(1);
    expect(amazon.splits.synthesized.metrics.mrr.mean).toBe(1);
    expect(amazon.splits.human_verified.metrics).not.toEqual(
      amazon.splits.synthesized.metrics,
    );
    const manifest = buildStarkManifest({
      evaluation,
      metadata: STARK_METADATA,
    });
    expect(manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
    expect(
      manifest.suites.map((suite) => suite.id).sort(),
    ).toEqual([
      "stark/amazon/human_verified/scripted-split",
      "stark/amazon/synthesized/scripted-split",
    ]);
    for (const suite of manifest.suites) {
      expect(suite.primaryMetric).toBe("Hit@1");
      expect(suite.lowSampleWarning).toBe(true);
    }
    expect(manifest.flags.ndcg10Used).toBe(false);
    expect(manifest.flags.metricSet).toBe("Hit@1,Hit@5,Recall@20,MRR");
    expect(manifest.flags.stark_amazon_human_verified_hitAt1).toBe(0);
    expect(manifest.flags.stark_amazon_synthesized_hitAt1).toBe(1);
    expect(manifest.flags.stark_amazon_human_verified_mrr).toBeCloseTo(1 / 3, 6);
    expect(manifest.flags.stark_amazon_synthesized_mrr).toBe(1);
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
  });

  test("flags 10% test-subsample mode and subsampled KB distinctly from full KB mode", async () => {
    const queries: StarkQuery[] = [];
    for (let index = 0; index < 20; index += 1) {
      queries.push({
        id: `q${String(index).padStart(2, "0")}`,
        query: index % 2 === 0 ? "solar lantern bright light" : "wind turbine maintenance",
        provenance: index % 2 === 0 ? "human_verified" : "synthesized",
        answerNodeIds: index % 2 === 0 ? ["n1"] : ["n2"],
      });
    }
    const baseSlice: StarkDatasetSlice = {
      domain: "amazon",
      kb: makeStarkKb("amazon"),
      queries,
    };
    expect(STARK_TEST_SUBSAMPLE_FRACTION).toBe(0.1);
    const sliceStats = summarizeStarkSlice(baseSlice);
    expect(sliceStats.humanVerifiedAvailable).toBe(10);
    expect(sliceStats.synthesizedAvailable).toBe(10);

    const selectedA = selectStarkQueries(queries, "test_subsample_10pct", 42);
    const selectedB = selectStarkQueries(queries, "test_subsample_10pct", 42);
    expect(selectedA).toHaveLength(2);
    expect(selectedA.map((query) => query.id)).toEqual(
      selectedB.map((query) => query.id),
    );
    expect(selectStarkQueries(queries, "full_test", 42)).toHaveLength(20);

    const fullArm = createStarkBm25Arm();
    const fullEval = await evaluateStarkArm({
      arm: fullArm,
      slices: [baseSlice],
      testMode: "full_test",
      resamples: 200,
    });
    expect(fullEval.domains.amazon?.fullKb).toBe(true);
    expect(fullEval.domains.amazon?.testSubsample10Pct).toBe(false);
    expect(fullEval.domains.amazon?.nQueriesSelected).toBe(20);
    const fullManifest = buildStarkManifest({
      evaluation: fullEval,
      metadata: STARK_METADATA,
    });
    expect(fullManifest.flags.stark_amazon_testMode).toBe("full_test");
    expect(fullManifest.flags.testSubsample10Pct).toBe(false);
    expect(fullManifest.flags.subsampled).toBe(false);
    expect(fullManifest.flags.fullKbAllDomains).toBe(true);
    expect(fullManifest.datasets[0]?.accessStatus).toBe("public_stark_release");
    expect(verifyBenchmarkManifest(fullManifest).ok).toBe(true);

    const subEval = await evaluateStarkArm({
      arm: fullArm,
      slices: [baseSlice],
      testMode: "test_subsample_10pct",
      resamples: 200,
    });
    const subDomain = subEval.domains.amazon;
    expect(subDomain?.testSubsample10Pct).toBe(true);
    expect(subDomain?.fullKb).toBe(true);
    expect(subDomain?.nQueriesSelected).toBe(2);
    expect(subDomain?.querySubsampleFraction).toBeCloseTo(0.1, 12);
    const subManifest = buildStarkManifest({
      evaluation: subEval,
      metadata: STARK_METADATA,
    });
    expect(subManifest.flags.stark_amazon_testMode).toBe("test_subsample_10pct");
    expect(subManifest.flags.testSubsample10Pct).toBe(true);
    expect(subManifest.flags.subsampled).toBe(true);
    expect(subManifest.flags.stark_amazon_querySubsampleFraction).toBeCloseTo(
      0.1,
      12,
    );
    expect(subManifest.datasets[0]?.nQueries).toBe(2);
    expect(subManifest.datasets[0]?.accessStatus).toBe(
      "public_stark_release_subsampled",
    );
    expect(subManifest.datasets[0]?.splitRule).toContain(
      "testMode=test_subsample_10pct",
    );
    expect(verifyBenchmarkManifest(subManifest).ok).toBe(true);

    // A subsampled KB is flagged fullKb=false even in full_test query mode.
    const kbSubsampleSlice: StarkDatasetSlice = {
      ...baseSlice,
      kb: { ...makeStarkKb("amazon"), kbMode: "subsampled" },
    };
    const kbSubEval = await evaluateStarkArm({
      arm: fullArm,
      slices: [kbSubsampleSlice],
      resamples: 200,
    });
    expect(kbSubEval.domains.amazon?.fullKb).toBe(false);
    expect(kbSubEval.domains.amazon?.kbMode).toBe("subsampled");
    const kbSubManifest = buildStarkManifest({
      evaluation: kbSubEval,
      metadata: STARK_METADATA,
    });
    expect(kbSubManifest.flags.stark_amazon_fullKb).toBe(false);
    expect(kbSubManifest.flags.fullKbAllDomains).toBe(false);
    expect(kbSubManifest.flags.subsampled).toBe(true);
    expect(kbSubManifest.datasets[0]?.splitRule).toContain("kbMode=subsampled");
    expect(verifyBenchmarkManifest(kbSubManifest).ok).toBe(true);
  });
});

/* ------------------------------------------------------------------------- */
/* STaRK fair arms, paired stats and manifest                                 */
/* ------------------------------------------------------------------------- */

describe("STaRK fair baseline arms and manifest", () => {
  test("BM25 vs Cortex Tier A/C/D comparison emits seeded bootstrap CIs and verified manifest", async () => {
    const slices = STARK_DOMAINS.map((domain) => makeStarkSlice(domain));
    const cortexEnvBefore = Object.keys(process.env)
      .filter((key) => key.startsWith("CORTEX_"))
      .sort();
    const tierC = createStarkCortexTierCArm({
      retrieve(request) {
        // Deliberately return reversed BM25 order to exercise pairing.
        return createStarkBm25Arm().retrieve(request);
      },
    });
    const tierD = createStarkCortexTierDArm({
      mode: "graph_only",
      async retrieve(request) {
        const kb = request.kb;
        const edgeTargets = new Map<string, string[]>();
        for (const edge of kb.edges) {
          const list = edgeTargets.get(edge.from) ?? [];
          list.push(edge.to);
          edgeTargets.set(edge.from, list);
        }
        const bm25 = createStarkBm25Arm();
        const lexical = await Promise.resolve(bm25.retrieve(request));
        const expanded: string[] = [];
        for (const id of [...lexical]) {
          expanded.push(id);
          for (const target of edgeTargets.get(id) ?? []) expanded.push(target);
        }
        return expanded;
      },
    });

    const evaluation = await evaluateStark({
      slices,
      arms: [
        createStarkBm25Arm(),
        createStarkCortexTierAArm(),
        tierC,
        tierD,
      ],
      baselineArmId: "bm25",
      testMode: "full_test",
      seed: 42,
      resamples: 200,
      datasetRevision: STARK_DEFAULT_DATASET_REVISION,
    });
    const cortexEnvAfter = Object.keys(process.env)
      .filter((key) => key.startsWith("CORTEX_"))
      .sort();
    expect(cortexEnvAfter).toEqual(cortexEnvBefore);

    expect(evaluation.armOrder).toEqual([
      "bm25",
      "cortex_tier_a",
      "cortex_tier_c",
      "cortex_tier_d_graph_only",
    ]);
    expect(evaluation.armOrder.every((id) => evaluation.arms[id] !== undefined)).toBe(true);
    expect(Object.keys(evaluation.paired).sort()).toEqual([
      "cortex_tier_a",
      "cortex_tier_c",
      "cortex_tier_d_graph_only",
    ]);

    for (const armId of evaluation.armOrder) {
      const armEval = evaluation.arms[armId];
      if (!armEval) throw new Error(`missing evaluation for ${armId}`);
      expect(armEval.domainOrder).toEqual(["amazon", "mag", "prime"]);
      expect(armEval.missingDomains).toEqual([]);
      expect(armEval.datasetReceipts).toHaveLength(3);
      for (const domain of STARK_DOMAINS) {
        const domainEval = armEval.domains[domain];
        if (!domainEval) throw new Error(`missing domain ${domain}`);
        const human = domainEval.splits.human_verified.metrics;
        const synth = domainEval.splits.synthesized.metrics;
        for (const metrics of [human, synth]) {
          expect(metrics.n).toBe(1);
          for (const metric of [
            metrics.hitAt1,
            metrics.hitAt5,
            metrics.recallAt20,
            metrics.mrr,
          ]) {
            expect(metric.ci95[0]).toBeLessThanOrEqual(metric.ci95[1]);
            expect(metric.lowSampleWarning).toBe(true);
          }
        }
      }
      const manifest = buildStarkManifest({
        evaluation: armEval,
        metadata: STARK_METADATA,
      });
      const verification = verifyBenchmarkManifest(manifest);
      expect(verification.ok).toBe(true);
      expect(verification.errors).toEqual([]);
      expect(manifest.datasets).toHaveLength(3);
      expect(manifest.datasets.map((dataset) => dataset.id).sort()).toEqual([
        "stark_amazon",
        "stark_mag",
        "stark_prime",
      ]);
      for (const suite of manifest.suites) {
        expect(suite.origin).toBe("external");
        expect(suite.primaryMetric).toBe("Hit@1");
      }
      expect(manifest.suites).toHaveLength(6);
    }

    for (const armId of ["cortex_tier_a", "cortex_tier_c", "cortex_tier_d_graph_only"]) {
      const paired = evaluation.paired[armId];
      expect(paired).toBeDefined();
      if (!paired) continue;
      expect(paired.n).toBe(6);
      expect(paired.wins + paired.losses + paired.ties).toBe(6);
      expect(paired.signTestP).toBeGreaterThanOrEqual(0);
      expect(paired.signTestP).toBeLessThanOrEqual(1);
      expect(paired.ci95Delta[0]).toBeLessThanOrEqual(paired.ci95Delta[1]);
    }
    const tierA = evaluation.arms.cortex_tier_a;
    expect(tierA?.embedder?.model).toContain("cortex-ngram-hash");
    expect(tierA?.embedder?.dim).toBe(256);
    expect(tierA?.reranker?.model).toBe("rerank:cpu-cross-v1");
    const tierEManifest = buildStarkManifest({
      evaluation: tierA!,
      metadata: STARK_METADATA,
    });
    expect(tierEManifest.models.embedder.model).toBe("cortex-ngram-hash-v2@256");
    expect(tierEManifest.models.embedderDim).toBe(256);
    expect(verifyBenchmarkManifest(tierEManifest).ok).toBe(true);
  });
});

/* ------------------------------------------------------------------------- */
/* GraphRAG-Bench variant disambiguation                                      */
/* ------------------------------------------------------------------------- */

describe("GraphRAG-Bench variant disambiguation", () => {
  test("refuses unpinned graphrag-bench and unknown variants; accepts only explicit arxiv ids", () => {
    for (const bad of [undefined, null, "", "   ", "graphrag-bench", "graphrag_bench", "GraphRAG-Bench", "2506.99999"]) {
      expect(() => resolveGraphRagBenchVariant(bad)).toThrow(/ambiguous|variant/i);
    }
    expect(() => resolveGraphRagBenchVariant("graphrag-bench")).toThrow(/2506\.02404/);
    expect(() => resolveGraphRagBenchVariant("graphrag-bench")).toThrow(/2506\.05690/);
    expect(resolveGraphRagBenchVariant("2506.02404")).toBe("2506.02404");
    expect(resolveGraphRagBenchVariant(" 2506.05690 ")).toBe("2506.05690");
    expect([...GRAPHRAG_BENCH_VARIANTS]).toEqual(["2506.02404", "2506.05690"]);

    const a = GRAPHRAG_BENCH_VARIANT_METADATA["2506.02404"];
    const b = GRAPHRAG_BENCH_VARIANT_METADATA["2506.05690"];
    expect(a.officialRows).toBe(1018);
    expect(a.repository).toBe("jeremycp3/GraphRAG-Bench");
    expect(a.hasQRels).toBe(false);
    expect(a.usesNdcgAt10).toBe(false);
    expect(a.datasetLicenseStatus).toBe("unverified");
    expect(a.license.toLowerCase()).toContain("unverified");
    expect(a.primaryMetrics).toEqual(["answer accuracy", "LLM-judged rationale"]);

    expect(b.officialRows).toBe(4072);
    expect(b.repository).toBe("GraphRAG-Bench/GraphRAG-Benchmark");
    expect(b.hasQRels).toBe(false);
    expect(b.usesNdcgAt10).toBe(false);
    expect(b.datasetLicenseStatus).toBe("unclear");
    expect(b.codeLicense).toBe("MIT");
    expect(b.license.toLowerCase()).toContain("unclear");
    expect(b.primaryMetrics).toEqual(["answer generation accuracy", "evidence evaluation"]);

    expect(GRAPHRAG_BENCH_NAME_COLLISION_NOTE).toContain("2506.02404");
    expect(GRAPHRAG_BENCH_NAME_COLLISION_NOTE).toContain("2506.05690");
    expect(getGraphRagBenchVariantMetadata("2506.05690").variant).toBe("2506.05690");
  });
});

/* ------------------------------------------------------------------------- */
/* GraphRAG-Bench Variant A execution                                         */
/* ------------------------------------------------------------------------- */

function variantAItems(): GraphRagBenchItem[] {
  return [
    {
      id: "a1",
      task: "fact_retrieval",
      corpus: "textbook",
      discipline: "biology",
      question: "Which organelle produces ATP?",
      referenceAnswer: "mitochondria",
      referenceRationale: "Mitochondria are the cellular site of ATP synthesis.",
    },
    {
      id: "a2",
      task: "fact_retrieval",
      corpus: "textbook",
      discipline: "biology",
      question: "What pigment absorbs red light in plants?",
      referenceAnswer: "chlorophyll",
    },
    {
      id: "a3",
      task: "complex_reasoning",
      corpus: "textbook",
      discipline: "physics",
      question: "Why does a closed orbit remain stable?",
      referenceAnswer: "centripetal force",
    },
  ];
}

function makeDeterministicReader(pattern: RegExp): GraphRagBenchAnswerReader {
  return {
    id: "test-reader-v1",
    revision: "reader-rev-1",
    read({ item }) {
      const expected = item.referenceAnswer ?? "";
      if (pattern.test(item.id)) {
        return { answer: expected, rationale: `because ${expected}` };
      }
      return { answer: "incorrect answer" };
    },
  };
}

function makeDeterministicJudge(): GraphRagBenchRationaleJudge {
  return {
    id: "test-judge-v1",
    revision: "judge-rev-1",
    judge({ item, answer }) {
      const correct = item.referenceAnswer !== undefined && answer === item.referenceAnswer;
      return {
        answerCorrect: correct,
        rationaleScore: correct ? 0.9 : 0.3,
        notes: correct ? "correct" : "wrong",
      };
    },
  };
}

describe("GraphRAG-Bench Variant A (arXiv:2506.02404)", () => {
  test("evaluates accuracy + LLM-judged rationale through injectable reader/judge and emits a verified manifest", async () => {
    const evaluation = await evaluateGraphRagBenchVariantA({
      variant: "2506.02404",
      items: variantAItems(),
      reader: makeDeterministicReader(/^a[13]$/),
      judge: makeDeterministicJudge(),
      resamples: 200,
    });
    expect(evaluation.variant).toBe("2506.02404");
    expect(evaluation.hasQRels).toBe(false);
    expect(evaluation.usesNdcgAt10).toBe(false);
    expect(evaluation.evidenceEvaluated).toBe(false);
    expect(evaluation.taskOrder).toEqual(["fact_retrieval", "complex_reasoning"]);
    expect(evaluation.overall.n).toBe(3);
    expect(evaluation.overall.answerAccuracy.passed).toBe(2);
    expect(evaluation.overall.answerAccuracy.n).toBe(3);
    expect(evaluation.overall.answerAccuracy.rate).toBeCloseTo(2 / 3, 12);
    expect(evaluation.overall.answerAccuracy.ci95[0]).toBeLessThan(
      evaluation.overall.answerAccuracy.rate,
    );
    expect(evaluation.overall.answerAccuracy.ci95[1]).toBeGreaterThan(
      evaluation.overall.answerAccuracy.rate,
    );
    expect(evaluation.overall.rationaleScore.mean).toBeCloseTo(
      (0.9 + 0.9 + 0.3) / 3,
      6,
    );
    expect(evaluation.overall.rationaleScore.lowSampleWarning).toBe(true);
    expect(evaluation.overall.evidenceRecallAtK).toBeUndefined();

    const factTask = evaluation.tasks.fact_retrieval;
    expect(factTask?.n).toBe(2);
    expect(factTask?.answerAccuracy.passed).toBe(1);
    expect(factTask?.answerAccuracy.rate).toBe(0.5);
    expect(factTask?.rationaleScore.mean).toBeCloseTo(0.6, 6);
    const reasoningTask = evaluation.tasks.complex_reasoning;
    expect(reasoningTask?.n).toBe(1);
    expect(reasoningTask?.answerAccuracy.rate).toBe(1);
    expect(reasoningTask?.lowSampleWarning).toBe(true);

    const manifest: BenchmarkManifest = buildGraphRagBenchManifest({
      evaluation,
      metadata: GRAPHRAG_METADATA,
    });
    expect(manifest.schema).toBe(BENCHMARK_MANIFEST_SCHEMA);
    expect(manifest.profile).toBe("external");
    expect(manifest.datasets).toHaveLength(1);
    const receipt = manifest.datasets[0];
    expect(receipt?.id).toBe("graphrag_bench_2506_02404");
    expect(receipt?.license.toLowerCase()).toContain("unverified");
    expect(receipt?.accessStatus).toBe("license_review");
    expect(receipt?.splitRule).toContain("2506.02404");
    expect(receipt?.splitRule).toContain("hasQrels=false");
    expect(receipt?.splitRule).toContain("usesNdcgAt10=false");
    expect(receipt?.nQueries).toBe(3);
    expect(manifest.flags.graphragBenchVariant).toBe("2506.02404");
    expect(manifest.flags.hasQrels).toBe(false);
    expect(manifest.flags.usesNdcgAt10).toBe(false);
    expect(manifest.flags.licenseReviewRequired).toBe(true);
    expect(manifest.flags.licenseStatus).toBe("unverified");
    expect(manifest.models.readerModel).toMatchObject({
      model: "test-reader-v1",
      revision: "reader-rev-1",
    });
    expect(manifest.models.judgeModel).toMatchObject({
      model: "test-judge-v1",
      revision: "judge-rev-1",
    });

    const suiteIds = manifest.suites.map((suite) => suite.id);
    expect(suiteIds).toContain(
      "graphrag_bench/2506.02404/fact_retrieval/answer_accuracy",
    );
    expect(suiteIds).toContain(
      "graphrag_bench/2506.02404/fact_retrieval/rationale_score",
    );
    expect(suiteIds).toContain(
      "graphrag_bench/2506.02404/overall/answer_accuracy",
    );
    for (const suite of manifest.suites) {
      expect(suite.origin).toBe("external");
      expect(suite.primaryMetric.toLowerCase()).toContain("llm-judged");
      expect(suite.primaryMetric.toLowerCase()).toContain("no ndcg@10/qrels");
      expect(suite.primaryMetric).not.toBe("nDCG@10");
    }
    const accuracySuite = manifest.suites.find(
      (suite) => suite.id === "graphrag_bench/2506.02404/overall/answer_accuracy",
    );
    expect(accuracySuite?.score).toBeCloseTo(2 / 3, 12);
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
  });

  test("dispatcher refuses missing variant and adapter refuses the wrong variant id", async () => {
    const items = variantAItems();
    const reader = makeDeterministicReader(/.*/);
    const judge = makeDeterministicJudge();
    await expect(
      evaluateGraphRagBenchVariantA({
        // @ts-expect-error deliberately wrong variant at runtime
        variant: "2506.05690",
        items,
        reader,
        judge,
      }),
    ).rejects.toThrow(/2506\.02404/);
    await expect(
      evaluateGraphRagBench({
        // @ts-expect-error deliberately unpinned variant at runtime
        variant: "graphrag-bench",
        items,
        reader,
        judge,
      }),
    ).rejects.toThrow(/variant|ambiguous/i);
    const dispatched = await evaluateGraphRagBench({
      variant: "2506.02404",
      items,
      reader,
      judge,
      resamples: 100,
    });
    expect(dispatched.variant).toBe("2506.02404");
  });
});

/* ------------------------------------------------------------------------- */
/* GraphRAG-Bench Variant B execution                                         */
/* ------------------------------------------------------------------------- */

function variantBItems(): GraphRagBenchItem[] {
  return [
    {
      id: "b1",
      task: "fact_retrieval",
      corpus: "medical",
      question: "What is the first-line treatment for condition X?",
      referenceAnswer: "drug A",
      goldEvidenceIds: ["e1", "e2"],
    },
    {
      id: "b2",
      task: "complex_reasoning",
      corpus: "medical",
      question: "Why do symptoms cascade after pathway Y activation?",
      referenceAnswer: "feedback loop",
      goldEvidenceIds: ["e2"],
    },
    {
      id: "b3",
      task: "contextual_summarization",
      corpus: "novel",
      question: "Summarize the chapter where the protagonist leaves home.",
      referenceAnswer: "the departure",
      goldEvidenceIds: ["e3"],
    },
    {
      id: "b4",
      task: "creative_generation",
      corpus: "novel",
      question: "Write an alternate ending in the style of the novel.",
      referenceAnswer: "alternate ending",
      goldEvidenceIds: ["e4"],
    },
  ];
}

function variantBCorpus(): GraphRagBenchEvidence[] {
  return [
    { id: "e1", title: "Medical guideline", text: "Drug A is first-line for condition X." },
    { id: "e2", title: "Pathway review", text: "Pathway Y creates a feedback loop." },
    { id: "e3", title: "Novel chapter 3", text: "The protagonist leaves home." },
    { id: "e4", title: "Novel style guide", text: "The novel uses sparse prose." },
  ];
}

describe("GraphRAG-Bench Variant B (arXiv:2506.05690)", () => {
  test("evaluates generation + evidence recall/precision through injectable reader/judge and emits a verified manifest", async () => {
    const seenEvidenceTexts: string[] = [];
    const reader: GraphRagBenchAnswerReader = {
      id: "test-reader-v2",
      read({ item, retrievedEvidence }) {
        for (const evidence of retrievedEvidence) seenEvidenceTexts.push(evidence.text);
        return {
          answer: item.referenceAnswer ?? "",
          rationale: `grounded in ${retrievedEvidence.length} evidence items`,
        };
      },
    };
    const judge: GraphRagBenchRationaleJudge = {
      id: "test-judge-v2",
      judge({ item, answer }) {
        const correct = item.referenceAnswer !== undefined && answer === item.referenceAnswer;
        return { answerCorrect: correct, rationaleScore: correct ? 0.85 : 0.25 };
      },
    };
    const retrievedEvidenceByItem: Record<string, readonly string[]> = {
      b1: ["e1", "e2", "e4"], // gold e1,e2 => recall 1, precision 2/3
      b2: ["e4"], // gold e2 => recall 0, precision 0
      b3: ["e3"], // gold e3 => recall 1, precision 1
      b4: ["e4", "e4"], // deduped to [e4], gold e4 => recall 1, precision 1
    };

    const evaluation = await evaluateGraphRagBenchVariantB({
      variant: "2506.05690",
      items: variantBItems(),
      corpus: variantBCorpus(),
      reader,
      judge,
      retrievedEvidenceByItem,
      evidenceK: 3,
      resamples: 200,
    });
    expect(evaluation.variant).toBe("2506.05690");
    expect(evaluation.hasQRels).toBe(false);
    expect(evaluation.usesNdcgAt10).toBe(false);
    expect(evaluation.evidenceEvaluated).toBe(true);
    expect(evaluation.evidenceK).toBe(3);
    expect(evaluation.nDocuments).toBe(4);
    expect(evaluation.taskOrder).toEqual([
      "fact_retrieval",
      "complex_reasoning",
      "contextual_summarization",
      "creative_generation",
    ]);
    expect(evaluation.queryResults).toHaveLength(4);
    expect(seenEvidenceTexts.length).toBeGreaterThan(0);
    expect(seenEvidenceTexts).toContain("Drug A is first-line for condition X.");

    const b1 = evaluation.queryResults.find((row) => row.itemId === "b1");
    expect(b1?.answerCorrect).toBe(true);
    expect(b1?.rationaleScore).toBe(0.85);
    expect(b1?.retrievedEvidenceIds).toEqual(["e1", "e2", "e4"]);
    expect(b1?.evidenceRecallAtK).toBeCloseTo(1, 12);
    expect(b1?.evidencePrecisionAtK).toBeCloseTo(2 / 3, 12);
    const b2 = evaluation.queryResults.find((row) => row.itemId === "b2");
    expect(b2?.evidenceRecallAtK).toBe(0);
    expect(b2?.evidencePrecisionAtK).toBe(0);
    const b4 = evaluation.queryResults.find((row) => row.itemId === "b4");
    expect(b4?.retrievedEvidenceIds).toEqual(["e4"]);

    expect(evaluation.overall.answerAccuracy.rate).toBe(1);
    expect(evaluation.overall.rationaleScore.mean).toBeCloseTo(0.85, 6);
    expect(evaluation.overall.evidenceRecallAtK?.mean).toBeCloseTo(0.75, 6);
    expect(
      evaluation.overall.evidencePrecisionAtK?.mean,
    ).toBeCloseTo((2 / 3 + 0 + 1 + 1) / 4, 6);
    expect(evaluation.tasks.fact_retrieval?.evidenceRecallAtK?.n).toBe(1);
    expect(evaluation.tasks.creative_generation?.n).toBe(1);

    const manifest = buildGraphRagBenchManifest({
      evaluation,
      metadata: GRAPHRAG_METADATA,
    });
    expect(manifest.datasets[0]?.id).toBe("graphrag_bench_2506_05690");
    expect(manifest.datasets[0]?.license).toContain("MIT");
    expect(manifest.datasets[0]?.license.toLowerCase()).toContain("unclear");
    expect(manifest.datasets[0]?.accessStatus).toBe("license_review");
    expect(manifest.datasets[0]?.nDocuments).toBe(4);
    expect(manifest.datasets[0]?.nQueries).toBe(4);
    expect(manifest.flags.graphragBenchVariant).toBe("2506.05690");
    expect(manifest.flags.hasQrels).toBe(false);
    expect(manifest.flags.usesNdcgAt10).toBe(false);
    expect(manifest.flags.licenseReviewRequired).toBe(true);
    expect(manifest.flags.licenseStatus).toBe("unclear");
    expect(manifest.flags.codeLicense).toBe("MIT");
    expect(manifest.flags.evidenceEvaluated).toBe(true);
    const suiteIds = manifest.suites.map((suite) => suite.id);
    expect(suiteIds).toContain(
      "graphrag_bench/2506.05690/creative_generation/answer_accuracy",
    );
    expect(suiteIds).toContain(
      "graphrag_bench/2506.05690/creative_generation/evidence_recall@3",
    );
    expect(suiteIds).toContain(
      "graphrag_bench/2506.05690/overall/evidence_precision@3",
    );
    for (const suite of manifest.suites) {
      expect(suite.origin).toBe("external");
      expect(suite.primaryMetric).not.toBe("nDCG@10");
      if (suite.primaryMetric.startsWith("evidence_")) {
        expect(suite.primaryMetric).toMatch(/^evidence_(recall|precision)@3$/);
      } else {
        expect(suite.primaryMetric.toLowerCase()).toContain("no ndcg@10/qrels");
      }
    }
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
  });

  test("retrieveEvidence hook supplies evidence and adapter refuses the wrong variant id", async () => {
    const evaluation = await evaluateGraphRagBenchVariantB({
      variant: "2506.05690",
      items: variantBItems().slice(0, 2),
      corpus: variantBCorpus(),
      reader: makeDeterministicReader(/.*/),
      judge: makeDeterministicJudge(),
      retrieveEvidence({ item, k }) {
        expect(k).toBe(2);
        return item.id === "b1" ? ["e1", "e2"] : ["e1"];
      },
      evidenceK: 2,
      resamples: 100,
    });
    expect(evaluation.queryResults.every((row) => row.retrievedEvidenceIds.length > 0)).toBe(true);
    const b1 = evaluation.queryResults.find((row) => row.itemId === "b1");
    expect(b1?.evidenceRecallAtK).toBe(1);
    expect(b1?.evidencePrecisionAtK).toBe(1);

    await expect(
      evaluateGraphRagBenchVariantB({
        // @ts-expect-error deliberately wrong variant at runtime
        variant: "2506.02404",
        items: variantBItems().slice(0, 1),
        reader: makeDeterministicReader(/.*/),
        judge: makeDeterministicJudge(),
      }),
    ).rejects.toThrow(/2506\.05690/);
  });
});

/* ------------------------------------------------------------------------- */
/* Deferred KGQA record                                                       */
/* ------------------------------------------------------------------------- */

describe("deferred KGQA record", () => {
  test("documents webqsp and complexwebquestions as deferred with a defined revisit trigger", () => {
    expect(KGQA_DEFERRED_RECORD.status).toBe("deferred");
    expect(KGQA_DEFERRED_RECORD.reason.toLowerCase()).toContain("kgqa");
    expect(KGQA_DEFERRED_RECORD.reason.toLowerCase()).toContain("product claim");
    expect(KGQA_DEFERRED_RECORD.revisitTrigger.length).toBeGreaterThan(20);
    expect(KGQA_DEFERRED_RECORD.revisitTrigger.toLowerCase()).toContain("revisit");
    expect(KGQA_DEFERRED_RECORD.source).toContain("22-REPRODUCIBLE-BENCHMARKS");

    const ids = KGQA_DEFERRED_RECORD.datasets.map((dataset) => dataset.id).sort();
    expect(ids).toEqual(["complexwebquestions", "webqsp"]);
    for (const dataset of KGQA_DEFERRED_RECORD.datasets) {
      expect(dataset.status).toBe("deferred");
      expect(dataset.priority).toBe("deferred");
      expect(dataset.category).toBe("graph");
      expect(dataset.officialQueries).toBeGreaterThan(0);
      expect(dataset.reason.toLowerCase()).toContain("product claim");
      expect(dataset.blockingPrerequisite.toLowerCase()).toContain("freebase");
      expect(dataset.revisitTrigger).toBe(KGQA_DEFERRED_RECORD.revisitTrigger);
    }
    const webqsp = KGQA_DEFERRED_RECORD.datasets.find(
      (dataset) => dataset.id === "webqsp",
    );
    const cwq = KGQA_DEFERRED_RECORD.datasets.find(
      (dataset) => dataset.id === "complexwebquestions",
    );
    expect(webqsp?.officialQueries).toBe(4737);
    expect(cwq?.officialQueries).toBe(34689);
  });
});
