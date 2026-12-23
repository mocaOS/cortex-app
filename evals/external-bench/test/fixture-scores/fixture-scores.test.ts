import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  ndcgCut,
  computeBeirMetrics,
} from "../../src/beir.ts";
import {
  assertNoMixedLongMemEvalSources,
  assertPinnedLongMemEvalSource,
} from "../../src/longmemeval.ts";
import {
  answerExactMatches,
  createExactMatchEvaluator,
  createNormalizedF1Evaluator,
  isAbstention,
} from "../../src/qa-harness.ts";
import {
  FixtureVariantError,
  assertSingleVariant,
  handScores,
  mixedVariantFailures,
  originals,
} from "./index.ts";

function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("p50-scores fixture originals", () => {
  test("exports tiny plain-JSON originals with separate fixture ids and no canonical eligibility", () => {
    expect(jsonRoundTrip(originals)).toEqual(originals);
    expect(jsonRoundTrip(handScores)).toEqual(handScores);
    expect(jsonRoundTrip(mixedVariantFailures)).toEqual(mixedVariantFailures);

    for (const header of [originals.qa, originals.retrieval]) {
      expect(header.suiteId).toMatch(/^fixture_/u);
      expect(header.suiteId).not.toBe("longmemeval_s_full");
      expect(header.suiteId).not.toBe("beir_scifact_full");
      expect(header.origin).toBe("cortex_authored");
      expect(header.canonicalEligible).toBe(false);
      expect(header.network).toBe("none");
      expect(header.variant.length).toBeGreaterThan(0);
    }

    expect(originals.qa.kind).toBe("fixed_reader_qa");
    expect(originals.retrieval.kind).toBe("ranked_retrieval");
    expect(originals.qa.cases.length).toBeGreaterThanOrEqual(2);
    expect(originals.qa.cases.length).toBeLessThanOrEqual(5);
    expect(originals.retrieval.corpus.length).toBeGreaterThanOrEqual(2);
    expect(originals.retrieval.corpus.length).toBeLessThanOrEqual(5);
    expect(originals.retrieval.queries.length).toBeGreaterThanOrEqual(2);
    expect(originals.retrieval.queries.length).toBeLessThanOrEqual(4);

    const qaIds = originals.qa.cases.map((entry) => entry.id);
    expect(new Set(qaIds).size).toBe(qaIds.length);
    const docIds = originals.retrieval.corpus.map((entry) => entry._id);
    expect(new Set(docIds).size).toBe(docIds.length);
    const queryIds = originals.retrieval.queries.map((entry) => entry._id);
    expect(new Set(queryIds).size).toBe(queryIds.length);
    expect(originals.retrieval.rankings.map((entry) => entry.queryId).sort()).toEqual(
      [...queryIds].sort(),
    );
    for (const ranking of originals.retrieval.rankings) {
      expect(ranking.docIds.length).toBeGreaterThan(0);
      for (const docId of ranking.docIds) {
        expect(docIds).toContain(docId);
      }
    }
  });

  test("input code carries only question/passage/ranking fields and never imports scoring labels", () => {
    const inputSource = readFileSync(new URL("./inputs.ts", import.meta.url), "utf8");
    expect(inputSource).not.toContain('from "./scores.ts"');
    expect(inputSource).not.toContain('from "./failures.ts"');
    expect(inputSource).not.toContain("handScores");
    expect(inputSource).not.toContain("qrels");

    for (const entry of originals.qa.cases) {
      expect(Object.keys(entry).sort()).toEqual(["id", "passages", "question"]);
      for (const passage of entry.passages) {
        expect(Object.keys(passage).sort()).toEqual(["content", "id", "source"]);
      }
    }
    for (const entry of originals.retrieval.corpus) {
      expect(Object.keys(entry).sort()).toEqual(["_id", "text", "title"]);
    }
    for (const entry of originals.retrieval.queries) {
      expect(Object.keys(entry).sort()).toEqual(["_id", "text"]);
    }
    for (const entry of originals.retrieval.rankings) {
      expect(Object.keys(entry).sort()).toEqual(["docIds", "queryId"]);
    }
  });
});

