import { describe, expect, test } from "bun:test";

import { verifyBenchmarkManifest } from "../../credibility/src/manifest.ts";
import {
  ALCE_DATASETS,
  ALCE_DATASET_IDS,
  ALCE_DEV_EXAMPLES_PER_DATASET,
  ALCE_LICENSE,
  ALCE_UPSTREAM,
  buildAlceManifest,
  evaluateAlce,
  hasVerbatimQuote,
  parseAlceCitations,
  scoreAlceExample,
  scoreAsqaExactMatchRecall,
  scoreEli5SubclaimRecall,
  scoreQampariAnswers,
  type AlceDatasetInput,
  type AlceExample,
  type EntailmentChecker,
} from "../src/alce.ts";
import {
  RAGBENCH_COMPONENT_DATASET_COUNT,
  RAGBENCH_DATASETS,
  RAGBENCH_DATASET_IDS,
  RAGBENCH_DOMAINS,
  RAGBENCH_TRACE_CAVEATS,
  buildRagbenchTraceManifest,
  createLexicalTraceJudge,
  evaluateRagbench,
  evaluateRagbenchDataset,
  scoreTraceExample,
  splitTraceSentences,
  type RagbenchDatasetInput,
  type TraceExample,
  type TraceJudge,
} from "../src/ragbench-trace.ts";
import {
  KILT_CAVEATS,
  KILT_KNOWLEDGE_SOURCE_SIZE_GIB,
  KILT_TASKS,
  KILT_WIKIPEDIA_SNAPSHOT,
  TREC_JUDGMENT_PROVENANCES,
  TREC_SUPPORT_WEIGHTS,
  buildKiltManifest,
  buildTrecSupportManifest,
  computeKiltPageRetrieval,
  computeKiltScore,
  computeKiltTaskScore,
  evaluateKilt,
  evaluateTrecSupport,
  getKiltTaskSpec,
  kiltExactMatch,
  kiltRougeL,
  kiltTokenF1,
  normalizeKiltAnswer,
  parseTrecSupportLevel,
  scoreKiltExample,
  scoreTrecSupportAnswer,
  trecSupportWeight,
  validateTrecProvenance,
  type KiltExample,
  type TrecAnswerSentence,
  type TrecJudgmentProvenance,
  type TrecSupportExample,
} from "../src/trec-kilt.ts";

const TEST_ENV = {
  runtime: "bun test",
  os: "linux",
  arch: "x64",
  cpuCount: 4,
  totalMemoryMb: 8192,
};

const RUN_METADATA = {
  gitCommit: "e912c6600000000000000000000000000000000000",
  gitDirty: false,
  cortexVersion: "2.1.1",
  executedAt: "2026-12-17T12:00:00.000Z",
  environment: TEST_ENV,
  bootstrapSeed: 42,
  samplingSeed: 42,
  resamples: 2000,
};

/* ------------------------------------------------------------- helpers */

