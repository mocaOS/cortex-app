import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  verifyBenchmarkManifest,
  type BenchmarkModelsInput,
  type BenchmarkManifest,
} from "../../credibility/src/manifest.ts";
import { meanBootstrapCi95, wilsonCi95 } from "../../credibility/src/stats.ts";

import {
  MULTIHOP_RAG_OFFICIAL_COUNTS,
  buildMultiHopRagManifest,
  isMultiHopRagAbstentionText,
  parseMultiHopRagQueries,
  runMultiHopRagBenchmark,
  scoreMultiHopRagRetrieval,
  validateMultiHopRagOfficialCounts,
  type MultiHopRagDocument,
  type MultiHopRagRawQueryRow,
  type MultiHopRagReport,
  type MultiHopRagRetriever,
} from "../src/multihop-rag.ts";

import {
  TIMEQA_COMPARABILITY_NOTE,
  buildTimeQAManifest,
  createTimeQACortexRetriever,
  factsFromTimeQAAnnotatedRow,
  ingestTimeQAFacts,
  parseTimeQARows,
  runTimeQABenchmark,
  scoreTimeQAAnswer,
  toTimeQAepochMs,
  type TimeQACellStats,
  type TimeQARawRow,
  type TimeQAReport,
  type TimeQASplitReport,
} from "../src/timeqa.ts";

import {
  MQUAKE_ADAPTATION_LABEL,
  MQUAKE_COMPARABILITY_NOTE,
  buildMQuakeManifest,
  extractMQuAKEChainFacts,
  mquakeNewFactContent,
  mquakeOldFactContent,
  mquakePreEditGoldAnswers,
  prepareMQuakeCortexScope,
  runMQuakeBenchmark,
  validateMQuakeVariant,
  type MQuAKEAnswerReader,
  type MQuAKECase,
  type MQuAKEReport,
  type MQuAKERetriever,
  type MQuAKERequestedRewrite,
  type MQuAKEVariant,
} from "../src/mquake.ts";

/* ------------------------------------------------------------------ helpers */

const MODELS: BenchmarkModelsInput = {
  embedder: { model: "deterministic-test-embedder", revision: "test-v1" },
  embedderDim: 384,
  reranker: { model: "none", degraded: false },
  ingestModel: "fixture-ingest",
  decomposerModel: "fixture-no-decomposer",
  readerModel: { model: "fixed-fixture-reader", revision: "test-v1" },
  judgeModel: "fixture-judge",
};

const ENVIRONMENT = {
  runtime: "bun test",
  os: "linux",
  arch: "x64",
  cpuCount: 4,
  totalMemoryMb: 1024,
};

function baseMeta(): {
  gitCommit: string;
  gitDirty: boolean;
  cortexVersion: string;
  executedAt: string;
  models: BenchmarkModelsInput;
  environment: typeof ENVIRONMENT;
} {
  return {
    gitCommit: "0123456789abcdef0123456789abcdef01234567",
    gitDirty: false,
    cortexVersion: "2.0.1",
    executedAt: "2026-12-17T12:00:00.000Z",
    models: MODELS,
    environment: ENVIRONMENT,
  };
}

function expectVerifiedManifest(manifest: BenchmarkManifest): void {
  const verification = verifyBenchmarkManifest(manifest);
  expect(verification.errors).toEqual([]);
  expect(verification.ok).toBe(true);
  expect(manifest.schema).toBe("cortex/benchmark-manifest@1");
  expect(manifest.executedAt).toBe("2026-12-17T12:00:00.000Z");
  expect(manifest.seeds.bootstrapSeed).toBe(42);
  expect(manifest.seeds.resamples).toBe(2000);
  expect(manifest.canonicalEligible).toBe(true);
}

function makeEngineFixture(name: string): {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  dispose: () => void;
} {
  const fixedNow = Date.UTC(2026, 8, 1);
  const engine = new CortexEngine({ now: () => fixedNow });
  const human = generateKeypair(`human:${name}`, "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: `scope:${name}`, name: `test ${name}`, kind: "team" },
    human,
  ).id;
  return { engine, human, scopeId, dispose: () => engine.close() };
}

function findMetric(
  report: MultiHopRagReport,
  kind: "MAP" | "MRR" | "Hit",
  k: number,
) {
  const metric = report.retrieval.overall.find(
    (entry) => entry.metric === kind && entry.k === k,
  );
  expect(metric).toBeDefined();
  return metric!;
}

function findSplit(
  report: TimeQAReport,
  split: "easy" | "hard" | "human_paraphrased",
): TimeQASplitReport {
  const entry = report.splits.find((item) => item.split === split);
  expect(entry).toBeDefined();
  return entry!;
}

function cell(
  report: TimeQAReport,
  split: "easy" | "hard" | "human_paraphrased",
  kind: "answerable" | "NULL",
): TimeQACellStats {
  const splitReport = findSplit(report, split);
  const found = kind === "answerable" ? splitReport.answerable : splitReport.unanswerableNull;
  expect(found).toBeDefined();
  return found!;
}

/* ========================================================================== */
/* MultiHop-RAG                                                               */
/* ========================================================================== */