describe("p50-scores hand-computed QA scores", () => {
  test("real QA evaluators reproduce every frozen exact-match, F1 and abstention value", async () => {
    const originalById = new Map(
      originals.qa.cases.map((entry) => [entry.id, entry]),
    );
    expect(handScores.qa.cases.map((entry) => entry.id).sort()).toEqual(
      [...originalById.keys()].sort(),
    );

    const exactEvaluator = createExactMatchEvaluator();
    const f1Evaluator = createNormalizedF1Evaluator();

    for (const expected of handScores.qa.cases) {
      const original = originalById.get(expected.id);
      expect(original).toBeDefined();
      if (original === undefined) continue;

      expect(isAbstention(expected.prediction)).toBe(expected.expectedIsAbstention);

      const match = answerExactMatches(
        expected.prediction,
        expected.goldAnswer,
        expected.acceptableAnswers,
      );
      expect(match.exactMatch).toBe(expected.expectedExactMatch);
      expect(match.normalizedF1).toBeCloseTo(expected.expectedNormalizedF1, 10);
      expect(match.matchedAnswer).toBe(expected.expectedMatchedAnswer);

      const context = {
        queryId: expected.id,
        question: original.question,
        goldAnswer: expected.goldAnswer,
        acceptableAnswers: expected.acceptableAnswers,
        prediction: expected.prediction,
        abstained: expected.abstained,
      };
      const exact = await exactEvaluator.evaluate(context);
      expect(exact.exactMatch).toBe(expected.expectedExactMatch);
      expect(exact.normalizedF1).toBeCloseTo(expected.expectedNormalizedF1, 10);
      expect(exact.correct).toBe(expected.expectedExactEvaluatorCorrect);
      expect(exact.abstained).toBe(expected.abstained);

      const f1 = await f1Evaluator.evaluate(context);
      expect(f1.normalizedF1).toBeCloseTo(expected.expectedNormalizedF1, 10);
      expect(f1.correct).toBe(expected.expectedF1EvaluatorCorrect);
      expect(f1.abstained).toBe(expected.abstained);
    }

    const rows = handScores.qa.cases;
    const recomputed = {
      n: rows.length,
      rawExactMatchCount: rows.filter((row) => row.expectedExactMatch).length,
      exactEvaluatorCorrectCount: rows.filter(
        (row) => row.expectedExactEvaluatorCorrect,
      ).length,
      f1EvaluatorCorrectCount: rows.filter(
        (row) => row.expectedF1EvaluatorCorrect,
      ).length,
      abstentionCount: rows.filter((row) => row.expectedIsAbstention).length,
      meanNormalizedF1: Number(
        (
          rows.reduce((sum, row) => sum + row.expectedNormalizedF1, 0) / rows.length
        ).toFixed(6),
      ),
    };
    expect(recomputed).toEqual(handScores.qa.aggregate);
  });

  test("discriminating controls pin the F1 boundary and abstained short-circuit", () => {
    const byId = new Map(handScores.qa.cases.map((row) => [row.id, row]));

    expect(byId.get("qa-01")).toMatchObject({
      expectedExactMatch: true,
      expectedNormalizedF1: 1,
      expectedExactEvaluatorCorrect: true,
      expectedF1EvaluatorCorrect: true,
    });
    expect(byId.get("qa-02")).toMatchObject({
      expectedExactMatch: false,
      expectedNormalizedF1: 0.5,
      expectedExactEvaluatorCorrect: false,
      expectedF1EvaluatorCorrect: true,
    });
    expect(byId.get("qa-05")).toMatchObject({
      expectedExactMatch: true,
      expectedNormalizedF1: 1,
      abstained: true,
      expectedExactEvaluatorCorrect: false,
      expectedF1EvaluatorCorrect: false,
    });
  });
});

