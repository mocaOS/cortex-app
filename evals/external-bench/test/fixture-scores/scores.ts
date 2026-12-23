/**
 * Hand-computed expected scores for the tiny fixture originals.
 *
 * QA values follow qa-harness normalizeAnswer / multiset F1 and the
 * evaluators' `abstained` short-circuit. Retrieval values follow official
 * trec_eval/BEIR linear-gain nDCG@10 and the exponential-gain variant, plus
 * Recall@10/100, MRR@10 and MAP@100 (per-query and macro means).
 *
 * Retrieval hand arithmetic:
 *   rq-1: ranking rd-2(rel1), rd-4(0), rd-1(rel2), rd-3(0)
 *     linear DCG = 1/1 + 2/2 = 2
 *     linear IDCG = 2/1 + 1/log2(3)            => nDCG = 0.760187533
 *     exp DCG = 1/1 + 3/2 = 2.5
 *     exp IDCG = 3/1 + 1/log2(3)               => nDCG = 0.688528881
 *     map = (1/1 + 2/3) / 2 = 5/6 = 0.833333333
 *   rq-2: ranking rd-4(0), rd-2(rel1)
 *     nDCG = 1/log2(3) = 0.630929754; mrr = 0.5; map = (1/2)/1 = 0.5
 *   rq-3: ranking rd-3(rel1), rd-1(0), rd-4(rel1)
 *     linear IDCG = 1/1 + 1/log2(3); DCG = 1/1 + 1/log2(4) = 1.5
 *     nDCG = 1.5 / (1 + 1/log2(3)) = 0.919720789
 *     map = (1/1 + 2/3) / 2 = 5/6 = 0.833333333
 *   macro over 3 queries:
 *     linear nDCG = 0.770279359; exponential nDCG = 0.746393141
 *     recall@10/@100 = 1; mrr@10 = 2.5/3 = 0.833333333
 *     map@100 = (5/6 + 1/2 + 5/6)/3 = 13/18 = 0.722222222
 */

import type { HandScores, QaHandScores, RetrievalHandScores } from "./types.ts";

export const qaHandScores: QaHandScores = {
  cases: [
    {
      id: "qa-01",
      prediction: "North kiln.",
      abstained: false,
      goldAnswer: "the north kiln",
      acceptableAnswers: [],
      expectedIsAbstention: false,
      expectedExactMatch: true,
      expectedMatchedAnswer: "the north kiln",
      expectedNormalizedF1: 1,
      expectedExactEvaluatorCorrect: true,
      expectedF1EvaluatorCorrect: true,
    },
    {
      id: "qa-02",
      prediction: "18 tiles",
      abstained: false,
      goldAnswer: "eighteen tiles",
      acceptableAnswers: [],
      expectedIsAbstention: false,
      expectedExactMatch: false,
      expectedNormalizedF1: 0.5,
      expectedExactEvaluatorCorrect: false,
      expectedF1EvaluatorCorrect: true,
    },
    {
      id: "qa-03",
      prediction: "east shelf is ready",
      abstained: false,
      goldAnswer: "The East Shelf Is Ready!",
      acceptableAnswers: [],
      expectedIsAbstention: false,
      expectedExactMatch: true,
      expectedMatchedAnswer: "The East Shelf Is Ready!",
      expectedNormalizedF1: 1,
      expectedExactEvaluatorCorrect: true,
      expectedF1EvaluatorCorrect: true,
    },
    {
      id: "qa-04",
      prediction: "I don't know",
      abstained: true,
      goldAnswer: "twelve aprons",
      acceptableAnswers: [],
      expectedIsAbstention: true,
      expectedExactMatch: false,
      expectedNormalizedF1: 0,
      expectedExactEvaluatorCorrect: false,
      expectedF1EvaluatorCorrect: false,
    },
    {
      id: "qa-05",
      prediction: "Unknown.",
      abstained: true,
      goldAnswer: "I don't know",
      acceptableAnswers: ["unknown"],
      expectedIsAbstention: true,
      expectedExactMatch: true,
      expectedMatchedAnswer: "unknown",
      expectedNormalizedF1: 1,
      expectedExactEvaluatorCorrect: false,
      expectedF1EvaluatorCorrect: false,
    },
  ],
  aggregate: {
    n: 5,
    rawExactMatchCount: 3,
    exactEvaluatorCorrectCount: 2,
    f1EvaluatorCorrectCount: 3,
    abstentionCount: 2,
    meanNormalizedF1: 0.7,
  },
};

export const retrievalHandScores: RetrievalHandScores = {
  qrels: {
    "rq-1": { "rd-1": 2, "rd-2": 1 },
    "rq-2": { "rd-2": 1 },
    "rq-3": { "rd-3": 1, "rd-4": 1 },
  },
  perQuery: {
    "rq-1": {
      ndcg_cut_10: 0.760187533,
      ndcg_cut_10_trec_eval: 0.760187533,
      ndcg_cut_10_exponential: 0.688528881,
      recall_10: 1,
      recall_100: 1,
      mrr_10: 1,
      map_100: 0.833333333,
      relevantCount: 2,
    },
    "rq-2": {
      ndcg_cut_10: 0.630929754,
      ndcg_cut_10_trec_eval: 0.630929754,
      ndcg_cut_10_exponential: 0.630929754,
      recall_10: 1,
      recall_100: 1,
      mrr_10: 0.5,
      map_100: 0.5,
      relevantCount: 1,
    },
    "rq-3": {
      ndcg_cut_10: 0.919720789,
      ndcg_cut_10_trec_eval: 0.919720789,
      ndcg_cut_10_exponential: 0.919720789,
      recall_10: 1,
      recall_100: 1,
      mrr_10: 1,
      map_100: 0.833333333,
      relevantCount: 2,
    },
  },
  aggregate: {
    n: 3,
    queryIds: ["rq-1", "rq-2", "rq-3"],
    ndcg_cut_10: 0.770279359,
    ndcg_cut_10_trec_eval: 0.770279359,
    ndcg_cut_10_exponential: 0.746393141,
    recall_10: 1,
    recall_100: 1,
    mrr_10: 0.833333333,
    map_100: 0.722222222,
  },
};

export const handScores: HandScores = {
  qa: qaHandScores,
  retrieval: retrievalHandScores,
};