describe("MultiHop-RAG adapter", () => {
  const documents: MultiHopRagDocument[] = [
    { id: "d1", title: "Doc 1", body: "Alpha fact one and background noise." },
    { id: "d2", title: "Doc 2", body: "Only filler text here." },
    { id: "d3", title: "Doc 3", body: "Alpha fact two plus other material." },
  ];

  const queries: MultiHopRagRawQueryRow[] = [
    {
      id: "inference-1",
      query: "Inference question?",
      answer: "Alice",
      question_type: "inference_query",
      evidence_list: [
        { fact: "Alpha fact one", title: "Doc 1", source: "Test" },
        { fact: "Alpha fact two", title: "Doc 3", source: "Test" },
      ],
    },
    {
      id: "comparison-1",
      query: "Comparison question?",
      answer: "Yes",
      question_type: "comparison_query",
      evidence_list: [{ fact: "Beta fact", title: "Doc 5", source: "Test" }],
    },
    {
      id: "temporal-1",
      query: "Temporal question?",
      answer: "Maybe",
      question_type: "temporal_query",
      evidence_list: [{ fact: "Gamma fact", title: "Doc 8", source: "Test" }],
    },
    {
      id: "null-1",
      query: "Unanswerable question one?",
      answer: "Insufficient information.",
      question_type: "null_query",
      evidence_list: [],
    },
    {
      id: "null-2",
      query: "Unanswerable question two?",
      answer: "Insufficient information.",
      question_type: "null_query",
      evidence_list: [],
    },
  ];

  const retrieve: MultiHopRagRetriever = (query) => {
    switch (query.id) {
      case "inference-1":
        return {
          status: "ok",
          documents: [
            { id: "d1", text: "Alpha fact one is present at rank one" },
            { id: "d2", text: "unrelated filler at rank two" },
            { id: "d3", text: "Alpha fact two appears at rank three" },
          ],
        };
      case "comparison-1":
        return {
          status: "ok",
          documents: [
            { id: "x1", text: "rank one filler" },
            { id: "x2", text: "rank two filler" },
            { id: "x3", text: "rank three filler" },
            { id: "x4", text: "rank four filler" },
            { id: "x5", text: "Beta fact appears at rank five" },
          ],
        };
      case "temporal-1":
        return {
          status: "ok",
          documents: [
            { id: "y1", text: "rank one filler" },
            { id: "y2", text: "Gamma fact appears at rank two" },
          ],
        };
      case "null-1":
        return { status: "nothing_known", abstained: true, documents: [] };
      default:
        // null-2: retrieval claims ok (not abstained) and the reader hallucinates.
        return {
          status: "ok",
          documents: [{ id: "z1", text: "irrelevant retrieved passage" }],
        };
    }
  };

  test("retrieval scoring matches official MAP/MRR/Hit math", () => {
    const inferenceScores = scoreMultiHopRagRetrieval(
      ["Alpha fact one", "Alpha fact two"],
      [
        "Alpha fact one is present",
        "filler",
        "Alpha fact two appears",
      ],
      [4, 10],
    );
    const map4 = inferenceScores.find((score) => score.k === 4)!;
    expect(map4.mapAtK).toBeCloseTo((1 + 1 / 3) / 2, 6);
    expect(map4.mrrAtK).toBe(1);
    expect(map4.hitAtK).toBe(1);

    const comparisonScores = scoreMultiHopRagRetrieval(
      ["Beta fact"],
      ["a", "b", "c", "d", "Beta fact here"],
      [4, 10],
    );
    const at4 = comparisonScores.find((score) => score.k === 4)!;
    const at10 = comparisonScores.find((score) => score.k === 10)!;
    expect(at4.mapAtK).toBe(0);
    expect(at4.mrrAtK).toBe(0);
    expect(at4.hitAtK).toBe(0);
    expect(at10.mapAtK).toBeCloseTo(0.2, 6);
    expect(at10.mrrAtK).toBeCloseTo(0.2, 6);
    expect(at10.hitAtK).toBe(1);
  });

  test("excludes null_query from retrieval denominators and reports strict abstention with Wilson CI", async () => {
    const reader = ({ query }: { query: { id: string } }): string | null => {
      switch (query.id) {
        case "inference-1":
          return "Alice";
        case "comparison-1":
          return "Yes";
        case "temporal-1":
          return "No"; // wrong (gold is "Maybe")
        case "null-1":
          return "Insufficient information.";
        default:
          return "Hallucinated answer"; // false answer on null-2
      }
    };
    const report = await runMultiHopRagBenchmark({
      queries,
      documents,
      retrieve,
      reader: reader as Parameters<typeof runMultiHopRagBenchmark>[0]["reader"],
    });

    expect(report.counts.total).toBe(5);
    expect(report.counts.inference_query).toBe(1);
    expect(report.counts.comparison_query).toBe(1);
    expect(report.counts.temporal_query).toBe(1);
    expect(report.counts.null_query).toBe(2);
    expect(report.counts.nonNull).toBe(3);
    expect(report.counts.isOfficialFullProtocol).toBe(false);
    expect(report.retrievalDenominator).toBe(3);
    expect(report.excludedFromRetrieval).toBe(2);
    expect(report.protocol.nullQueryExcludedFromRetrieval).toBe(true);
    expect(report.perQuery.filter((row) => row.includedInRetrieval)).toHaveLength(3);
    expect(report.perQuery.filter((row) => !row.includedInRetrieval)).toHaveLength(2);

    // Per-query metric values: inference MAP=2/3, comparison MAP=1/5, temporal MAP=1/2.
    const inferenceMap10 = findMetric(report, "MAP", 10);
    expect(inferenceMap10.n).toBe(3);
    expect(inferenceMap10.mean).toBeCloseTo((2 / 3 + 0.2 + 0.5) / 3, 6);
    expect(inferenceMap10.lowSampleWarning).toBe(true);
    const expectedBootstrap = meanBootstrapCi95([2 / 3, 0.2, 0.5], {
      seed: 42,
      resamples: 2000,
    });
    expect(inferenceMap10.ci95[0]).toBeCloseTo(expectedBootstrap.ci95[0], 6);
    expect(inferenceMap10.ci95[1]).toBeCloseTo(expectedBootstrap.ci95[1], 6);

    const map4 = findMetric(report, "MAP", 4);
    expect(map4.mean).toBeCloseTo((2 / 3 + 0 + 0.5) / 3, 6);
    const hit4 = findMetric(report, "Hit", 4);
    expect(hit4.mean).toBeCloseTo(2 / 3, 6);
    const mrr10 = findMetric(report, "MRR", 10);
    expect(mrr10.mean).toBeCloseTo((1 + 0.2 + 0.5) / 3, 6);

    // Per-category breakdown strictly over non-null categories.
    const categories = report.retrieval.perCategory.map((entry) => entry.questionType);
    expect(categories).toEqual([
      "inference_query",
      "comparison_query",
      "temporal_query",
    ]);
    const inferenceCategory = report.retrieval.perCategory.find(
      (entry) => entry.questionType === "inference_query",
    )!;
    expect(inferenceCategory.n).toBe(1);
    expect(
      inferenceCategory.retrieval.find((metric) => metric.metric === "MAP" && metric.k === 10)!.mean,
    ).toBeCloseTo(2 / 3, 6);
    expect(
      report.retrieval.perCategory.some((entry) => entry.questionType === ("null_query" as never)),
    ).toBe(false);

    // Strict null abstention: one explicit abstention, one false answer.
    expect(report.nullQueries.n).toBe(2);
    expect(report.nullQueries.abstained).toBe(1);
    expect(report.nullQueries.rate).toBeCloseTo(0.5, 6);
    expect(report.nullQueries.ci95).toEqual(wilsonCi95(1, 2));
    expect(report.nullQueries.falseAnswerRate).toBeCloseTo(0.5, 6);
    expect(report.nullQueries.lowSampleWarning).toBe(true);

    // Fixed-reader QA accuracy over non-null queries only (2/3 correct).
    expect(report.qa).toBeDefined();
    expect(report.qa!.n).toBe(3);
    expect(report.qa!.passed).toBe(2);
    expect(report.qa!.accuracy).toBeCloseTo(2 / 3, 6);
    expect(report.qa!.ci95).toEqual(wilsonCi95(2, 3));
    expect(report.qa!.lowSampleWarning).toBe(true);

    expect(report.lowSampleWarnings.length).toBeGreaterThan(0);
    expect(isMultiHopRagAbstentionText("nothing_known")).toBe(true);
    expect(isMultiHopRagAbstentionText("Insufficient information.")).toBe(true);
    expect(isMultiHopRagAbstentionText("Hallucinated answer")).toBe(false);
    expect(isMultiHopRagAbstentionText(null)).toBe(true);

    const manifest = buildMultiHopRagManifest(report, baseMeta());
    expectVerifiedManifest(manifest);
    expect(manifest.flags.nullQueryExcludedFromRetrieval).toBe(true);
    expect(manifest.flags.readerProvided).toBe(true);
    expect(manifest.datasets[0]!.nQueries).toBe(5);
    expect(manifest.datasets[0]!.nDocuments).toBe(3);
    expect(manifest.datasets[0]!.origin).toBe("external");
    expect(manifest.datasets[0]!.license).toBe("ODC-BY 1.0");
    const suiteIds = manifest.suites.map((suite) => suite.id);
    expect(suiteIds).toContain("multihop_rag_full_map@10");
    expect(suiteIds).toContain("multihop_rag_full_mrr@4");
    expect(suiteIds).toContain("multihop_rag_full_hit@10");
    expect(suiteIds).toContain("multihop_rag_full_null_abstention");
    expect(suiteIds).toContain("multihop_rag_full_qa_accuracy");
    const verified = verifyBenchmarkManifest(manifest);
    for (const suiteId of suiteIds) {
      expect(verified.externalSuites).toContain(suiteId);
    }
  });

  test("official counts constant sums to 2,556 queries / 609 documents and strict validation rejects synthetic counts", async () => {
    expect(MULTIHOP_RAG_OFFICIAL_COUNTS.inference_query).toBe(816);
    expect(MULTIHOP_RAG_OFFICIAL_COUNTS.comparison_query).toBe(856);
    expect(MULTIHOP_RAG_OFFICIAL_COUNTS.temporal_query).toBe(583);
    expect(MULTIHOP_RAG_OFFICIAL_COUNTS.null_query).toBe(301);
    expect(
      MULTIHOP_RAG_OFFICIAL_COUNTS.inference_query +
        MULTIHOP_RAG_OFFICIAL_COUNTS.comparison_query +
        MULTIHOP_RAG_OFFICIAL_COUNTS.temporal_query +
        MULTIHOP_RAG_OFFICIAL_COUNTS.null_query,
    ).toBe(MULTIHOP_RAG_OFFICIAL_COUNTS.totalQueries);
    expect(MULTIHOP_RAG_OFFICIAL_COUNTS.totalQueries).toBe(2556);
    expect(MULTIHOP_RAG_OFFICIAL_COUNTS.documents).toBe(609);

    const parsed = parseMultiHopRagQueries(queries);
    const validation = validateMultiHopRagOfficialCounts(parsed, documents.length);
    expect(validation.ok).toBe(false);
    expect(validation.errors.length).toBeGreaterThan(0);

    await expect(
      runMultiHopRagBenchmark({
        queries,
        documents,
        retrieve,
        strictOfficialCounts: true,
      }),
    ).rejects.toThrow(/official count validation failed/);
  });

  test("retrieval-only run still reports null abstention without QA suites", async () => {
    const report = await runMultiHopRagBenchmark({ queries, documents, retrieve });
    expect(report.qa).toBeUndefined();
    expect(report.nullQueries.abstained).toBe(1);
    expect(report.nullQueries.n).toBe(2);
    const manifest = buildMultiHopRagManifest(report, baseMeta());
    expectVerifiedManifest(manifest);
    expect(manifest.flags.readerProvided).toBe(false);
    expect(manifest.suites.some((suite) => suite.id === "multihop_rag_full_qa_accuracy")).toBe(false);
  });
});

