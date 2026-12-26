/**
 * Wave 79 — multilingual engine evaluation scorecard.
 *
 * Compares a full engine-backed candidate arm (`engine_candidate`) against a
 * deterministic hash control (`hash_control`) on unseen language splits.
 *
 * Anti-cheat detectors:
 *   - `tokenizerOnlyRejected`: any row not backed by the full engine (a
 *     tokenizer-only result) rejects the scorecard.
 *   - `contaminatedSplitDetected`: any row from a dev-contaminated split
 *     rejects the scorecard.
 *
 * Per-language means are grouped by language and arm, with a deterministic
 * language-code ASC ordering and tie-break for the weakest language. Overall
 * candidate/control scores are equal-weight macro means across languages.
 *
 * Pure, deterministic, zero I/O, zero environment reads.
 */

export const P79_MULTILINGUAL_EVAL_SCHEMA =
  "cortex/p79-multilingual-eval@1" as const;

export interface MultilingualEvalRow {
  queryId: string;
  language: string;
  split: "unseen_eval" | "dev_contaminated";
  arm: "hash_control" | "engine_candidate";
  engineBacked: boolean;
  ndcgAt10: number;
  recallAt10: number;
}

export interface MultilingualLanguageSummary {
  language: string;
  queryCount: number;
  candidateNdcgAt10: number;
  hashControlNdcgAt10: number;
  deltaNdcgAt10: number;
}

export interface MultilingualEngineScorecard {
  schema: typeof P79_MULTILINGUAL_EVAL_SCHEMA;
  valid: boolean;
  tokenizerOnlyRejected: boolean;
  contaminatedSplitDetected: boolean;
  languages: Record<string, MultilingualLanguageSummary>;
  weakestLanguage: string | null;
  weakestLanguageNdcgAt10: number;
  overallCandidateNdcgAt10: number;
  overallHashControlNdcgAt10: number;
  issues: string[];
}

/* ------------------------------------------------------------------ helpers */

function round6(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

function compareLanguageCode(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface LanguageBucket {
  queryIds: Set<string>;
  candidateNdcg: number[];
  hashControlNdcg: number[];
}

/* -------------------------------------------------------------- scorecard */

/**
 * Score multilingual evaluation rows for an engine-backed candidate arm and a
 * hash control arm.
 *
 * Rows must be `unseen_eval` and `engineBacked` to contribute to per-language
 * means; any row failing either condition still flags the matching anti-cheat
 * detector and invalidates the scorecard.
 */
export function evaluateMultilingualEngineScorecard(
  rows: readonly MultilingualEvalRow[],
): MultilingualEngineScorecard {
  const issues: string[] = [];

  const tokenizerOnlyRejected = rows.some((row) => !row.engineBacked);
  if (tokenizerOnlyRejected) issues.push("tokenizer_only_rejected");

  const contaminatedSplitDetected = rows.some(
    (row) => row.split !== "unseen_eval",
  );
  if (contaminatedSplitDetected) issues.push("contaminated_language_split");

  const buckets = new Map<string, LanguageBucket>();
  for (const row of rows) {
    if (row.split !== "unseen_eval") continue;
    if (row.engineBacked !== true) continue;
    if (row.arm !== "engine_candidate" && row.arm !== "hash_control") continue;
    if (!Number.isFinite(row.ndcgAt10)) continue;
    if (typeof row.language !== "string") continue;
    if (typeof row.queryId !== "string") continue;
    const language = row.language.trim();
    const queryId = row.queryId.trim();
    if (language.length === 0 || queryId.length === 0) continue;

    let bucket = buckets.get(language);
    if (!bucket) {
      bucket = {
        queryIds: new Set<string>(),
        candidateNdcg: [],
        hashControlNdcg: [],
      };
      buckets.set(language, bucket);
    }
    bucket.queryIds.add(queryId);
    if (row.arm === "engine_candidate") {
      bucket.candidateNdcg.push(row.ndcgAt10);
    } else {
      bucket.hashControlNdcg.push(row.ndcgAt10);
    }
  }

  const languageCodes = [...buckets.keys()].sort(compareLanguageCode);
  const languages: Record<string, MultilingualLanguageSummary> = {};

  let weakestLanguage: string | null = null;
  let weakestLanguageNdcgAt10 = 0;

  for (const language of languageCodes) {
    const bucket = buckets.get(language)!;
    const candidateNdcgAt10 = round6(meanOf(bucket.candidateNdcg));
    const hashControlNdcgAt10 = round6(meanOf(bucket.hashControlNdcg));
    const deltaNdcgAt10 = round6(candidateNdcgAt10 - hashControlNdcgAt10);

    languages[language] = {
      language,
      queryCount: bucket.queryIds.size,
      candidateNdcgAt10,
      hashControlNdcgAt10,
      deltaNdcgAt10,
    };

    // languageCodes is sorted ASC, so strict `<` keeps the lexicographically
    // smallest language code on ties.
    if (
      weakestLanguage === null ||
      candidateNdcgAt10 < weakestLanguageNdcgAt10
    ) {
      weakestLanguage = language;
      weakestLanguageNdcgAt10 = candidateNdcgAt10;
    }
  }

  const overallCandidateNdcgAt10 = round6(
    meanOf(languageCodes.map((code) => languages[code]!.candidateNdcgAt10)),
  );
  const overallHashControlNdcgAt10 = round6(
    meanOf(languageCodes.map((code) => languages[code]!.hashControlNdcgAt10)),
  );

  const valid =
    !tokenizerOnlyRejected &&
    !contaminatedSplitDetected &&
    Object.keys(languages).length > 0 &&
    issues.length === 0;

  return {
    schema: P79_MULTILINGUAL_EVAL_SCHEMA,
    valid,
    tokenizerOnlyRejected,
    contaminatedSplitDetected,
    languages,
    weakestLanguage,
    weakestLanguageNdcgAt10,
    overallCandidateNdcgAt10,
    overallHashControlNdcgAt10,
    issues,
  };
}
