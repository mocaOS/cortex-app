import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  verifyBenchmarkManifest,
  type BenchmarkManifest,
} from "../../../credibility/src/manifest.ts";
import {
  executeReproPlan,
  planProfileSteps,
  verifyManifestFile,
  type ReproExec,
} from "../../../credibility/src/repro-runner.ts";
import {
  computeBeirMetrics,
  computeBm25Rankings,
  type BeirMetricsSummary,
} from "../../src/beir.ts";
import type {
  AnswerJudge,
  AnswerReader,
  LongMemEvalRunResult,
} from "../../src/longmemeval.ts";
import {
  createExactMatchEvaluator,
  createNormalizedF1Evaluator,
  type AnswerEvaluator,
} from "../../src/qa-harness.ts";
import {
  runExternalBench,
  type BeirFixtureUnitInput,
} from "../../src/runner.ts";
import {
  FixtureVariantError,
  assertSingleVariant,
  handScores,
  mixedVariantFailures,
  originals,
} from "./index.ts";

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const CLEAN_GIT = {
  commit: "0123456789abcdef0123456789abcdef01234567",
  dirty: false,
};
const FIXED_NOW = () => new Date("2026-12-23T12:00:00.000Z");

const handQaById = new Map(handScores.qa.cases.map((entry) => [entry.id, entry]));
const qaOriginalById = new Map(originals.qa.cases.map((entry) => [entry.id, entry]));

function baseQuestionId(questionId: string): string {
  return questionId.endsWith("_abs")
    ? questionId.slice(0, -"_abs".length)
    : questionId;
}

function p50QuestionId(id: string): string {
  const hand = handQaById.get(id);
  if (!hand) throw new Error(`missing p50 hand score ${id}`);
  return hand.expectedIsAbstention ? `${id}_abs` : id;
}

function p50LongMemEvalRaw(): Record<string, unknown>[] {
  return originals.qa.cases.map((original) => {
    const hand = handQaById.get(original.id);
    if (!hand) throw new Error(`missing p50 hand score ${original.id}`);
    return {
      question_id: p50QuestionId(original.id),
      question_type: "single-session-user",
      question: original.question,
      answer: hand.goldAnswer,
      question_date: "2024/03/02 (Sat) 10:00",
      haystack_dates: original.passages.map(() => "2024/03/01 (Fri) 08:00"),
      haystack_session_ids: original.passages.map(
        (_passage, index) => `${original.id}-s${index + 1}`,
      ),
      haystack_sessions: original.passages.map((passage, index) => [
        {
          role: "user",
          content: passage.content,
          ...(index === 0 ? { has_answer: true } : {}),
        },
      ]),
      answer_session_ids: hand.expectedIsAbstention
        ? []
        : [`${original.id}-s1`],
    };
  });
}

function p50AnswerReader(): AnswerReader {
  return {
    id: "p50-hand-prediction-reader",
    read(request) {
      const id = baseQuestionId(request.questionId);
      const hand = handQaById.get(id);
      if (!hand) throw new Error(`missing p50 hand prediction for ${id}`);
      return { answer: hand.prediction, abstain: hand.abstained };
    },
  };
}

function p50AnswerJudge(evaluator: AnswerEvaluator): AnswerJudge {
  return {
    id: `p50-${evaluator.id}`,
    async judge(request) {
      const id = baseQuestionId(request.questionId);
      const original = qaOriginalById.get(id);
      const hand = handQaById.get(id);
      if (!original || !hand) throw new Error(`missing p50 qa fixture ${id}`);
      const verdict = await evaluator.evaluate({
        queryId: id,
        question: original.question,
        goldAnswer: hand.goldAnswer,
        acceptableAnswers: hand.acceptableAnswers,
        prediction: hand.prediction,
        abstained: hand.abstained,
      });
      return { correct: verdict.correct };
    },
  };
}