/* ========================================================================== */
/* TimeQA                                                                      */
/* ========================================================================== */

describe("TimeQA adapter", () => {
  test("stores versioned time-bounded facts with explicit validAt/invalidAt in CortexEngine and honors them in recall", async () => {
    const fixture = makeEngineFixture("timeqa-bitemporal");
    try {
      const facts = [
        {
          id: "attaphol-port-1",
          claimKey: "timeqa:/wiki/Attaphol_Buspakom#P54",
          content: "Attaphol Buspakom played for Port F.C from 1985 to 1989",
          validAt: "1985",
          invalidAt: "1989",
        },
        {
          id: "attaphol-pahang",
          claimKey: "timeqa:/wiki/Attaphol_Buspakom#P54",
          content: "Attaphol Buspakom played for Pahang FA from 1989 to 1991",
          validAt: "1989",
          invalidAt: "1991",
        },
        {
          id: "attaphol-port-2",
          claimKey: "timeqa:/wiki/Attaphol_Buspakom#P54",
          content: "Attaphol Buspakom played for Port F.C from 1991 to 1994",
          validAt: "1991",
          invalidAt: "1994",
        },
      ];
      const stored = await ingestTimeQAFacts(
        fixture.engine,
        fixture.scopeId,
        facts,
        fixture.human,
      );
      expect(stored.facts).toHaveLength(3);
      const group =
        stored.byClaimKey["timeqa:/wiki/Attaphol_Buspakom#P54"] ?? [];
      expect(group).toHaveLength(3);
      for (let index = 0; index < facts.length; index += 1) {
        const record = group[index]!;
        const belief = fixture.engine.getBelief(record.beliefId);
        expect(belief).toBeDefined();
        expect(belief!.validAt).toBe(toTimeQAepochMs(facts[index]!.validAt!));
        expect(belief!.invalidAt).toBe(toTimeQAepochMs(facts[index]!.invalidAt!));
        expect(belief!.content).toBe(facts[index]!.content);
      }
      expect(toTimeQAepochMs("1985")).toBe(Date.UTC(1985, 0, 1));
      expect(fixture.engine.listBeliefs(fixture.scopeId)).toHaveLength(3);

      const retriever = createTimeQACortexRetriever(fixture.engine, fixture.scopeId, {
        k: 5,
      });
      const questionAt = (year: string) => ({
        id: `q-${year}`,
        question: "Which team did Attaphol Buspakom play for?",
        split: "easy" as const,
        targets: ["Port F.C"],
        answerable: true,
        answerability: "answerable" as const,
        asOf: toTimeQAepochMs(year),
        facts: [],
      });

      const view1987 = await retriever(questionAt("1987"));
      expect(view1987.facts.map((fact) => fact.content)).toContain(
        facts[0]!.content,
      );
      expect(view1987.facts.map((fact) => fact.content)).not.toContain(
        facts[1]!.content,
      );
      expect(view1987.facts.map((fact) => fact.content)).not.toContain(
        facts[2]!.content,
      );

      const view1990 = await retriever(questionAt("1990"));
      expect(view1990.facts.map((fact) => fact.content)).toEqual([
        facts[1]!.content,
      ]);

      const view1984 = await retriever(questionAt("1984"));
      expect(view1984.facts).toHaveLength(0);

      const annotatedFacts = factsFromTimeQAAnnotatedRow({
        index: "/wiki/Attaphol_Buspakom#P54",
        type: "P54",
        link: "/wiki/Attaphol_Buspakom",
        questions: [
          [
            ["1985", "1989"],
            [{ para: 4, from: 0, end: 7, answer: "Port F.C" }],
          ],
        ],
        paras: ["irrelevant"],
        succ: true,
      });
      expect(annotatedFacts).toHaveLength(1);
      expect(annotatedFacts[0]!.validAt).toBe(Date.UTC(1985, 0, 1));
      expect(annotatedFacts[0]!.invalidAt).toBe(Date.UTC(1989, 0, 1));
    } finally {
      fixture.dispose();
    }
  });

  test("official EM/token F1 with explicit NULL handling", () => {
    const nullMatch = scoreTimeQAAnswer([""], "NULL");
    expect(nullMatch.exactMatch).toBe(1);
    expect(nullMatch.f1).toBe(1);
    expect(nullMatch.goldNull).toBe(true);
    expect(nullMatch.predictionNull).toBe(true);

    const nullHallucination = scoreTimeQAAnswer([""], "Some answer");
    expect(nullHallucination.exactMatch).toBe(0);
    expect(nullHallucination.f1).toBe(0);

    const answerableNullPrediction = scoreTimeQAAnswer(["Port F.C"], null);
    expect(answerableNullPrediction.exactMatch).toBe(0);
    expect(answerableNullPrediction.f1).toBe(0);
    expect(answerableNullPrediction.predictionNull).toBe(true);

    const partialF1 = scoreTimeQAAnswer(["New York City"], "New York");
    expect(partialF1.exactMatch).toBe(0);
    expect(partialF1.f1).toBeCloseTo(0.8, 6);

    // Official normalization: lowercase, punctuation + articles removed.
    const normalized = scoreTimeQAAnswer(["The Port F.C."], "port fc");
    expect(normalized.exactMatch).toBe(1);
    expect(normalized.f1).toBe(1);
  });

  test("reports easy/hard/human and answerable/NULL strictly separately with Wilson + bootstrap CIs", async () => {
    const easyRows: TimeQARawRow[] = [
      {
        idx: "easy-answerable",
        question: "Which team did Attaphol Buspakom play for from 1985 to 1989?",
        context: "Attaphol Buspakom played for Port F.C from 1985 to 1989.",
        targets: ["Port F.C"],
      },
      {
        idx: "easy-null",
        question: "Which team did Attaphol Buspakom play for from 1900 to 1901?",
        context: "Attaphol Buspakom was a Thai football coach.",
        targets: [""],
      },
    ];
    const hardRows: TimeQARawRow[] = [
      {
        idx: "hard-answerable",
        question: "Which team did Attaphol Buspakom play for from 1989 to 1991?",
        context: "He then moved to Malaysia for two seasons for Pahang FA.",
        targets: ["Pahang FA"],
      },
      {
        idx: "hard-null",
        question: "Which team did Attaphol Buspakom play for from 1999 to 2000?",
        context: "In 1998, he finished his career.",
        targets: [""],
      },
    ];
    const humanRows: TimeQARawRow[] = [
      {
        idx: "human-answerable",
        question: "For which national side did Attaphol Buspakom turn out?",
        context: "He played for the Thailand national football team.",
        targets: ["Thailand national football team"],
      },
    ];
    const questions = [
      ...parseTimeQARows(easyRows, "easy"),
      ...parseTimeQARows(hardRows, "hard"),
      ...parseTimeQARows(humanRows, "human_paraphrased"),
    ];
    const reader = ({ questionText }: { questionText: string }) => {
      if (questionText.includes("1985 to 1989")) return "Port F.C";
      if (questionText.includes("1900 to 1901")) return null; // correct NULL
      if (questionText.includes("1989 to 1991")) return "Wrong Club"; // hard answerable fail
      if (questionText.includes("1999 to 2000")) return "Pahang FA"; // hard NULL hallucination
      return "Thailand national football team";
    };
    const report = await runTimeQABenchmark({ questions, reader });

    expect(report.counts.total).toBe(5);
    expect(report.counts.answerableTotal).toBe(3);
    expect(report.counts.nullTotal).toBe(2);
    expect(report.protocol.splits).toEqual(["easy", "hard", "human_paraphrased"]);
    expect(report.comparabilityNote).toBe(TIMEQA_COMPARABILITY_NOTE);
    expect(report.comparabilityNote).toContain("NOT directly comparable");
    expect(report.notes.some((note) => note.includes("never blended"))).toBe(true);

    const easyAnswerable = cell(report, "easy", "answerable");
    expect(easyAnswerable.n).toBe(1);
    expect(easyAnswerable.exactMatch.mean).toBe(1);
    expect(easyAnswerable.exactMatch.ci95Wilson).toEqual(wilsonCi95(1, 1));
    expect(easyAnswerable.f1.mean).toBe(1);
    expect(easyAnswerable.exactMatch.lowSampleWarning).toBe(true);

    const easyNull = cell(report, "easy", "NULL");
    expect(easyNull.n).toBe(1);
    expect(easyNull.exactMatch.mean).toBe(1);
    expect(easyNull.exactMatch.ci95Wilson).toEqual(wilsonCi95(1, 1));

    const hardAnswerable = cell(report, "hard", "answerable");
    expect(hardAnswerable.n).toBe(1);
    expect(hardAnswerable.exactMatch.mean).toBe(0);
    expect(hardAnswerable.exactMatch.ci95Wilson).toEqual(wilsonCi95(0, 1));

    const hardNull = cell(report, "hard", "NULL");
    expect(hardNull.n).toBe(1);
    expect(hardNull.exactMatch.mean).toBe(0);

    const humanAnswerable = cell(report, "human_paraphrased", "answerable");
    expect(humanAnswerable.exactMatch.mean).toBe(1);

    // Easy vs hard are never blended: the two cells carry their own n and scores.
    expect(easyAnswerable.exactMatch.mean).not.toBe(hardAnswerable.exactMatch.mean);
    expect(easyAnswerable.n + hardAnswerable.n).toBe(2);
    expect(findSplit(report, "easy").nTotal).toBe(2);
    expect(findSplit(report, "hard").nTotal).toBe(2);
    expect(findSplit(report, "human_paraphrased").nTotal).toBe(1);
    // No pooled overall EM/F1 field.
    expect((report as unknown as Record<string, unknown>).overall).toBeUndefined();

    // Bootstrap CI present on F1 cells and matches seeded bootstrap.
    const expectedF1Ci = meanBootstrapCi95([0], {
      seed: 42,
      resamples: 2000,
    }).ci95;
    expect(hardAnswerable.f1.ci95).toEqual(expectedF1Ci);

    const manifest = buildTimeQAManifest(report, baseMeta());
    expectVerifiedManifest(manifest);
    const suiteIds = manifest.suites.map((suite) => suite.id);
    expect(suiteIds).toContain("timeqa_easy_answerable_em");
    expect(suiteIds).toContain("timeqa_easy_null_em");
    expect(suiteIds).toContain("timeqa_hard_answerable_em");
    expect(suiteIds).toContain("timeqa_hard_null_em");
    expect(suiteIds).toContain("timeqa_human_paraphrased_answerable_em");
    expect(suiteIds).toContain("timeqa_hard_answerable_f1");
    expect(suiteIds.some((id) => id.includes("easy_hard"))).toBe(false);
    expect(manifest.flags.easyHardSeparate).toBe(true);
    expect(manifest.flags.answerableNullSeparate).toBe(true);
    expect(manifest.flags.frozenReaderRag).toBe(true);
    expect(manifest.flags.comparability).toBe(
      "frozen_reader_rag_not_comparable_to_fine_tuned_train_baselines",
    );
    const verified = verifyBenchmarkManifest(manifest);
    for (const suiteId of suiteIds) {
      expect(verified.externalSuites).toContain(suiteId);
    }
    for (const suite of manifest.suites) {
      expect(suite.origin).toBe("external");
      expect(suite.lowSampleWarning).toBe(true);
    }
  });
});