function simpleTokens(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Deterministic entailment fixture: hypothesis is entailed iff every token of
 * the hypothesis appears in the premise.
 */
const coverageChecker: EntailmentChecker = {
  id: "fixture-token-coverage-v1",
  entails(premise, hypothesis) {
    const hypothesisTokens = simpleTokens(hypothesis);
    if (hypothesisTokens.length === 0) return false;
    const premiseTokens = new Set(simpleTokens(premise));
    return hypothesisTokens.every((token) => premiseTokens.has(token));
  },
};

/* ===========================================================================
 * ALCE
 * ========================================================================= */

describe("ALCE protocol, citation parsing and citation metrics", () => {
  test("exports all three official dev datasets (1,000 examples each, no training set, MIT)", () => {
    expect(ALCE_UPSTREAM).toBe("princeton-nlp/ALCE");
    expect(ALCE_LICENSE).toContain("MIT");
    expect(ALCE_DATASET_IDS).toEqual(["asqa", "qampari", "eli5"]);
    expect(ALCE_DATASETS).toHaveLength(3);
    for (const dataset of ALCE_DATASETS) {
      expect(dataset.split).toBe("dev");
      expect(dataset.devExamples).toBe(ALCE_DEV_EXAMPLES_PER_DATASET);
      expect(dataset.devExamples).toBe(1000);
      expect(dataset.noTrainingSet).toBe(true);
    }
  });

  test("parses [1], [2] and [1][2] inline citations and maps them 1-based", () => {
    const parsed = parseAlceCitations(
      "Sentence one [1]. Sentence two [2][3]. Sentence three [1, 4].",
    );
    expect(parsed).toHaveLength(3);
    expect(parsed[0]?.text).toBe("Sentence one.");
    expect(parsed[0]?.citationIndices).toEqual([1]);
    expect(parsed[1]?.text).toBe("Sentence two.");
    expect(parsed[1]?.citationIndices).toEqual([2, 3]);
    expect(parsed[2]?.text).toBe("Sentence three.");
    expect(parsed[2]?.citationIndices).toEqual([1, 4]);
  });

  test("computes citation recall, leave-one-out citation precision and separate verbatim quote coverage", async () => {
    const example: AlceExample = {
      id: "alce-fixture-1",
      response:
        "Water boils at 100 degrees Celsius [1]. The moon is made of cheese [2]. Ice melts when heated [1][2].",
      passages: [
        {
          id: "p1",
          text: "Water boils at 100 degrees Celsius under standard pressure.",
        },
        {
          id: "p2",
          text: "Water boils at sea level and ice melts when heated.",
        },
      ],
    };
    const score = await scoreAlceExample({
      dataset: "asqa",
      example,
      entailmentChecker: coverageChecker,
    });
    expect(score.sentenceCount).toBe(3);
    expect(score.citedSentenceCount).toBe(3);
    expect(score.zeroCitationSentenceCount).toBe(0);
    expect(score.citationCount).toBe(4);
    expect(score.unresolvedCitationCount).toBe(0);
    // Sentences 1 and 3 are entailed, sentence 2 ("moon is made of cheese") is not.
    expect(score.entailedSentenceCount).toBe(2);
    expect(score.citationRecall).toBeCloseTo(2 / 3, 6);
    // Sentence 1: [1] contributes. Sentence 2: [2] does not. Sentence 3:
    // removing [1] leaves [2] which still entails, so [1] does not contribute;
    // removing [2] breaks entailment, so [2] contributes. Total 2 / 4 = 0.5.
    expect(score.contributingCitationCount).toBe(2);
    expect(score.citationPrecision).toBeCloseTo(0.5, 6);
    // Verbatim 3-gram quote coverage over the 4 resolved cited pairs: hits for
    // sentence 1 / passage 1 and sentence 3 / passage 2 only.
    expect(score.verbatimQuoteHits).toBe(2);
    expect(score.verbatimQuotePairs).toBe(4);
    expect(score.verbatimQuoteCoverage).toBeCloseTo(0.5, 6);
  });

  test("jointly necessary citations each contribute (not redundant)", async () => {
    const score = await scoreAlceExample({
      dataset: "asqa",
      example: {
        id: "joint",
        response: "Alpha beta gamma delta [1][2].",
        passages: [
          { id: "p1", text: "Alpha beta facts." },
          { id: "p2", text: "Gamma delta facts." },
        ],
      },
      entailmentChecker: coverageChecker,
    });
    expect(score.citationRecall).toBe(1);
    expect(score.citationPrecision).toBe(1);
    expect(score.contributingCitationCount).toBe(2);
  });

  test("verbatim quote coverage is additive and does not alter official citation metrics", async () => {
    const alwaysEntailed: EntailmentChecker = {
      id: "always-true",
      entails: () => true,
    };
    const score = await scoreAlceExample({
      dataset: "asqa",
      example: {
        id: "paraphrase",
        response:
          "H2O reaches boiling point at one hundred degrees [1].",
        passages: [
          {
            id: "p1",
            text: "Water boils at 100 degrees Celsius under standard pressure.",
          },
        ],
      },
      entailmentChecker: alwaysEntailed,
    });
    expect(score.citationRecall).toBe(1);
    expect(score.citationPrecision).toBe(1);
    expect(score.verbatimQuoteCoverage).toBe(0);
    expect(hasVerbatimQuote("Water boils at 100 degrees", "Water boils at 100 degrees Celsius")).toBe(
      true,
    );
    expect(hasVerbatimQuote("completely different paraphrase", "Water boils at 100 degrees Celsius")).toBe(
      false,
    );
  });

  test("scores ASQA exact-match recall, QAMPARI precision/recall with recall-5 cap, and ELI5 subclaim recall", async () => {
    expect(
      scoreAsqaExactMatchRecall("The capital of France is PARIS!", [
        "Paris",
        "Lyon",
      ]),
    ).toBeCloseTo(0.5, 6);
    expect(
      scoreAsqaExactMatchRecall("It is Paris, France.", [
        ["Paris", "Paris, France"],
        ["Lyon"],
      ]),
    ).toBeCloseTo(0.5, 6);

    const qampari = scoreQampariAnswers(
      ["alpha", "zeta", "eta"],
      ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta"],
    );
    expect(qampari.predictedCount).toBe(3);
    expect(qampari.goldCount).toBe(7);
    expect(qampari.cappedGoldCount).toBe(5);
    expect(qampari.cap).toBe(5);
    // All three predictions are gold answers -> precision 1.
    expect(qampari.precision).toBeCloseTo(1, 6);
    // Recall-5 cap only credits the first 5 gold answers: only "alpha" matched.
    expect(qampari.recall).toBeCloseTo(1 / 5, 6);

    const eli5 = await scoreEli5SubclaimRecall(
      "Plants need sunlight to grow. Roots absorb water.",
      [
        "plants need sunlight to grow",
        "roots absorb water",
        "photosynthesis creates oxygen",
      ],
      coverageChecker,
    );
    expect(eli5).toBeCloseTo(2 / 3, 6);
  });

  test("evaluateAlce aggregates per dataset and emits a verified benchmark manifest", async () => {
    const datasetInputs: AlceDatasetInput[] = [
      {
        dataset: "asqa",
        examples: [
          {
            id: "asqa-1",
            response: "Water boils at 100 degrees Celsius [1].",
            passages: [
              {
                id: "a1",
                text: "Water boils at 100 degrees Celsius under standard pressure.",
              },
            ],
            goldAnswers: ["100 degrees Celsius"],
          },
        ],
      },
      {
        dataset: "qampari",
        examples: [
          {
            id: "qampari-1",
            response: "Alpha beta gamma [1].",
            passages: [
              { id: "q1", text: "Alpha beta gamma are listed in the table." },
            ],
            goldEntities: [
              "alpha",
              "beta",
              "gamma",
              "delta",
              "epsilon",
              "zeta",
              "eta",
            ],
            predictedAnswers: ["alpha", "beta", "zeta"],
          },
        ],
      },
      {
        dataset: "eli5",
        examples: [
          {
            id: "eli5-1",
            response:
              "Plants need sunlight to grow [1]. Roots absorb water [2].",
            passages: [
              { id: "e1", text: "Plants need sunlight to grow in soil." },
              { id: "e2", text: "Roots absorb water from soil." },
            ],
            goldSubclaims: [
              "plants need sunlight to grow",
              "roots absorb water",
              "photosynthesis creates oxygen",
            ],
          },
        ],
      },
    ];
    const evaluation = await evaluateAlce({
      datasets: datasetInputs,
      entailmentChecker: coverageChecker,
      seed: 42,
      resamples: 2000,
    });
    expect(evaluation.datasetOrder).toEqual(["asqa", "qampari", "eli5"]);
    expect(evaluation.totalExamples).toBe(3);
    expect(evaluation.entailmentCheckerId).toBe("fixture-token-coverage-v1");
    expect(evaluation.caveats.join(" ")).toContain("NLI");
    expect(evaluation.caveats.join(" ")).toContain("minimal citation set");

    const asqa = evaluation.datasets[0];
    const qampari = evaluation.datasets[1];
    const eli5 = evaluation.datasets[2];
    expect(asqa?.citationRecall.mean).toBe(1);
    expect(asqa?.citationPrecision.mean).toBe(1);
    expect(asqa?.correctness?.mean).toBe(1);
    expect(qampari?.citationRecall.mean).toBe(1);
    expect(qampari?.citationPrecision.mean).toBe(1);
    expect(qampari?.correctnessRecall?.mean).toBeCloseTo(2 / 5, 6);
    expect(qampari?.correctnessPrecision?.mean).toBeCloseTo(1, 6);
    expect(eli5?.citationRecall.mean).toBe(1);
    expect(eli5?.correctness?.mean).toBeCloseTo(2 / 3, 6);

    const manifest = buildAlceManifest({
      evaluation,
      metadata: RUN_METADATA,
      datasetInputs,
    });
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(manifest.schema).toBe("cortex/benchmark-manifest@1");
    expect(manifest.datasets).toHaveLength(3);
    expect(manifest.datasets.every((dataset) => dataset.origin === "external")).toBe(true);
    expect(manifest.datasets.map((dataset) => dataset.license)).toEqual([
      ALCE_LICENSE,
      ALCE_LICENSE,
      ALCE_LICENSE,
    ]);
    expect(manifest.datasets[0]?.splitRule).toContain("dev");
    expect(manifest.datasets[0]?.splitRule).toContain("no training set");
    expect(manifest.flags.entailmentChecker).toBe("fixture-token-coverage-v1");
    expect(manifest.flags.verbatimQuoteCoverageSeparate).toBe(true);
    expect(String(manifest.flags.caveats)).toContain("partial support");
    expect(String(manifest.flags.caveats)).toContain("NLI");

    const citationRecallSuite = manifest.suites.find(
      (suite) => suite.id === "alce_asqa_citation_recall",
    );
    expect(citationRecallSuite?.origin).toBe("external");
    expect(citationRecallSuite?.score).toBeCloseTo(1, 6);
    const quoteSuite = manifest.suites.find(
      (suite) => suite.id === "alce_asqa_verbatim_quote_coverage",
    );
    expect(quoteSuite?.origin).toBe("cortex_authored");
    expect(quoteSuite?.primaryMetric).toContain("not an official ALCE metric");
    const qampariRecallSuite = manifest.suites.find(
      (suite) => suite.id === "alce_qampari_correctness_recall",
    );
    expect(qampariRecallSuite?.score).toBeCloseTo(2 / 5, 6);
    const eli5CorrectnessSuite = manifest.suites.find(
      (suite) => suite.id === "alce_eli5_correctness",
    );
    expect(eli5CorrectnessSuite?.score).toBeCloseTo(2 / 3, 6);
    // All suites in this synthetic small-n run carry low-sample warnings.
    expect(manifest.suites.every((suite) => suite.lowSampleWarning === true)).toBe(true);
    expect(verification.externalSuites.length).toBeGreaterThan(0);
    expect(verification.authoredSuites).toContain(
      "alce_asqa_verbatim_quote_coverage",
    );
  });
});

/* ===========================================================================
 * RAGBench / TRACe
 * ========================================================================= */

describe("RAGBench / TRACe components and the four TRACe metrics", () => {
  test("exports the 12 component datasets across the 5 domains", () => {
    expect(RAGBENCH_DATASETS).toHaveLength(12);
    expect(RAGBENCH_COMPONENT_DATASET_COUNT).toBe(12);
    expect(new Set(RAGBENCH_DATASET_IDS).size).toBe(12);
    expect(new Set(RAGBENCH_DATASETS.map((dataset) => dataset.domain))).toEqual(
      new Set(RAGBENCH_DOMAINS),
    );
    expect(RAGBENCH_DOMAINS).toHaveLength(5);
    expect(RAGBENCH_TRACE_CAVEATS.join(" ")).toContain("GPT-4");
    expect(RAGBENCH_TRACE_CAVEATS.join(" ")).toContain("DelucionQA");
    expect(RAGBENCH_TRACE_CAVEATS.join(" ")).toContain("0.96");
    expect(RAGBENCH_TRACE_CAVEATS.join(" ")).toContain("0.76");
    expect(RAGBENCH_TRACE_CAVEATS.join(" ")).toContain("not factual correctness");
  });

  test("computes Utilization, Relevance, Adherence and Completeness at sentence granularity", async () => {
    const c0 = "Rain forms when water vapor condenses.";
    const c1 = "Clouds hold water droplets high above.";
    const c2 = "Snow falls in cold mountain regions.";
    const c3 = "Volcanoes erupt molten lava.";
    const r0 = "Rain forms when water vapor condenses.";
    const r1 = "Clouds hold water droplets high above.";
    const relevant = new Set([c0, c1, c2]);
    const utilized = new Set([c0, c1, c3]);
    const grounded = new Set([r0, r1]);
    const judge: TraceJudge = {
      id: "fixture-trace-judge",
      relevance: (_query, sentence) => relevant.has(sentence),
      utilization: (sentence) => utilized.has(sentence),
      grounding: (sentence) => grounded.has(sentence),
    };
    const example: TraceExample = {
      id: "trace-1",
      query: "What causes rain?",
      retrievedContext: [c0, c1, c2, c3],
      response: `${r0} ${r1}`,
    };
    const score = await scoreTraceExample({
      dataset: "hotpotqa",
      example,
      judge,
    });
    expect(score.contextSentenceCount).toBe(4);
    expect(score.relevantContextCount).toBe(3);
    expect(score.utilizedContextCount).toBe(3);
    expect(score.relevantUtilizedContextCount).toBe(2);
    expect(score.responseSentenceCount).toBe(2);
    expect(score.groundedResponseCount).toBe(2);
    expect(score.utilization).toBeCloseTo(3 / 4, 6);
    expect(score.relevance).toBeCloseTo(3 / 4, 6);
    expect(score.adherence).toBe(1);
    expect(score.adherenceRate).toBe(1);
    expect(score.completeness).toBeCloseTo(2 / 3, 6);

    // One hallucinated response sentence breaks all-sentences adherence.
    const hallucinated = await scoreTraceExample({
      dataset: "hotpotqa",
      example: {
        id: "trace-hallucinated",
        query: "What causes rain?",
        retrievedContext: [c0, c1, c2, c3],
        response: `${r0} Martians grow purple crystals.`,
      },
      judge,
    });
    expect(hallucinated.adherence).toBe(0);
    expect(hallucinated.adherenceRate).toBeCloseTo(0.5, 6);
    expect(hallucinated.utilization).toBeCloseTo(3 / 4, 6);
    expect(hallucinated.relevance).toBeCloseTo(3 / 4, 6);
    expect(hallucinated.completeness).toBeCloseTo(2 / 3, 6);

    expect(splitTraceSentences("One sentence. Two sentences! Three?")).toHaveLength(3);
    const lexical = createLexicalTraceJudge({ minSharedTokens: 1 });
    expect(lexical.id).toContain("lexical");
  });

  test("evaluates datasets/domains and emits a verified benchmark manifest", async () => {
    const c0 = "Rain forms when water vapor condenses.";
    const c1 = "Clouds hold water droplets high above.";
    const c2 = "Snow falls in cold mountain regions.";
    const c3 = "Volcanoes erupt molten lava.";
    const r0 = "Rain forms when water vapor condenses.";
    const r1 = "Clouds hold water droplets high above.";
    const relevant = new Set([c0, c1, c2]);
    const utilized = new Set([c0, c1, c3]);
    const grounded = new Set([r0, r1]);
    const judge: TraceJudge = {
      id: "fixture-trace-judge",
      relevance: (_query, sentence) => relevant.has(sentence),
      utilization: (sentence) => utilized.has(sentence),
      grounding: (sentence) => grounded.has(sentence),
    };
    const exampleOne: TraceExample = {
      id: "trace-1",
      query: "What causes rain?",
      retrievedContext: [c0, c1, c2, c3],
      response: `${r0} ${r1}`,
    };
    const exampleTwo: TraceExample = {
      id: "trace-2",
      query: "What causes rain?",
      retrievedContext: [c0, c1, c2, c3],
      response: `${r0} Martians grow purple crystals.`,
    };
    const datasetInputs: RagbenchDatasetInput[] = [
      { dataset: "hotpotqa", examples: [exampleOne, exampleTwo] },
      {
        dataset: "covidqa",
        examples: [
          {
            id: "covid-1",
            query: "What causes rain?",
            retrievedContext: [c0, c1, c2, c3],
            response: r0,
          },
        ],
      },
    ];

    const hotpotqa = await evaluateRagbenchDataset({
      dataset: "hotpotqa",
      examples: [exampleOne, exampleTwo],
      judge,
      seed: 42,
      resamples: 2000,
    });
    expect(hotpotqa.n).toBe(2);
    expect(hotpotqa.utilization.mean).toBeCloseTo(0.75, 6);
    expect(hotpotqa.relevance.mean).toBeCloseTo(0.75, 6);
    expect(hotpotqa.adherence.mean).toBeCloseTo(0.5, 6);
    expect(hotpotqa.adherenceRate.mean).toBeCloseTo(0.75, 6);
    expect(hotpotqa.completeness.mean).toBeCloseTo(2 / 3, 6);
    expect(hotpotqa.domain).toBe("general");

    const evaluation = await evaluateRagbench({
      datasets: datasetInputs,
      judge,
      seed: 42,
      resamples: 2000,
    });
    expect(evaluation.datasetOrder).toEqual(["hotpotqa", "covidqa"]);
    expect(evaluation.domainOrder).toEqual(["general", "healthcare"]);
    expect(evaluation.totalExamples).toBe(3);
    expect(evaluation.perDomain.general?.utilization.mean).toBeCloseTo(0.75, 6);
    expect(evaluation.perDomain.healthcare?.adherence.mean).toBe(1);

    const manifest = buildRagbenchTraceManifest({
      evaluation,
      metadata: RUN_METADATA,
      datasetInputs,
    });
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(manifest.schema).toBe("cortex/benchmark-manifest@1");
    expect(manifest.datasets).toHaveLength(2);
    expect(manifest.datasets.every((dataset) => dataset.origin === "external")).toBe(true);
    expect(manifest.datasets[0]?.license).toContain("CC BY 4.0");
    expect(manifest.datasets[0]?.splitRule).toContain("TRACe");
    expect(manifest.flags.componentDatasetCount).toBe(12);
    expect(manifest.flags.domainCount).toBe(5);
    expect(manifest.flags.upstreamAnnotationsAreGpt4).toBe(true);
    expect(manifest.flags.measuresFactualCorrectness).toBe(false);
    expect(String(manifest.flags.caveats)).toContain("GPT-4");
    expect(String(manifest.flags.caveats)).toContain("not factual correctness");
    for (const metric of ["utilization", "relevance", "adherence", "completeness"]) {
      const suite = manifest.suites.find(
        (candidate) => candidate.id === `ragbench_hotpotqa_${metric}`,
      );
      expect(suite).toBeDefined();
      expect(suite?.origin).toBe("external");
      expect(suite?.lowSampleWarning).toBe(true);
    }
    expect(
      manifest.suites.find((suite) => suite.id === "ragbench_hotpotqa_adherence")?.score,
    ).toBeCloseTo(0.5, 6);
    expect(
      manifest.suites.find((suite) => suite.id === "ragbench_hotpotqa_completeness")?.score,
    ).toBeCloseTo(2 / 3, 6);
  });
});

/* ===========================================================================
 * TREC 2024 RAG Support
 * ========================================================================= */

describe("TREC 2024 RAG support weighted precision/recall and provenance honesty", () => {
  test("parses official NIST support levels with the canonical weights", () => {
    expect(parseTrecSupportLevel("Full")).toBe("Full");
    expect(parseTrecSupportLevel(" partial ")).toBe("Partial");
    expect(parseTrecSupportLevel("no_support")).toBe("NoSupport");
    expect(parseTrecSupportLevel("NoSupport")).toBe("NoSupport");
    expect(parseTrecSupportLevel(1)).toBe("Full");
    expect(parseTrecSupportLevel(0.5)).toBe("Partial");
    expect(parseTrecSupportLevel(0)).toBe("NoSupport");
    expect(TREC_SUPPORT_WEIGHTS.Full).toBe(1);
    expect(TREC_SUPPORT_WEIGHTS.Partial).toBe(0.5);
    expect(TREC_SUPPORT_WEIGHTS.NoSupport).toBe(0);
    expect(trecSupportWeight("Partial")).toBe(0.5);
    for (const bad of ["maybe", "", 2, -1, null, undefined]) {
      expect(() => parseTrecSupportLevel(bad)).toThrow(/support/i);
    }
  });

  test("zero-citation sentences are NoSupport and explicitly hurt recall", () => {
    const baseSentences: TrecAnswerSentence[] = [
      { text: "s0", citations: [{ passageId: "p0", level: "Full" }] },
      {
        text: "s1",
        citations: [
          { passageId: "p1", level: "Partial" },
          { passageId: "p2", level: "Full" },
        ],
      },
      { text: "s2", citations: [] },
      { text: "s3", citations: [{ passageId: "p3", level: "NoSupport" }] },
    ];
    const score = scoreTrecSupportAnswer({
      exampleId: "trec-1",
      sentences: baseSentences,
      provenance: "external_judge_not_nist",
    });
    expect(score.sentenceCount).toBe(4);
    expect(score.zeroCitationSentenceCount).toBe(1);
    expect(score.citationCount).toBe(4);
    expect(score.fullSentenceCount).toBe(2);
    expect(score.noSupportSentenceCount).toBe(2);
    expect(score.fullCitationCount).toBe(2);
    expect(score.partialCitationCount).toBe(1);
    expect(score.noSupportCitationCount).toBe(1);
    expect(score.sentenceSupportWeights).toEqual([1, 1, 0, 0]);
    expect(score.citationSupportWeights).toEqual([1, 0.5, 1, 0]);
    // Precision: (1 + 0.5 + 1 + 0) / 4 = 0.625.
    expect(score.weightedCitationPrecision).toBeCloseTo(0.625, 6);
    // Recall: (1 + 1 + 0 + 0) / 4 = 0.5 (zero-citation sentence drags it down).
    expect(score.weightedCitationRecall).toBeCloseTo(0.5, 6);
    expect(score.provenance).toBe("external_judge_not_nist");
    expect(score.nistAdjudicated).toBe(false);

    const withoutZeroCitation = scoreTrecSupportAnswer({
      exampleId: "trec-1-no-zero",
      sentences: baseSentences.filter(
        (sentence) => (sentence.citations ?? []).length > 0,
      ),
      provenance: "external_judge_not_nist",
    });
    expect(withoutZeroCitation.weightedCitationRecall).toBeCloseTo(2 / 3, 6);
    expect(withoutZeroCitation.weightedCitationRecall).toBeGreaterThan(
      score.weightedCitationRecall,
    );
  });

  test("enforces the provenance honesty rule and labels non-NIST runs", () => {
    expect(validateTrecProvenance("nist_archived_qrels")).toBe("nist_archived_qrels");
    expect(validateTrecProvenance("external_judge_not_nist")).toBe(
      "external_judge_not_nist",
    );
    expect(TREC_JUDGMENT_PROVENANCES).toEqual([
      "nist_archived_qrels",
      "external_judge_not_nist",
    ]);
    expect(() => validateTrecProvenance("other")).toThrow(/judgmentProvenance/i);
    expect(() => validateTrecProvenance(undefined)).toThrow(/judgmentProvenance/i);

    const examples: TrecSupportExample[] = [
      {
        id: "trec-1",
        sentences: [
          { text: "s0", citations: [{ passageId: "p0", level: "Full" }] },
          {
            text: "s1",
            citations: [
              { passageId: "p1", level: "Partial" },
              { passageId: "p2", level: "Full" },
            ],
          },
          { text: "s2", citations: [] },
          { text: "s3", citations: [{ passageId: "p3", level: "NoSupport" }] },
        ],
      },
    ];

    const externalEval = evaluateTrecSupport({
      examples,
      judgmentProvenance: "external_judge_not_nist",
      seed: 42,
      resamples: 2000,
    });
    expect(externalEval.nistAdjudicated).toBe(false);
    expect(externalEval.judgmentProvenance).toBe("external_judge_not_nist");
    expect(externalEval.weightedCitationPrecision.mean).toBeCloseTo(0.625, 6);
    expect(externalEval.weightedCitationRecall.mean).toBeCloseTo(0.5, 6);
    expect(externalEval.caveats.join(" ")).toContain("NOT NIST-adjudicated");
    expect(externalEval.totals.zeroCitationSentences).toBe(1);
    const externalManifest = buildTrecSupportManifest({
      evaluation: externalEval,
      metadata: RUN_METADATA,
      examples,
    });
    const externalVerification = verifyBenchmarkManifest(externalManifest);
    expect(externalVerification.ok).toBe(true);
    expect(externalVerification.errors).toEqual([]);
    expect(externalManifest.datasets).toHaveLength(1);
    expect(externalManifest.datasets[0]?.origin).toBe("external");
    expect(externalManifest.datasets[0]?.accessStatus).toBe("license_review");
    expect(externalManifest.datasets[0]?.splitRule).toContain(
      "judgmentProvenance=external_judge_not_nist",
    );
    expect(externalManifest.datasets[0]?.splitRule).toContain(
      "nistAdjudicated=false",
    );
    expect(externalManifest.flags.judgmentProvenance).toBe(
      "external_judge_not_nist",
    );
    expect(externalManifest.flags.nistAdjudicated).toBe(false);
    expect(externalManifest.flags.judgedRunIsNistArchived).toBe(false);
    expect(externalManifest.flags.nistQrelsFile).toBeNull();
    expect(String(externalManifest.flags.caveats)).toContain("NOT NIST-adjudicated");
    expect(externalManifest.suites.map((suite) => suite.id)).toEqual([
      "trec_2024_rag_weighted_citation_precision",
      "trec_2024_rag_weighted_citation_recall",
    ]);

    const nistEval = evaluateTrecSupport({
      examples,
      judgmentProvenance: "nist_archived_qrels",
      nistQrelsFile: "trec-2024-rag-citation-judgments-with-prediction.json",
      seed: 42,
      resamples: 2000,
    });
    expect(nistEval.nistAdjudicated).toBe(true);
    expect(nistEval.nistQrelsFile).toBe(
      "trec-2024-rag-citation-judgments-with-prediction.json",
    );
    expect(nistEval.caveats.join(" ")).toContain("archived NIST qrels");
    const nistManifest = buildTrecSupportManifest({
      evaluation: nistEval,
      metadata: RUN_METADATA,
      examples,
    });
    expect(verifyBenchmarkManifest(nistManifest).ok).toBe(true);
    expect(nistManifest.flags.judgmentProvenance).toBe("nist_archived_qrels");
    expect(nistManifest.flags.nistAdjudicated).toBe(true);
    expect(nistManifest.flags.judgedRunIsNistArchived).toBe(true);
    expect(nistManifest.flags.nistQrelsFile).toBe(
      "trec-2024-rag-citation-judgments-with-prediction.json",
    );

    expect(() =>
      evaluateTrecSupport({
        examples,
        judgmentProvenance: "nist_archived_qrels",
      }),
    ).toThrow(/nistQrelsFile/i);
    expect(() =>
      evaluateTrecSupport({
        examples,
        judgmentProvenance: "external_judge_not_nist",
        nistQrelsFile: "some-nist-file.json",
      }),
    ).toThrow(/nistQrelsFile/i);
    expect(() =>
      evaluateTrecSupport({
        examples,
        judgmentProvenance: "bogus" as unknown as TrecJudgmentProvenance,
      }),
    ).toThrow(/judgmentProvenance/i);
  });
});

/* ===========================================================================
 * KILT
 * ========================================================================= */

describe("KILT task metrics, page R-Precision/Recall@k and strict KILT-score gate", () => {
  test("exports the task registry and knowledge-source/EvalAI caveats", () => {
    expect(KILT_TASKS).toHaveLength(6);
    expect(new Set(KILT_TASKS.map((task) => task.category))).toEqual(
      new Set([
        "fact_checking",
        "entity_linking",
        "question_answering",
        "slot_filling",
        "dialogue",
      ]),
    );
    expect(getKiltTaskSpec("nq").primaryMetric).toBe("em_f1");
    expect(getKiltTaskSpec("eli5").primaryMetric).toBe("rouge_l");
    expect(() => getKiltTaskSpec("bogus" as never)).toThrow(/KILT task/i);
    expect(KILT_WIKIPEDIA_SNAPSHOT).toBe("2019-08-01");
    expect(KILT_KNOWLEDGE_SOURCE_SIZE_GIB).toBe(34.76);
    const caveats = KILT_CAVEATS.join(" ");
    expect(caveats).toContain("34.76 GiB");
    expect(caveats).toContain("2019-08-01");
    expect(caveats).toContain("EvalAI");
    expect(caveats).toContain("R-Precision === 1.0");
  });

  test("computes EM, token F1 and ROUGE-L", () => {
    expect(normalizeKiltAnswer("  The Paris!  ")).toBe("paris");
    expect(kiltExactMatch("The Paris!", ["paris"])).toBe(1);
    expect(kiltExactMatch("paris", ["london"])).toBe(0);
    expect(kiltTokenF1("alpha beta", ["alpha beta"])).toBeCloseTo(1, 6);
    expect(kiltTokenF1("alpha gamma", ["alpha beta"])).toBeCloseTo(0.5, 6);
    expect(kiltRougeL("alpha beta gamma", ["alpha beta delta"])).toBeCloseTo(
      2 / 3,
      6,
    );
    expect(computeKiltTaskScore("accuracy", "The Paris!", ["paris"])).toBe(1);
    expect(computeKiltTaskScore("rouge_l", "alpha beta gamma", ["alpha beta delta"])).toBeCloseTo(
      2 / 3,
      6,
    );
  });

  test("computes page-level R-Precision and Recall@k", () => {
    const partial = computeKiltPageRetrieval(["p1", "p3"], ["p1", "p2"], 5);
    expect(partial.goldPageCount).toBe(2);
    expect(partial.retrievedPageCount).toBe(2);
    expect(partial.rPrecisionHits).toBe(1);
    expect(partial.rPrecision).toBeCloseTo(0.5, 6);
    expect(partial.recallAt5).toBeCloseTo(0.5, 6);
    expect(partial.recallAtK).toBeCloseTo(0.5, 6);

    const perfect = computeKiltPageRetrieval(
      ["p2", "p1", "p3"],
      ["p1", "p2"],
      5,
    );
    expect(perfect.rPrecision).toBe(1);
    expect(perfect.recallAtK).toBe(1);
  });

  test("KILT-score is awarded strictly only when R-Precision === 1.0 AND the answer matches", () => {
    expect(computeKiltScore({ rPrecision: 1, answerMatches: true })).toBe(1);
    expect(computeKiltScore({ rPrecision: 1, answerMatches: false })).toBe(0);
    expect(computeKiltScore({ rPrecision: 0.999999, answerMatches: true })).toBe(0);
    expect(computeKiltScore({ rPrecision: 0.5, answerMatches: true })).toBe(0);

    const perExample = scoreKiltExample({
      task: "nq",
      example: {
        id: "kilt-strict",
        goldAnswers: ["London"],
        goldPages: ["p1", "p2"],
        predictedAnswer: "London",
        predictedPages: ["p1", "p3"],
      },
    });
    expect(perExample.rPrecision).toBeCloseTo(0.5, 6);
    expect(perExample.em).toBe(1);
    expect(perExample.answerMatches).toBe(true);
    expect(perExample.kiltScore).toBe(0);
  });

  test("evaluates KILT tasks and emits a verified benchmark manifest", () => {
    const examples: KiltExample[] = [
      {
        id: "kilt-1",
        query: "capital of France",
        goldAnswers: ["Paris"],
        goldPages: ["p1"],
        predictedAnswer: "Paris",
        predictedPages: ["p1", "p2"],
      },
      {
        id: "kilt-2",
        query: "capital of France",
        goldAnswers: ["London"],
        goldPages: ["p1"],
        predictedAnswer: "Paris",
        predictedPages: ["p1"],
      },
      {
        id: "kilt-3",
        query: "capital of UK",
        goldAnswers: ["London"],
        goldPages: ["p1", "p2"],
        predictedAnswer: "London",
        predictedPages: ["p1", "p3"],
      },
      {
        id: "kilt-4",
        query: "capital of Germany",
        goldAnswers: ["Berlin"],
        goldPages: ["p1", "p2"],
        predictedAnswer: "Berlin",
        predictedPages: ["p1", "p2", "p9"],
      },
    ];
    const evaluation = evaluateKilt({
      task: "nq",
      examples,
      split: "dev",
      recallK: 5,
      seed: 42,
      resamples: 2000,
    });
    expect(evaluation.n).toBe(4);
    expect(evaluation.task).toBe("nq");
    expect(evaluation.split).toBe("dev");
    expect(evaluation.examples.map((example) => example.kiltScore)).toEqual([
      1, 0, 0, 1,
    ]);
    expect(evaluation.kiltScoreCount).toBe(2);
    expect(evaluation.taskScore.mean).toBeCloseTo(0.75, 6);
    expect(evaluation.em.mean).toBeCloseTo(0.75, 6);
    expect(evaluation.rPrecision.mean).toBeCloseTo(0.875, 6);
    expect(evaluation.recallAtK.mean).toBeCloseTo(0.875, 6);
    expect(evaluation.kiltScore.mean).toBeCloseTo(0.5, 6);
    expect(evaluation.caveats.join(" ")).toContain("dev/validation");

    const manifest = buildKiltManifest({
      evaluation,
      metadata: RUN_METADATA,
      examples,
    });
    const verification = verifyBenchmarkManifest(manifest);
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(manifest.schema).toBe("cortex/benchmark-manifest@1");
    expect(manifest.datasets).toHaveLength(1);
    expect(manifest.datasets[0]?.origin).toBe("external");
    expect(manifest.datasets[0]?.license).toContain("MIT");
    expect(manifest.datasets[0]?.license).toContain("CC BY-SA 3.0");
    expect(manifest.datasets[0]?.splitRule).toContain("2019-08-01");
    expect(manifest.datasets[0]?.splitRule).toContain("34.76");
    expect(manifest.datasets[0]?.splitRule).toContain("EvalAI");
    expect(manifest.flags.task).toBe("nq");
    expect(manifest.flags.knowledgeSnapshot).toBe("2019-08-01 Wikipedia");
    expect(manifest.flags.knowledgeSizeGiB).toBe(34.76);
    expect(manifest.flags.officialTestSplit).toBe("EvalAI hidden test");
    expect(manifest.flags.kiltScoreCount).toBe(2);
    expect(String(manifest.flags.kiltScoreStrictGate)).toContain(
      "R-Precision === 1.0 AND answerMatches",
    );
    expect(String(manifest.flags.caveats)).toContain("34.76 GiB");
    expect(String(manifest.flags.caveats)).toContain("EvalAI");
    expect(manifest.suites.map((suite) => suite.id)).toEqual([
      "kilt_nq_task_score",
      "kilt_nq_em",
      "kilt_nq_f1",
      "kilt_nq_rouge_l",
      "kilt_nq_r_precision",
      "kilt_nq_recall_at_k",
      "kilt_nq_kilt_score",
    ]);
    expect(
      manifest.suites.find((suite) => suite.id === "kilt_nq_kilt_score")?.score,
    ).toBeCloseTo(0.5, 6);
    expect(
      manifest.suites.find((suite) => suite.id === "kilt_nq_r_precision")?.score,
    ).toBeCloseTo(0.875, 6);

    // ROUGE-L task still enforces the exact-answer KILT-score gate.
    const eli5 = evaluateKilt({
      task: "eli5",
      examples: [
        {
          id: "eli5-1",
          goldAnswers: ["alpha beta gamma"],
          goldPages: ["p1"],
          predictedAnswer: "alpha beta delta",
          predictedPages: ["p1"],
        },
      ],
      split: "dev",
      seed: 42,
      resamples: 2000,
    });
    expect(eli5.taskScore.mean).toBeCloseTo(2 / 3, 6);
    expect(eli5.rPrecision.mean).toBe(1);
    expect(eli5.kiltScore.mean).toBe(0);
    expect(() =>
      evaluateKilt({
        task: "nq",
        examples,
        split: "official_hidden_test" as never,
      }),
    ).toThrow(/split/i);
  });
});