function p50BeirUnit(
  options: {
    splitByQuery?: Readonly<Record<string, string>>;
    queryIds?: readonly string[];
  } = {},
): BeirFixtureUnitInput {
  const allowedQueries = options.queryIds
    ? new Set(options.queryIds)
    : undefined;
  const queries = originals.retrieval.queries
    .filter((query) => allowedQueries === undefined || allowedQueries.has(query._id))
    .map((query) => ({
      _id: query._id,
      text: query.text,
      ...(options.splitByQuery?.[query._id] !== undefined
        ? { split: options.splitByQuery[query._id] }
        : {}),
    }));
  const queryIds = new Set(queries.map((query) => query._id));
  const qrels = Object.entries(handScores.retrieval.qrels).flatMap(
    ([queryId, docs]) =>
      queryIds.has(queryId)
        ? Object.entries(docs).map(([docId, relevance]) => ({
            queryId,
            docId,
            relevance,
          }))
        : [],
  );
  return {
    corpus: originals.retrieval.corpus.map((doc) => ({
      _id: doc._id,
      title: doc.title,
      text: doc.text,
    })),
    queries,
    qrels,
  };
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

describe("p50-scores through the external runner scoring path", () => {
  test("QA hand values flow through fixture LongMemEval runner for exact-match and F1 evaluators", async () => {
    const root = tempDir("cortex-w50-p50-qa-");
    const raw = p50LongMemEvalRaw();
    const answerableHand = handScores.qa.cases.filter(
      (entry) => !entry.expectedIsAbstention,
    );
    expect(answerableHand).toHaveLength(3);

    for (const { label, evaluator, field } of [
      {
        label: "exact",
        evaluator: createExactMatchEvaluator(),
        field: "expectedExactEvaluatorCorrect" as const,
      },
      {
        label: "f1",
        evaluator: createNormalizedF1Evaluator(),
        field: "expectedF1EvaluatorCorrect" as const,
      },
    ]) {
      const outDir = join(root, label);
      const result = await runExternalBench({
        suites: ["longmemeval_s_full"],
        outDir,
        fixture: true,
        env: {},
        cwd: root,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
        fixtureInputs: {
          longmemeval_s_full: raw,
          longmemevalReader: p50AnswerReader(),
          longmemevalJudge: p50AnswerJudge(evaluator),
        },
      });
      expect(result.exitCode).toBe(0);
      expect(result.status).toBe("degraded");
      expect(result.canonicalEligible).toBe(false);
      expect(result.report.suiteReceipts).toHaveLength(1);
      expect(result.report.suiteReceipts[0]).toMatchObject({
        id: "fixture.longmemeval_s_full",
        origin: "cortex_authored",
        status: "complete",
        n: 3,
      });
      expect(result.manifest?.suites).toHaveLength(1);
      expect(result.manifest?.suites[0]?.id).toBe("fixture.longmemeval_s_full");
      expect(result.manifest?.flags.fixture).toBe(true);
      expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
      const diskManifest = JSON.parse(
        readFileSync(join(outDir, "manifest.json"), "utf8"),
      ) as BenchmarkManifest;
      expect(diskManifest).toEqual(result.manifest as BenchmarkManifest);
      expect(verifyManifestFile(join(outDir, "manifest.json")).ok).toBe(true);

      const detail = JSON.parse(
        readFileSync(
          join(outDir, "suites", "fixture.longmemeval_s_full.json"),
          "utf8",
        ),
      ) as { result: LongMemEvalRunResult };
      expect(detail.result.items).toHaveLength(5);
      for (const item of detail.result.items) {
        const id = baseQuestionId(item.questionId);
        const hand = handQaById.get(id);
        expect(hand).toBeDefined();
        if (!hand) continue;
        expect({ id, judgedCorrect: item.judgedCorrect }).toEqual({
          id,
          judgedCorrect: hand[field],
        });
      }
      const expectedAnswerableCorrect = answerableHand.filter(
        (entry) => entry[field],
      ).length;
      expect(detail.result.qa?.n).toBe(3);
      expect(detail.result.qa?.accuracy.mean).toBe(
        round6(expectedAnswerableCorrect / answerableHand.length),
      );
      expect(detail.result.abstention.n).toBe(2);
      expect(detail.result.abstention.judgedN).toBe(2);
      expect(detail.result.qa?.readerModel).toBe("p50-hand-prediction-reader");
      expect(detail.result.qa?.judgeModel).toBe(`p50-${evaluator.id}`);
      expect(result.report.suites[0]?.metrics?.qaAccuracy).toBe(
        round6(expectedAnswerableCorrect / answerableHand.length),
      );
    }
  });

  test("fixture BEIR runner uses real unmodified BM25 and p50 hand values score separately through the existing scorer", async () => {
    const root = tempDir("cortex-w50-p50-beir-");
    const outDir = join(root, "out");
    const unit = p50BeirUnit();
    const result = await runExternalBench({
      suites: ["beir_scifact_full"],
      outDir,
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
      fixtureInputs: { beir_scifact_full: unit },
    });
    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("degraded");
    expect(result.canonicalEligible).toBe(false);
    expect(result.report.suiteReceipts).toHaveLength(1);
    expect(result.report.suiteReceipts[0]).toMatchObject({
      id: "fixture.beir_scifact_full",
      origin: "cortex_authored",
      status: "complete",
      n: 3,
      primaryMetric: "ndcg_cut_10",
    });
    expect(result.report.suiteReceipts[0]?.lowSampleWarning).toBe(true);
    expect(result.manifest?.suites).toHaveLength(1);
    expect(result.manifest?.suites[0]?.id).toBe("fixture.beir_scifact_full");
    expect(result.manifest?.datasets).toHaveLength(1);
    expect(result.manifest?.datasets[0]).toMatchObject({
      id: "fixture.beir_scifact_full",
      origin: "cortex_authored",
      nDocuments: 4,
      nQueries: 3,
    });
    expect(verifyBenchmarkManifest(result.manifest).ok).toBe(true);
    const diskManifest = JSON.parse(
      readFileSync(join(outDir, "manifest.json"), "utf8"),
    ) as BenchmarkManifest;
    expect(diskManifest).toEqual(result.manifest as BenchmarkManifest);
    expect(verifyManifestFile(join(outDir, "manifest.json")).ok).toBe(true);

    const detail = JSON.parse(
      readFileSync(
        join(outDir, "suites", "fixture.beir_scifact_full.json"),
        "utf8",
      ),
    ) as {
      result: {
        primaryArm: string;
        baselineArm: string;
        arms: {
          bm25: {
            metrics: BeirMetricsSummary;
          };
        };
      };
    };
    expect(detail.result.baselineArm).toBe("bm25");
    expect(detail.result.primaryArm).toBe("cortex_tier_a");
    const bm25 = detail.result.arms.bm25.metrics;
    const metricNames = [
      "ndcg_cut_10",
      "ndcg_cut_10_trec_eval",
      "ndcg_cut_10_exponential",
      "recall_10",
      "recall_100",
      "mrr_10",
      "map_100",
    ] as const;

    // The runner's BM25 arm is the real, unmodified BM25 over p50 corpus/queries.
    const realBm25Rankings = computeBm25Rankings(
      originals.retrieval.corpus.map((doc) => ({
        id: doc._id,
        title: doc.title,
        text: doc.text,
      })),
      originals.retrieval.queries.map((query) => ({
        id: query._id,
        text: query.text,
      })),
      { topK: 100 },
    );
    const expectedRunnerBm25 = computeBeirMetrics(
      handScores.retrieval.qrels,
      realBm25Rankings,
      { seed: 42, resamples: 2000 },
    );
    expect(bm25).toEqual(expectedRunnerBm25);
    expect(detail.result.arms.bm25.metrics.n).toBe(handScores.retrieval.aggregate.n);
    expect(detail.result.arms.bm25.metrics.queryIds).toEqual(
      handScores.retrieval.aggregate.queryIds,
    );

    // Separately run the existing scorer on the p50 hand rankings; fixture-only
    // hand controls are independent of canonical BM25.
    const handComputed = computeBeirMetrics(
      handScores.retrieval.qrels,
      originals.retrieval.rankings,
      { seed: 42, resamples: 2000 },
    );
    for (const [queryId, expected] of Object.entries(
      handScores.retrieval.perQuery,
    )) {
      const actual = handComputed.perQuery[queryId];
      expect(actual).toBeDefined();
      if (!actual) continue;
      expect(actual.relevantCount).toBe(expected.relevantCount);
      for (const name of metricNames) {
        expect(actual[name]).toBeCloseTo(expected[name], 8);
      }
    }
    for (const name of metricNames) {
      expect(handComputed[name]).toBeCloseTo(
        handScores.retrieval.aggregate[name],
        8,
      );
    }
    expect(handScores.retrieval.aggregate.ndcg_cut_10_exponential).toBeCloseTo(
      handComputed.ndcg_cut_10_exponential,
      8,
    );
  });

  test("mixedVariantFailures are rejected through the real runner after positive single-variant controls", async () => {
    const root = tempDir("cortex-w50-p50-variants-");
    const singleQaEntries = originals.qa.cases.map((entry) => ({
      id: entry.id,
      variant: originals.qa.variant,
    }));
    expect(() =>
      assertSingleVariant(originals.qa.variant, singleQaEntries),
    ).not.toThrow();
    const singleRetrievalEntries = originals.retrieval.queries.map((entry) => ({
      id: entry._id,
      variant: originals.retrieval.variant,
    }));
    expect(() =>
      assertSingleVariant(originals.retrieval.variant, singleRetrievalEntries),
    ).not.toThrow();

    const positiveQa = await runExternalBench({
      suites: ["longmemeval_s_full"],
      outDir: join(root, "positive-qa"),
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
      fixtureInputs: {
        longmemeval_s_full: p50LongMemEvalRaw().map((row) => ({
          ...row,
          variant: "S",
        })),
      },
    });
    expect(positiveQa.exitCode).toBe(0);

    const positiveBeir = await runExternalBench({
      suites: ["beir_scifact_full"],
      outDir: join(root, "positive-beir"),
      fixture: true,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      now: FIXED_NOW,
      fixtureInputs: {
        beir_scifact_full: p50BeirUnit({
          splitByQuery: { "rq-1": "test", "rq-2": "test", "rq-3": "test" },
        }),
      },
    });
    expect(positiveBeir.exitCode).toBe(0);

    for (const failure of mixedVariantFailures) {
      let thrown: unknown;
      try {
        assertSingleVariant(failure.declaredVariant, failure.entries);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(FixtureVariantError);
      if (thrown instanceof FixtureVariantError) {
        expect(thrown.code).toBe(failure.expectedErrorCode);
      }
      expect(failure.expectedCanonicalSuccess).toBe(false);

      if (failure.domain === "qa") {
        const variantById = new Map(
          failure.entries.map((entry) => [entry.id, entry.variant]),
        );
        const mixedRaw = p50LongMemEvalRaw()
          .filter((row) => {
            const id = baseQuestionId(String(row.question_id));
            return variantById.has(id);
          })
          .map((row) => {
            const id = baseQuestionId(String(row.question_id));
            const variant = variantById.get(id);
            return {
              ...row,
              variant: variant === failure.declaredVariant ? "S" : "M",
            };
          });
        await expect(
          runExternalBench({
            suites: ["longmemeval_s_full"],
            outDir: join(root, failure.id),
            fixture: true,
            env: {},
            cwd: root,
            gitInfo: CLEAN_GIT,
            now: FIXED_NOW,
            fixtureInputs: { longmemeval_s_full: mixedRaw },
          }),
        ).rejects.toThrow(/mixed LongMemEval variants/u);
      } else {
        const splitByQuery = Object.fromEntries(
          failure.entries.map((entry) => [
            entry.id,
            entry.variant === failure.declaredVariant ? "test" : "dev",
          ]),
        );
        const queryIds = failure.entries.map((entry) => entry.id);
        await expect(
          runExternalBench({
            suites: ["beir_scifact_full"],
            outDir: join(root, failure.id),
            fixture: true,
            env: {},
            cwd: root,
            gitInfo: CLEAN_GIT,
            now: FIXED_NOW,
            fixtureInputs: {
              beir_scifact_full: p50BeirUnit({ splitByQuery, queryIds }),
            },
          }),
        ).rejects.toThrow(/mixed BEIR variants/u);
      }
    }
  });

  test("outer external fixture journey uses both manifests and one receipt per requested suite", async () => {
    const root = tempDir("cortex-w50-outer-manifests-");
    const outDir = join(root, "outer");
    const cacheDir = join(root, "cache");
    const plan = planProfileSteps("external", {
      suites: ["longmemeval_s_full", "beir_scifact_full"],
      fixture: true,
      cacheDir,
    });
    const exec: ReproExec = async (request) => {
      const outIndex = request.argv.indexOf("--out");
      const suiteIndex = request.argv.indexOf("--suites");
      const inner = await runExternalBench({
        selector: request.argv[suiteIndex + 1],
        outDir: request.argv[outIndex + 1],
        fixture: true,
        cacheDir,
        env: {},
        cwd: request.cwd,
        gitInfo: CLEAN_GIT,
        now: FIXED_NOW,
      });
      return { exitCode: inner.exitCode };
    };
    const result = await executeReproPlan(plan, {
      profile: "external",
      outDir,
      cacheDir,
      env: {},
      cwd: root,
      gitInfo: CLEAN_GIT,
      exec,
      now: FIXED_NOW,
      fixture: true,
    });
    expect(result.status).toBe("degraded");
    expect(result.canonicalEligible).toBe(false);
    const innerPath = join(outDir, "steps", "external-bench", "manifest.json");
    const outerPath = result.manifestPath ?? join(outDir, "manifest.json");
    expect(verifyManifestFile(innerPath).ok).toBe(true);
    expect(verifyManifestFile(outerPath).ok).toBe(true);
    const innerManifest = JSON.parse(
      readFileSync(innerPath, "utf8"),
    ) as BenchmarkManifest;
    const outerManifest = JSON.parse(
      readFileSync(outerPath, "utf8"),
    ) as BenchmarkManifest;
    for (const manifest of [innerManifest, outerManifest]) {
      expect(verifyBenchmarkManifest(manifest).ok).toBe(true);
      expect(manifest.flags.fixture).toBe(true);
      expect(manifest.canonicalEligible).toBe(false);
      expect(manifest.status).toBe("degraded");
      expect(manifest.suites).toHaveLength(2);
      expect(new Set(manifest.suites.map((suite) => suite.id))).toEqual(
        new Set(["fixture.longmemeval_s_full", "fixture.beir_scifact_full"]),
      );
      expect(manifest.suites.every((suite) => suite.origin === "cortex_authored")).toBe(true);
      expect(manifest.datasets).toHaveLength(2);
      expect(manifest.datasets.every((dataset) => dataset.origin === "cortex_authored")).toBe(true);
    }
    expect(outerManifest.suites).toEqual(innerManifest.suites);
    expect(outerManifest.datasets).toEqual(innerManifest.datasets);
  });
});