describe("p50-scores hand-computed ranked retrieval scores", () => {
  test("official linear/exponential nDCG, recall, MRR and MAP match frozen hand values", () => {
    const retrieval = handScores.retrieval;
    const computed = computeBeirMetrics(
      retrieval.qrels,
      originals.retrieval.rankings,
      { seed: 42, resamples: 32 },
    );

    expect(computed.n).toBe(retrieval.aggregate.n);
    expect(computed.queryIds).toEqual(retrieval.aggregate.queryIds);

    const queryMetricNames = [
      "ndcg_cut_10",
      "ndcg_cut_10_trec_eval",
      "ndcg_cut_10_exponential",
      "recall_10",
      "recall_100",
      "mrr_10",
      "map_100",
    ] as const;
    for (const [queryId, expected] of Object.entries(retrieval.perQuery)) {
      const actual = computed.perQuery[queryId];
      expect(actual).toBeDefined();
      if (actual === undefined) continue;
      expect(actual.queryId).toBe(queryId);
      expect(actual.relevantCount).toBe(expected.relevantCount);
      for (const name of queryMetricNames) {
        expect(actual[name]).toBeCloseTo(expected[name], 8);
      }
    }

    for (const name of queryMetricNames) {
      expect(computed[name]).toBeCloseTo(retrieval.aggregate[name], 8);
    }

    const exponential = computeBeirMetrics(
      retrieval.qrels,
      originals.retrieval.rankings,
      { seed: 42, resamples: 8, ndcgGainMode: "exponential" },
    );
    expect(exponential.ndcg_cut_10).toBeCloseTo(
      retrieval.aggregate.ndcg_cut_10_exponential,
      8,
    );
    expect(exponential.perQuery["rq-1"]?.ndcg_cut_10).toBeCloseTo(
      retrieval.perQuery["rq-1"]?.ndcg_cut_10_exponential ?? NaN,
      8,
    );
    expect(computed.perQuery["rq-1"]?.ndcg_cut_10).not.toBeCloseTo(
      computed.perQuery["rq-1"]?.ndcg_cut_10_exponential ?? NaN,
      4,
    );
  });

  test("hand-written closed forms independently anchor the frozen decimals", () => {
    const retrieval = handScores.retrieval;
    const q1Linear = 2 / (2 + 1 / Math.log2(3));
    const q1Exponential = 2.5 / (3 + 1 / Math.log2(3));
    const q2Linear = 1 / Math.log2(3);
    const q3Linear = (1 + 1 / Math.log2(4)) / (1 + 1 / Math.log2(3));

    expect(retrieval.perQuery["rq-1"]?.ndcg_cut_10).toBeCloseTo(q1Linear, 8);
    expect(retrieval.perQuery["rq-1"]?.ndcg_cut_10_exponential).toBeCloseTo(
      q1Exponential,
      8,
    );
    expect(retrieval.perQuery["rq-2"]?.ndcg_cut_10).toBeCloseTo(q2Linear, 8);
    expect(retrieval.perQuery["rq-3"]?.ndcg_cut_10).toBeCloseTo(q3Linear, 8);
    expect(retrieval.aggregate.ndcg_cut_10).toBeCloseTo(
      (q1Linear + q2Linear + q3Linear) / 3,
      8,
    );
    expect(retrieval.aggregate.ndcg_cut_10_exponential).toBeCloseTo(
      (q1Exponential + q2Linear + q3Linear) / 3,
      8,
    );
    expect(retrieval.aggregate.mrr_10).toBeCloseTo(2.5 / 3, 8);
    expect(retrieval.aggregate.map_100).toBeCloseTo((5 / 6 + 1 / 2 + 5 / 6) / 3, 8);

    const qrelsQ1 = retrieval.qrels["rq-1"];
    expect(qrelsQ1).toBeDefined();
    if (qrelsQ1 !== undefined) {
      expect(
        ndcgCut(["rd-2", "rd-4", "rd-1", "rd-3"], qrelsQ1, 10, "linear"),
      ).toBeCloseTo(q1Linear, 12);
      expect(
        ndcgCut(["rd-2", "rd-4", "rd-1", "rd-3"], qrelsQ1, 10, "exponential"),
      ).toBeCloseTo(q1Exponential, 12);
    }
  });
});

describe("p50-scores mixed-variant failures", () => {
  const withOriginalEntries = () => ({
    qa: originals.qa.cases.map((entry) => ({
      id: entry.id,
      variant: originals.qa.variant,
    })),
    retrieval: originals.retrieval.queries.map((entry) => ({
      id: entry._id,
      variant: originals.retrieval.variant,
    })),
  });

  test("positive controls: single-variant originals pass; every mixed-variant case fails with variant_mix", () => {
    const entries = withOriginalEntries();
    expect(() =>
      assertSingleVariant(originals.qa.variant, entries.qa),
    ).not.toThrow();
    expect(() =>
      assertSingleVariant(originals.retrieval.variant, entries.retrieval),
    ).not.toThrow();

    expect(mixedVariantFailures.length).toBeGreaterThanOrEqual(2);
    expect(
      new Set(mixedVariantFailures.map((failure) => failure.id)).size,
    ).toBe(mixedVariantFailures.length);

    for (const failure of mixedVariantFailures) {
      expect(failure.expectedCanonicalSuccess).toBe(false);
      const itemVariants = new Set(failure.entries.map((entry) => entry.variant));
      const declaredConflict = failure.entries.some(
        (entry) => entry.variant !== failure.declaredVariant,
      );
      expect(itemVariants.size > 1 || declaredConflict).toBe(true);

      let thrown: unknown;
      try {
        assertSingleVariant(failure.declaredVariant, failure.entries);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(FixtureVariantError);
      if (thrown instanceof FixtureVariantError) {
        expect(thrown.code).toBe(failure.expectedErrorCode);
        expect(thrown.message).toContain("variant_mix");
      }
    }
  });

  test("real LongMemEval source pinning rejects mixed original/cleaned variants", () => {
    expect(() =>
      assertNoMixedLongMemEvalSources([
        "longmemeval_s_cleaned.json",
        "longmemeval_s.json",
      ]),
    ).toThrow(/mix/iu);
    expect(() =>
      assertPinnedLongMemEvalSource("S", "longmemeval_s.json"),
    ).toThrow(/original|cleaned/iu);
    expect(() =>
      assertPinnedLongMemEvalSource("S", "longmemeval_s_cleaned.json"),
    ).not.toThrow();
    expect(() =>
      assertNoMixedLongMemEvalSources(["longmemeval_s_cleaned.json"]),
    ).not.toThrow();
  });
});