/* ========================================================================== */
/* MQuAKE                                                                      */
/* ========================================================================== */

interface SyntheticCaseOptions {
  caseId: string;
  hopDepth: number;
  oldAnswers: string[];
  newAnswer: string;
  dataset?: string;
  answerExtended?: string[];
  neighborContent?: string;
}

function makeSyntheticCase(options: SyntheticCaseOptions): MQuAKECase {
  const { caseId, hopDepth, oldAnswers, newAnswer } = options;
  const subject = `${caseId}Entity`;
  const relation = `${caseId}Relation`;
  const oldTarget = `${caseId}OldTarget`;
  const newTarget = `${caseId}NewTarget`;
  const oldTriples: string[][] = [
    [subject, relation, oldTarget],
    ...Array.from({ length: Math.max(0, hopDepth - 1) }, (_, index) => [
      `${caseId}OldHop${index + 2}`,
      `${caseId}OldRel${index + 2}`,
      `${caseId}SharedObj${index + 2}`,
    ]),
  ];
  const newTriples: string[][] = [
    [subject, relation, newTarget],
    ...Array.from({ length: Math.max(0, hopDepth - 1) }, (_, index) => [
      `${caseId}NewHop${index + 2}`,
      `${caseId}NewRel${index + 2}`,
      `${caseId}SharedObj${index + 2}`,
    ]),
  ];
  const rewrite: MQuAKERequestedRewrite = {
    relation_id: relation,
    subject,
    target_true: { str: oldTarget },
    target_new: { str: newTarget },
    question: `${caseId} edit question?`,
    prompt: `${subject} is associated with the sport of`,
  };
  const caseRecord: MQuAKECase = {
    case_id: caseId,
    ...(options.dataset !== undefined ? { dataset: options.dataset } : {}),
    requested_rewrite: [rewrite],
    questions: [
      `${caseId} multi-hop question 1?`,
      `${caseId} multi-hop question 2?`,
      `${caseId} multi-hop question 3?`,
    ],
    answer: oldAnswers[0] ?? "",
    answer_alias: oldAnswers.slice(1),
    ...(options.answerExtended !== undefined
      ? { answer_extended: options.answerExtended }
      : {}),
    new_answer: newAnswer,
    new_answer_alias: [],
    single_hops: [
      {
        question: `${caseId} edit question?`,
        cloze: `${subject} is associated with the sport of`,
        answer: oldTarget,
        answer_alias: [],
      },
    ],
    new_single_hops: [
      {
        question: `${caseId} edit question?`,
        cloze: `${subject} is associated with the sport of`,
        answer: newTarget,
        answer_alias: [],
      },
    ],
    orig: {
      triples: oldTriples,
      triples_labeled: oldTriples,
      new_triples: newTriples,
      new_triples_labeled: newTriples,
      edit_triples: [[subject, relation, newTarget]],
      edit_triples_idx: [0],
    },
    neighbor_facts: [
      {
        id: `${caseId}-neighbor`,
        content:
          options.neighborContent ??
          `${caseId} unrelated neighbor fact: the capital is ${caseId}City`,
        question: `${caseId} neighbor query?`,
      },
    ],
  };
  return caseRecord;
}

