/**
 * Structural types for the tiny, Cortex-authored external-bench fixture
 * controls. Runtime values stay plain JSON-serializable data; input modules
 * never import scoring/label modules.
 */

export interface FixtureHeader {
  /** Separate from every external registry suite id (no live fallback). */
  suiteId: string;
  /** Variant tag used to reject mixed-variant fixture runs. */
  variant: string;
  origin: "cortex_authored";
  canonicalEligible: false;
  network: "none";
}

export interface FixturePassage {
  id: string;
  content: string;
  source: string;
}

export interface QaOriginalCase {
  id: string;
  question: string;
  passages: FixturePassage[];
}

export interface QaOriginals extends FixtureHeader {
  kind: "fixed_reader_qa";
  cases: QaOriginalCase[];
}

export interface RetrievalDocument {
  _id: string;
  title: string;
  text: string;
}

export interface RetrievalQuery {
  _id: string;
  text: string;
}

export interface RetrievalRanking {
  queryId: string;
  docIds: string[];
}

export interface RankedRetrievalOriginals extends FixtureHeader {
  kind: "ranked_retrieval";
  corpus: RetrievalDocument[];
  queries: RetrievalQuery[];
  rankings: RetrievalRanking[];
}

export interface Originals {
  qa: QaOriginals;
  retrieval: RankedRetrievalOriginals;
}

export interface QaHandScore {
  id: string;
  prediction: string;
  abstained: boolean;
  goldAnswer: string;
  acceptableAnswers: string[];
  expectedIsAbstention: boolean;
  expectedExactMatch: boolean;
  expectedMatchedAnswer?: string;
  expectedNormalizedF1: number;
  expectedExactEvaluatorCorrect: boolean;
  expectedF1EvaluatorCorrect: boolean;
}

export interface QaAggregateHandScore {
  n: number;
  rawExactMatchCount: number;
  exactEvaluatorCorrectCount: number;
  f1EvaluatorCorrectCount: number;
  abstentionCount: number;
  meanNormalizedF1: number;
}

export interface QaHandScores {
  cases: QaHandScore[];
  aggregate: QaAggregateHandScore;
}

export interface RetrievalMetricScores {
  /** Official trec_eval / BEIR linear-gain nDCG@10. */
  ndcg_cut_10: number;
  ndcg_cut_10_trec_eval: number;
  /** Common graded nDCG gain (2^rel - 1) / log2(rank + 1). */
  ndcg_cut_10_exponential: number;
  recall_10: number;
  recall_100: number;
  mrr_10: number;
  map_100: number;
  relevantCount: number;
}

export interface RetrievalAggregateHandScore {
  n: number;
  queryIds: string[];
  ndcg_cut_10: number;
  ndcg_cut_10_trec_eval: number;
  ndcg_cut_10_exponential: number;
  recall_10: number;
  recall_100: number;
  mrr_10: number;
  map_100: number;
}

export interface RetrievalHandScores {
  /** Evaluator-side labels, kept out of the input module. */
  qrels: Record<string, Record<string, number>>;
  perQuery: Record<string, RetrievalMetricScores>;
  aggregate: RetrievalAggregateHandScore;
}

export interface HandScores {
  qa: QaHandScores;
  retrieval: RetrievalHandScores;
}

export interface VariantEntry {
  id: string;
  variant: string;
}

export interface MixedVariantFailure {
  id: string;
  domain: "qa" | "ranked_retrieval";
  declaredVariant: string;
  entries: VariantEntry[];
  expectedErrorCode: "variant_mix";
  expectedCanonicalSuccess: false;
}
