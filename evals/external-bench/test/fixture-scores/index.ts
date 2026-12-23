/**
 * Public entry point for the independent p50-scores fixture controls:
 * `originals` (input side) and `handScores` (scoring/label side), plus the
 * mixed-variant failure fixtures. All exports are plain JSON-serializable data
 * except the pure `assertSingleVariant` helper / error class.
 */

export { originals, qaOriginals, rankedRetrievalOriginals } from "./inputs.ts";
export { handScores, qaHandScores, retrievalHandScores } from "./scores.ts";
export {
  FixtureVariantError,
  assertSingleVariant,
  mixedVariantFailures,
} from "./failures.ts";
export type {
  FixtureHeader,
  FixturePassage,
  HandScores,
  MixedVariantFailure,
  Originals,
  QaAggregateHandScore,
  QaHandScore,
  QaHandScores,
  QaOriginalCase,
  QaOriginals,
  RankedRetrievalOriginals,
  RetrievalAggregateHandScore,
  RetrievalDocument,
  RetrievalHandScores,
  RetrievalMetricScores,
  RetrievalQuery,
  RetrievalRanking,
  VariantEntry,
} from "./types.ts";