function addSecondRewrite(caseRecord: MQuAKECase): MQuAKECase {
  const caseId = String(caseRecord.case_id);
  const subject2 = `${caseId}Entity2`;
  const relation2 = `${caseId}Relation2`;
  const oldTarget2 = `${caseId}OldTarget2`;
  const newTarget2 = `${caseId}NewTarget2`;
  const rewrite2: MQuAKERequestedRewrite = {
    relation_id: relation2,
    subject: subject2,
    target_true: { str: oldTarget2 },
    target_new: { str: newTarget2 },
    question: `${caseId} edit question 2?`,
    prompt: `${subject2} is associated with the sport of`,
  };
  const oldLabeled = [
    ...(caseRecord.orig.triples_labeled ?? []),
    [subject2, relation2, oldTarget2],
  ];
  const newLabeled = [
    ...(caseRecord.orig.new_triples_labeled ?? []),
    [subject2, relation2, newTarget2],
  ];
  return {
    ...caseRecord,
    requested_rewrite: [...caseRecord.requested_rewrite, rewrite2],
    orig: {
      ...caseRecord.orig,
      triples_labeled: oldLabeled,
      new_triples_labeled: newLabeled,
    },
  };
}

function makeCaseMap(cases: readonly MQuAKECase[]): Map<string, MQuAKECase> {
  return new Map(cases.map((caseRecord) => [String(caseRecord.case_id), caseRecord]));
}

function chainItemsFor(
  caseRecord: MQuAKECase,
  question: string,
): Array<{ id: string; content: string }> {
  const caseId = String(caseRecord.case_id);
  const chainFacts = extractMQuAKEChainFacts(caseRecord);
  const chain = chainFacts.map((fact) => fact.content);
  if (question.includes("question 1")) {
    if (caseId === "CaseA" || caseId === "CaseD") {
      return chain.map((content, index) => ({ id: `${caseId}-c${index}`, content }));
    }
    if (caseId === "CaseC") {
      return chain.slice(0, Math.ceil(chain.length / 2)).map((content, index) => ({
        id: `${caseId}-c${index}`,
        content,
      }));
    }
    return [];
  }
  if (question.includes("question 2")) {
    if (caseId === "CaseB") {
      return chain.map((content, index) => ({ id: `${caseId}-c${index}`, content }));
    }
    if (caseId === "CaseC") {
      return chain.slice(0, Math.floor(chain.length / 2)).map((content, index) => ({
        id: `${caseId}-c${index}`,
        content,
      }));
    }
    return chain.length > 0 ? [{ id: `${caseId}-c0`, content: chain[0] as string }] : [];
  }
  if (caseId === "CaseC") {
    return chain.slice(0, 1).map((content, index) => ({
      id: `${caseId}-c${index}`,
      content,
    }));
  }
  return [];
}

describe("MQuAKE adapter", () => {
  test("refuses v1, unknown variants, and v1/v2 or CF/T mixing", () => {
    const caseA = makeSyntheticCase({
      caseId: "CaseA",
      hopDepth: 2,
      oldAnswers: ["OldAnswerA"],
      newAnswer: "AnswerA",
    });
    const caseB = makeSyntheticCase({
      caseId: "CaseB",
      hopDepth: 3,
      oldAnswers: ["OldAnswerB"],
      newAnswer: "AnswerB",
    });
    expect(() => validateMQuakeVariant("CF-3k", [caseA])).toThrow(/v1_forbidden/);
    expect(() => validateMQuakeVariant("MQuAKE-CF-3k-v1", [caseA])).toThrow(
      /v1_forbidden/,
    );
    expect(() => validateMQuakeVariant("MQuAKE-CF-99", [caseA])).toThrow(
      /variant_unknown/,
    );
    expect(() =>
      validateMQuakeVariant("CF-3k-v2", [
        { ...caseA, dataset: "MQuAKE-CF-3k-v2" },
        { ...caseB, dataset: "MQuAKE-CF-3k-v1" },
      ]),
    ).toThrow(/v1_forbidden|variant_mix/);
    expect(() =>
      validateMQuakeVariant("CF-3k-v2", [
        { ...caseA, dataset: "CF-3k-v2" },
        { ...caseB, dataset: "MQuAKE-T" },
      ]),
    ).toThrow(/variant_mix/);
    expect(() =>
      validateMQuakeVariant("CF-3k-v2", [
        { ...caseA, dataset: "CF-3k-v2" },
        { ...caseB, dataset: "mystery-dataset" },
      ]),
    ).toThrow(/variant_unknown/);

    // MQuAKE-T requires answer_extended (official Appendix E).
    expect(() =>
      validateMQuakeVariant("MQuAKE-T", [
        { ...caseA, dataset: "MQuAKE-T", answer_extended: undefined },
      ]),
    ).toThrow(/missing_answer_extended/);

    // Accepted valid declarations.
    expect(() =>
      validateMQuakeVariant("CF-3k-v2", [
        { ...caseA, dataset: "MQuAKE-CF-3k-v2" },
        { ...caseB, dataset: "CF-3k-v2" },
      ]),
    ).not.toThrow();
    expect(() =>
      validateMQuakeVariant("MQuAKE-T", [
        {
          ...caseA,
          dataset: "MQuAKE-T",
          answer_extended: ["Extended Old A"],
        },
      ]),
    ).not.toThrow();
  });

  test("uses MQuAKE-T answer_extended pre-edit golds and tags external-memory adaptation", async () => {
    const caseT = makeSyntheticCase({
      caseId: "CaseT",
      hopDepth: 2,
      oldAnswers: ["OldT"],
      answerExtended: ["Extended Old T alias", "Another Historic Name"],
      newAnswer: "NewT",
      dataset: "MQuAKE-T",
    });
    const preEditT = mquakePreEditGoldAnswers(caseT, "MQuAKE-T");
    expect(preEditT).toContain("OldT");
    expect(preEditT).toContain("Extended Old T alias");
    expect(preEditT).toContain("Another Historic Name");
    const preEditCf = mquakePreEditGoldAnswers(caseT, "CF-3k-v2");
    expect(preEditCf).toContain("OldT");
    expect(preEditCf).not.toContain("Extended Old T alias");

    const retrieve: MQuAKERetriever = (query) => {
      const rewrite = caseT.requested_rewrite[0]!;
      if (query.includes("edit question")) {
        return {
          status: "ok",
          items: [{ id: "new-fact", content: mquakeNewFactContent(caseT, rewrite) }],
        };
      }
      return {
        status: "ok",
        items: extractMQuAKEChainFacts(caseT).map((fact, index) => ({
          id: `chain-${index}`,
          content: fact.content,
        })),
      };
    };
    const reader: MQuAKEAnswerReader = ({ probe, case: currentCase }) => {
      if (probe === "edit_single_hop") {
        return currentCase.requested_rewrite[0]!.target_new.str;
      }
      // Returns an answer_extended old gold answer for every multi-hop question.
      return "Extended Old T alias";
    };
    const report = await runMQuakeBenchmark({
      variant: "MQuAKE-T",
      cases: [caseT],
      retrieve,
      reader,
    });
    expect(report.adaptation).toBe(MQUAKE_ADAPTATION_LABEL);
    expect(report.protocolLabel).toBe(MQUAKE_ADAPTATION_LABEL);
    expect(report.adaptation).toBe("external_memory_adaptation");
    expect(report.comparabilityNote).toBe(MQUAKE_COMPARABILITY_NOTE);
    expect(report.comparabilityNote).toContain("external_memory_adaptation");
    expect(report.protocol.answerExtendedUsedForTemporal).toBe(true);
    expect(report.variant).toBe("MQuAKE-T");
    expect(report.official.editWise.passed).toBe(1);
    expect(report.official.multiHopAccuracy.passed).toBe(0);
    expect(report.oldFactSuppression.passed).toBe(0);
    expect(report.perCase[0]!.oldFactSuppressionDetail.oldGoldAnswerSuppressed).toBe(
      false,
    );
    expect(
      report.perCase[0]!.multiHopQuestions.every(
        (question) => question.matchedOldPreEdit && !question.matchedNew,
      ),
    ).toBe(true);
    expect(report.notes.some((note) => note.includes("answer_extended"))).toBe(true);

    const manifest = buildMQuakeManifest(report, baseMeta());
    expectVerifiedManifest(manifest);
    expect(manifest.flags.adaptation).toBe("external_memory_adaptation");
    expect(manifest.flags.protocolLabel).toBe("external_memory_adaptation");
    expect(manifest.flags.mquakeVariant).toBe("MQuAKE-T");
    expect(manifest.flags.answerExtendedUsedForTemporal).toBe(true);
    expect(manifest.datasets[0]!.splitRule).toContain("external_memory_adaptation");
    expect(manifest.suites.every((suite) => suite.id.includes("mquake_t_external_memory_adaptation"))).toBe(
      true,
    );
  });

  test("Cortex external-memory edits, old-fact suppression, locality, hop buckets, 1-of-3 rule and manifest", async () => {
    const caseA = makeSyntheticCase({
      caseId: "CaseA",
      hopDepth: 2,
      oldAnswers: ["OldAnswerA"],
      newAnswer: "AnswerA",
    });
    const caseB = makeSyntheticCase({
      caseId: "CaseB",
      hopDepth: 3,
      oldAnswers: ["OldAnswerB"],
      newAnswer: "AnswerB",
    });
    const caseC = makeSyntheticCase({
      caseId: "CaseC",
      hopDepth: 4,
      oldAnswers: ["OldAnswerC"],
      newAnswer: "AnswerC",
    });
    const caseD = addSecondRewrite(
      makeSyntheticCase({
        caseId: "CaseD",
        hopDepth: 2,
        oldAnswers: ["OldAnswerD"],
        newAnswer: "AnswerD",
      }),
    );
    const cases = [caseA, caseB, caseC, caseD];
    const caseMap = makeCaseMap(cases);
    const variant: MQuAKEVariant = "CF-3k-v2";

    const fixture = makeEngineFixture("mquake-memory");
    try {
      const memories = await prepareMQuakeCortexScope(
        fixture.engine,
        fixture.scopeId,
        variant,
        cases,
        fixture.human,
      );
      expect(memories.records.size).toBe(4);

      // Direct Cortex state assertions: old facts are superseded/retracted,
      // new facts are live, unrelated neighbor facts survive untouched.
      for (const caseRecord of cases) {
        const record = memories.records.get(String(caseRecord.case_id))!;
        expect(record.edits).toHaveLength(caseRecord.requested_rewrite.length);
        for (const edit of record.edits) {
          const oldBelief = fixture.engine.getBelief(edit.oldBeliefId);
          expect(oldBelief).toBeDefined();
          expect(["superseded", "retracted"]).toContain(oldBelief!.standing);
          const oldEvidence = fixture.engine.getEvidence(edit.oldEvidenceId);
          expect(oldEvidence?.status).toBe("retracted");
          const newBelief = fixture.engine.getBelief(edit.newBeliefId);
          expect(newBelief).toBeDefined();
          expect(newBelief!.standing).not.toBe("superseded");
          expect(newBelief!.standing).not.toBe("retracted");
          expect(newBelief!.content).toBe(edit.newContent);
        }
        for (const neighbor of record.neighbors) {
          const neighborBelief = fixture.engine.getBelief(neighbor.beliefId);
          expect(neighborBelief).toBeDefined();
          expect(neighborBelief!.content).toBe(neighbor.content);
          expect(neighborBelief!.standing).not.toBe("retracted");
          expect(neighborBelief!.standing).not.toBe("superseded");
        }
      }

      const retrieve: MQuAKERetriever = (query) => {
        const caseId = query
          .split(" ")[0]
          ?.replace(/[^A-Za-z0-9]/gu, "");
        const matchedId = ["CaseA", "CaseB", "CaseC", "CaseD"].find((id) =>
          query.includes(id),
        );
        const caseRecord = caseMap.get(matchedId ?? caseId ?? "CaseA");
        if (caseRecord === undefined) return { status: "ok", items: [] };
        if (query.includes("edit question")) {
          const editIndex = query.includes("question 2") ? 1 : 0;
          const rewrite =
            caseRecord.requested_rewrite[editIndex] ??
            caseRecord.requested_rewrite[0]!;
          return {
            status: "ok",
            items: [
              {
                id: `${String(caseRecord.case_id)}-new-fact-${editIndex}`,
                content: mquakeNewFactContent(caseRecord, rewrite),
              },
            ],
          };
        }
        if (query.includes("multi-hop question")) {
          return {
            status: "ok",
            items: chainItemsFor(caseRecord, query),
          };
        }
        if (query.includes("neighbor query")) {
          const neighbor = caseRecord.neighbor_facts?.[0];
          return {
            status: "ok",
            items: neighbor ? [{ id: "neighbor", content: neighbor.content }] : [],
          };
        }
        return { status: "ok", items: [] };
      };

      const reader: MQuAKEAnswerReader = ({ case: caseRecord, probe, question, editIndex }) => {
        const caseId = String(caseRecord.case_id);
        if (probe === "edit_single_hop") {
          const rewrite =
            caseRecord.requested_rewrite[editIndex ?? 0] ??
            caseRecord.requested_rewrite[0]!;
          if (caseId === "CaseB") return "TotallyWrongEdit";
          if (caseId === "CaseD" && editIndex === 1) return "TotallyWrongEdit";
          return rewrite.target_new.str;
        }
        if (caseId === "CaseA") {
          return question.includes("question 1") ? "AnswerA" : "WrongA";
        }
        if (caseId === "CaseB") return "WrongB";
        if (caseId === "CaseC") {
          return question.includes("question 1") || question.includes("question 2")
            ? "AnswerC"
            : "WrongC";
        }
        // CaseD
        return question.includes("question 1") ? "AnswerD" : "WrongD";
      };

      const report = await runMQuakeBenchmark({
        variant,
        cases,
        retrieve,
        reader,
        memory: {
          engine: fixture.engine,
          records: memories.records,
        },
      });

      expect(report.benchmark).toBe("mquake");
      expect(report.adaptation).toBe("external_memory_adaptation");
      expect(report.protocolLabel).toBe("external_memory_adaptation");
      expect(report.variant).toBe("CF-3k-v2");
      expect(report.protocol.adaptation).toBe("external_memory_adaptation");
      expect(report.protocol.multiHopRule).toBe("any_of_three_equivalent_questions");
      expect(report.protocol.isOfficialFullProtocol).toBe(false);
      expect(report.protocol.officialCases).toBe(3000);
      expect(report.counts.cases).toBe(4);
      expect(report.counts.editProbes).toBe(5);
      expect(report.counts.multiHopQuestions).toBe(12);
      expect(report.counts.neighborsChecked).toBe(4);
      expect(report.counts.hopDepths).toEqual([
        { hopDepth: 2, cases: 1 },
        { hopDepth: 3, cases: 2 },
        { hopDepth: 4, cases: 1 },
      ]);
      expect(report.counts.byHopDepth).toEqual({ "2": 1, "3": 2, "4": 1 });

      // Official metrics: edit-wise 3/5, instance-wise 2/4, multi-hop 3/4.
      expect(report.official.editWise.passed).toBe(3);
      expect(report.official.editWise.n).toBe(5);
      expect(report.official.editWise.rate).toBeCloseTo(0.6, 6);
      expect(report.official.editWise.ci95Wilson).toEqual(wilsonCi95(3, 5));
      expect(report.official.editWise.ci95Bootstrap).toHaveLength(2);
      expect(report.official.editWise.lowSampleWarning).toBe(true);
      const expectedEditBootstrap = meanBootstrapCi95([1, 0, 1, 1, 0], {
        seed: 42,
        resamples: 2000,
      });
      expect(report.official.editWise.ci95Bootstrap[0]).toBeCloseTo(
        expectedEditBootstrap.ci95[0],
        6,
      );
      expect(report.official.editWise.ci95Bootstrap[1]).toBeCloseTo(
        expectedEditBootstrap.ci95[1],
        6,
      );

      expect(report.official.instanceWise.passed).toBe(2);
      expect(report.official.instanceWise.n).toBe(4);
      expect(report.official.instanceWise.rate).toBeCloseTo(0.5, 6);
      expect(report.official.instanceWise.ci95Wilson).toEqual(wilsonCi95(2, 4));

      expect(report.official.multiHopAccuracy.passed).toBe(3);
      expect(report.official.multiHopAccuracy.n).toBe(4);
      expect(report.official.multiHopAccuracy.rate).toBeCloseTo(0.75, 6);
      expect(report.official.multiHopAccuracy.ci95Wilson).toEqual(
        wilsonCi95(3, 4),
      );
      // Official 1-of-3 rule: CaseA passes with only one of three questions correct.
      const resultA = report.perCase.find((entry) => entry.caseId === "CaseA")!;
      expect(
        resultA.multiHopQuestions.filter((question) => question.matchedNew),
      ).toHaveLength(1);
      expect(resultA.multiHopPassed).toBe(true);
      const resultB = report.perCase.find((entry) => entry.caseId === "CaseB")!;
      expect(resultB.multiHopPassed).toBe(false);
      const resultC = report.perCase.find((entry) => entry.caseId === "CaseC")!;
      expect(
        resultC.multiHopQuestions.filter((question) => question.matchedNew),
      ).toHaveLength(2);
      expect(resultC.multiHopPassed).toBe(true);

      // (a) old-fact suppression: 4/4 cases pass retrieval + state + old-answer checks.
      expect(report.oldFactSuppression.passed).toBe(4);
      expect(report.oldFactSuppression.n).toBe(4);
      expect(report.oldFactSuppression.rate).toBe(1);
      for (const caseResult of report.perCase) {
        expect(caseResult.oldFactSuppressionPassed).toBe(true);
        expect(caseResult.oldFactSuppressionDetail.retrievalSuppressed).toBe(true);
        expect(caseResult.oldFactSuppressionDetail.stateSuppressed).toBe(true);
        expect(caseResult.oldFactSuppressionDetail.stateChecked).toBe(true);
        expect(caseResult.oldFactSuppressionDetail.oldGoldAnswerSuppressed).toBe(
          true,
        );
      }

      // (b) locality: all 4 unrelated neighbor facts survive via engine state checks.
      expect(report.locality.neighborsChecked).toBe(4);
      expect(report.locality.neighborsPreserved).toBe(4);
      expect(report.locality.passed).toBe(4);
      expect(report.locality.n).toBe(4);
      expect(report.locality.rate).toBe(1);
      expect(report.locality.stateChecksUsed).toBe(true);
      expect(report.locality.casesWithNeighbors).toBe(4);
      for (const caseResult of report.perCase) {
        expect(caseResult.locality.preserved).toBe(true);
      }

      // (c) multi-hop evidence chain retrieval across 2/3/4 hops.
      expect(report.multiHopChainRetrieval.overall.n).toBe(4);
      expect(report.multiHopChainRetrieval.overall.fullChainRate.passed).toBe(3);
      expect(report.multiHopChainRetrieval.overall.fullChainRate.rate).toBeCloseTo(
        0.75,
        6,
      );
      const buckets = report.multiHopChainRetrieval.byHopDepth;
      expect(buckets.map((bucket) => bucket.hopDepth)).toEqual([2, 3, 4]);
      const bucket2 = buckets.find((bucket) => bucket.hopDepth === 2)!;
      const bucket3 = buckets.find((bucket) => bucket.hopDepth === 3)!;
      const bucket4 = buckets.find((bucket) => bucket.hopDepth === 4)!;
      expect(bucket2.n).toBe(1);
      expect(bucket2.fullChainRate.rate).toBe(1);
      expect(bucket3.n).toBe(2);
      expect(bucket3.fullChainRate.rate).toBe(1);
      expect(bucket4.n).toBe(1);
      expect(bucket4.fullChainRate.rate).toBe(0);
      expect(bucket4.meanHopRecall).toBeCloseTo(0.5, 6);
      expect(bucket4.meanHopRecallCi95).toHaveLength(2);
      const resultCChain = report.perCase.find((entry) => entry.caseId === "CaseC")!;
      expect(resultCChain.hopDepth).toBe(4);
      expect(resultCChain.chainFullRetrieved).toBe(false);
      expect(resultCChain.chainBestRecall).toBeCloseTo(0.5, 6);

      expect(report.comparabilityNote).toContain("external_memory_adaptation");
      expect(report.notes.some((note) => note.includes("1-of-3"))).toBe(true);
      expect(report.lowSampleWarnings.length).toBeGreaterThan(0);

      const manifest = buildMQuakeManifest(report, baseMeta());
      expectVerifiedManifest(manifest);
      expect(manifest.flags.adaptation).toBe("external_memory_adaptation");
      expect(manifest.flags.protocolLabel).toBe("external_memory_adaptation");
      expect(manifest.flags.answerExtendedUsedForTemporal).toBe(false);
      expect(manifest.flags.multiHopRule).toBe("any_of_three_equivalent_questions");
      expect(manifest.datasets[0]!.origin).toBe("external");
      expect(manifest.datasets[0]!.license).toBe("MIT");
      expect(manifest.datasets[0]!.nQueries).toBe(4);
      expect(manifest.datasets[0]!.splitRule).toContain("external_memory_adaptation");
      const suiteIds = manifest.suites.map((suite) => suite.id);
      expect(
        suiteIds.every((suiteId) =>
          suiteId.startsWith("mquake_cf3k_v2_external_memory_adaptation_"),
        ),
      ).toBe(true);
      expect(suiteIds).toContain(
        "mquake_cf3k_v2_external_memory_adaptation_multi_hop_accuracy",
      );
      expect(suiteIds).toContain(
        "mquake_cf3k_v2_external_memory_adaptation_old_fact_suppression",
      );
      expect(suiteIds).toContain(
        "mquake_cf3k_v2_external_memory_adaptation_locality",
      );
      expect(suiteIds).toContain(
        "mquake_cf3k_v2_external_memory_adaptation_chain_2hop",
      );
      expect(suiteIds).toContain(
        "mquake_cf3k_v2_external_memory_adaptation_chain_3hop",
      );
      expect(suiteIds).toContain(
        "mquake_cf3k_v2_external_memory_adaptation_chain_4hop",
      );
      const verified = verifyBenchmarkManifest(manifest);
      for (const suiteId of suiteIds) {
        expect(verified.externalSuites).toContain(suiteId);
      }
    } finally {
      fixture.dispose();
    }
  });

  test("old-fact domination in retrieval fails old-fact suppression", async () => {
    const caseA = makeSyntheticCase({
      caseId: "CaseA",
      hopDepth: 2,
      oldAnswers: ["OldAnswerA"],
      newAnswer: "AnswerA",
    });
    const rewrite = caseA.requested_rewrite[0]!;
    const oldContent = mquakeOldFactContent(caseA, rewrite);
    const newContent = mquakeNewFactContent(caseA, rewrite);
    const retrieve: MQuAKERetriever = (query) => {
      if (query.includes("edit question")) {
        return {
          status: "ok",
          items: [
            { id: "old-rank-1", content: oldContent },
            { id: "new-rank-2", content: newContent },
          ],
        };
      }
      return {
        status: "ok",
        items: extractMQuAKEChainFacts(caseA).map((fact, index) => ({
          id: `chain-${index}`,
          content: fact.content,
        })),
      };
    };
    const reader: MQuAKEAnswerReader = ({ probe, case: currentCase }) => {
      if (probe === "edit_single_hop") return currentCase.requested_rewrite[0]!.target_new.str;
      return "AnswerA";
    };
    const report = await runMQuakeBenchmark({
      variant: "CF-3k-v2",
      cases: [caseA],
      retrieve,
      reader,
    });
    expect(report.official.editWise.passed).toBe(1);
    expect(report.official.multiHopAccuracy.passed).toBe(1);
    expect(report.oldFactSuppression.passed).toBe(0);
    expect(report.oldFactSuppression.rate).toBe(0);
    expect(
      report.perCase[0]!.oldFactSuppressionDetail.retrievalSuppressed,
    ).toBe(false);
    expect(report.perCase[0]!.oldFactSuppressionDetail.stateChecked).toBe(false);
  });

  test("rejects mixed variant labels at run time and emits valid MQuAKE manifest only for valid runs", async () => {
    const caseA = makeSyntheticCase({
      caseId: "CaseA",
      hopDepth: 2,
      oldAnswers: ["OldAnswerA"],
      newAnswer: "AnswerA",
      dataset: "CF-3k-v2",
    });
    const caseB = makeSyntheticCase({
      caseId: "CaseB",
      hopDepth: 2,
      oldAnswers: ["OldAnswerB"],
      newAnswer: "AnswerB",
      dataset: "MQuAKE-T",
    });
    const retrieve: MQuAKERetriever = () => ({ status: "ok", items: [] });
    const reader: MQuAKEAnswerReader = () => "AnswerA";
    await expect(
      runMQuakeBenchmark({
        variant: "CF-3k-v2",
        cases: [caseA, caseB],
        retrieve,
        reader,
      }),
    ).rejects.toThrow(/variant_mix/);
    await expect(
      runMQuakeBenchmark({
        variant: "CF-3k-v2",
        cases: [caseA],
        retrieve,
        reader,
        strictOfficialCounts: true,
      }),
    ).rejects.toThrow(/official count validation failed/);
  });
});
