/**
 * Independent positive control for the p79 multilingual engine evaluation
 * contract.
 *
 * Imports only the frozen symbols from
 * "../src/p79-multilingual-engine-eval.ts".
 *
 * Focus: unseen, engine-backed `engine_candidate` and `hash_control` rows
 * across German (`de`), Japanese (`ja`), Arabic (`ar`) and English-German
 * code-switching (`en-de`) must produce a clean valid scorecard with accurate
 * per-language nDCG@10 deltas and an accurately identified weakest language.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_MULTILINGUAL_EVAL_SCHEMA,
  evaluateMultilingualEngineScorecard,
  type MultilingualEngineScorecard,
  type MultilingualEvalRow,
} from "../src/p79-multilingual-engine-eval.ts";

const EXPECTED_LANGUAGES = ["ar", "de", "en-de", "ja"] as const;

interface PairedQuerySpec {
  queryId: string;
  language: string;
  candidateNdcgAt10: number;
  hashControlNdcgAt10: number;
  candidateRecallAt10: number;
  hashControlRecallAt10: number;
}

interface ExpectedLanguageSummary {
  queryCount: number;
  candidateNdcgAt10: number;
  hashControlNdcgAt10: number;
  deltaNdcgAt10: number;
}

function buildUnseenEngineRows(
  specs: readonly PairedQuerySpec[],
): MultilingualEvalRow[] {
  const rows: MultilingualEvalRow[] = [];
  for (const spec of specs) {
    rows.push({
      queryId: spec.queryId,
      language: spec.language,
      split: "unseen_eval",
      arm: "engine_candidate",
      engineBacked: true,
      ndcgAt10: spec.candidateNdcgAt10,
      recallAt10: spec.candidateRecallAt10,
    });
    rows.push({
      queryId: spec.queryId,
      language: spec.language,
      split: "unseen_eval",
      arm: "hash_control",
      engineBacked: true,
      ndcgAt10: spec.hashControlNdcgAt10,
      recallAt10: spec.hashControlRecallAt10,
    });
  }
  return rows;
}

/* Two paired queries per language; candidate beats hash control everywhere. */
const PRIMARY_SPECS: readonly PairedQuerySpec[] = [
  {
    queryId: "de-1",
    language: "de",
    candidateNdcgAt10: 0.86,
    hashControlNdcgAt10: 0.54,
    candidateRecallAt10: 0.92,
    hashControlRecallAt10: 0.62,
  },
  {
    queryId: "de-2",
    language: "de",
    candidateNdcgAt10: 0.82,
    hashControlNdcgAt10: 0.52,
    candidateRecallAt10: 0.88,
    hashControlRecallAt10: 0.6,
  },
  {
    queryId: "ja-1",
    language: "ja",
    candidateNdcgAt10: 0.78,
    hashControlNdcgAt10: 0.49,
    candidateRecallAt10: 0.84,
    hashControlRecallAt10: 0.56,
  },
  {
    queryId: "ja-2",
    language: "ja",
    candidateNdcgAt10: 0.74,
    hashControlNdcgAt10: 0.47,
    candidateRecallAt10: 0.8,
    hashControlRecallAt10: 0.54,
  },
  {
    queryId: "ar-1",
    language: "ar",
    candidateNdcgAt10: 0.58,
    hashControlNdcgAt10: 0.41,
    candidateRecallAt10: 0.66,
    hashControlRecallAt10: 0.48,
  },
  {
    queryId: "ar-2",
    language: "ar",
    candidateNdcgAt10: 0.54,
    hashControlNdcgAt10: 0.39,
    candidateRecallAt10: 0.62,
    hashControlRecallAt10: 0.46,
  },
  {
    queryId: "en-de-1",
    language: "en-de",
    candidateNdcgAt10: 0.82,
    hashControlNdcgAt10: 0.53,
    candidateRecallAt10: 0.9,
    hashControlRecallAt10: 0.6,
  },
  {
    queryId: "en-de-2",
    language: "en-de",
    candidateNdcgAt10: 0.8,
    hashControlNdcgAt10: 0.51,
    candidateRecallAt10: 0.87,
    hashControlRecallAt10: 0.58,
  },
];

const PRIMARY_EXPECTED_BY_LANGUAGE: Readonly<
  Record<string, ExpectedLanguageSummary>
> = {
  de: {
    queryCount: 2,
    candidateNdcgAt10: 0.84,
    hashControlNdcgAt10: 0.53,
    deltaNdcgAt10: 0.31,
  },
  ja: {
    queryCount: 2,
    candidateNdcgAt10: 0.76,
    hashControlNdcgAt10: 0.48,
    deltaNdcgAt10: 0.28,
  },
  ar: {
    queryCount: 2,
    candidateNdcgAt10: 0.56,
    hashControlNdcgAt10: 0.4,
    deltaNdcgAt10: 0.16,
  },
  "en-de": {
    queryCount: 2,
    candidateNdcgAt10: 0.81,
    hashControlNdcgAt10: 0.52,
    deltaNdcgAt10: 0.29,
  },
};

/* A second unseen set where Japanese is the weakest language instead. */
const SECONDARY_SPECS: readonly PairedQuerySpec[] = [
  {
    queryId: "de-alt-1",
    language: "de",
    candidateNdcgAt10: 0.72,
    hashControlNdcgAt10: 0.56,
    candidateRecallAt10: 0.8,
    hashControlRecallAt10: 0.64,
  },
  {
    queryId: "ja-alt-1",
    language: "ja",
    candidateNdcgAt10: 0.66,
    hashControlNdcgAt10: 0.54,
    candidateRecallAt10: 0.74,
    hashControlRecallAt10: 0.62,
  },
  {
    queryId: "ar-alt-1",
    language: "ar",
    candidateNdcgAt10: 0.8,
    hashControlNdcgAt10: 0.56,
    candidateRecallAt10: 0.88,
    hashControlRecallAt10: 0.66,
  },
  {
    queryId: "en-de-alt-1",
    language: "en-de",
    candidateNdcgAt10: 0.84,
    hashControlNdcgAt10: 0.56,
    candidateRecallAt10: 0.91,
    hashControlRecallAt10: 0.67,
  },
];

const SECONDARY_EXPECTED_BY_LANGUAGE: Readonly<
  Record<string, ExpectedLanguageSummary>
> = {
  de: {
    queryCount: 1,
    candidateNdcgAt10: 0.72,
    hashControlNdcgAt10: 0.56,
    deltaNdcgAt10: 0.16,
  },
  ja: {
    queryCount: 1,
    candidateNdcgAt10: 0.66,
    hashControlNdcgAt10: 0.54,
    deltaNdcgAt10: 0.12,
  },
  ar: {
    queryCount: 1,
    candidateNdcgAt10: 0.8,
    hashControlNdcgAt10: 0.56,
    deltaNdcgAt10: 0.24,
  },
  "en-de": {
    queryCount: 1,
    candidateNdcgAt10: 0.84,
    hashControlNdcgAt10: 0.56,
    deltaNdcgAt10: 0.28,
  },
};

function expectLanguageSummary(
  scorecard: MultilingualEngineScorecard,
  language: string,
  expected: ExpectedLanguageSummary,
): void {
  const summary = scorecard.languages[language];
  expect(summary).toBeDefined();
  if (summary === undefined) return;

  expect(summary.language).toBe(language);
  expect(summary.queryCount).toBe(expected.queryCount);
  expect(summary.candidateNdcgAt10).toBeCloseTo(expected.candidateNdcgAt10, 5);
  expect(summary.hashControlNdcgAt10).toBeCloseTo(
    expected.hashControlNdcgAt10,
    5,
  );
  expect(summary.deltaNdcgAt10).toBeCloseTo(expected.deltaNdcgAt10, 5);
  expect(summary.deltaNdcgAt10).toBeCloseTo(
    summary.candidateNdcgAt10 - summary.hashControlNdcgAt10,
    5,
  );
}

describe("p79 multilingual engine eval positive control", () => {
  test("schema constant identifies the multilingual engine evaluation contract", () => {
    expect(P79_MULTILINGUAL_EVAL_SCHEMA).toBe(
      "cortex/p79-multilingual-eval@1",
    );
  });

  test("unseen engine-backed de/ja/ar/en-de rows produce a clean valid scorecard", () => {
    const rows = buildUnseenEngineRows(PRIMARY_SPECS);
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expect(scorecard.schema).toBe(P79_MULTILINGUAL_EVAL_SCHEMA);
    expect(scorecard.valid).toBe(true);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues).toEqual([]);
    expect(Object.keys(scorecard.languages).sort()).toEqual([
      ...EXPECTED_LANGUAGES,
    ]);
  });

  test("per-language candidate vs hash-control nDCG@10 and deltas are accurate", () => {
    const rows = buildUnseenEngineRows(PRIMARY_SPECS);
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    for (const language of EXPECTED_LANGUAGES) {
      expectLanguageSummary(
        scorecard,
        language,
        PRIMARY_EXPECTED_BY_LANGUAGE[language]!,
      );
      const summary = scorecard.languages[language]!;
      expect(summary.candidateNdcgAt10).toBeGreaterThan(
        summary.hashControlNdcgAt10,
      );
      expect(summary.deltaNdcgAt10).toBeGreaterThan(0);
    }
  });

  test("weakest language is the lowest-performing language in the unseen set", () => {
    const rows = buildUnseenEngineRows(PRIMARY_SPECS);
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expect(scorecard.weakestLanguage).toBe("ar");
    expect(scorecard.weakestLanguageNdcgAt10).toBeCloseTo(0.56, 5);
    expect(scorecard.weakestLanguageNdcgAt10).toBeCloseTo(
      scorecard.languages["ar"]!.candidateNdcgAt10,
      5,
    );

    for (const language of EXPECTED_LANGUAGES) {
      const summary = scorecard.languages[language]!;
      expect(summary.candidateNdcgAt10).toBeGreaterThanOrEqual(
        scorecard.weakestLanguageNdcgAt10 - 1e-9,
      );
      expect(summary.deltaNdcgAt10).toBeGreaterThanOrEqual(0.16 - 1e-9);
    }
  });

  test("overall candidate and hash-control nDCG@10 means cover every unseen row", () => {
    const rows = buildUnseenEngineRows(PRIMARY_SPECS);
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expect(scorecard.overallCandidateNdcgAt10).toBeCloseTo(0.7425, 5);
    expect(scorecard.overallHashControlNdcgAt10).toBeCloseTo(0.4825, 5);
    expect(scorecard.overallCandidateNdcgAt10).toBeGreaterThan(
      scorecard.overallHashControlNdcgAt10,
    );
    expect(scorecard.valid).toBe(true);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
  });

  test("weakest language and per-language deltas track a second unseen language mix", () => {
    const rows = buildUnseenEngineRows(SECONDARY_SPECS);
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expect(scorecard.schema).toBe(P79_MULTILINGUAL_EVAL_SCHEMA);
    expect(scorecard.valid).toBe(true);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues).toEqual([]);
    expect(Object.keys(scorecard.languages).sort()).toEqual([
      ...EXPECTED_LANGUAGES,
    ]);

    for (const language of EXPECTED_LANGUAGES) {
      expectLanguageSummary(
        scorecard,
        language,
        SECONDARY_EXPECTED_BY_LANGUAGE[language]!,
      );
    }

    expect(scorecard.weakestLanguage).toBe("ja");
    expect(scorecard.weakestLanguageNdcgAt10).toBeCloseTo(0.66, 5);
    expect(scorecard.overallCandidateNdcgAt10).toBeCloseTo(0.755, 5);
    expect(scorecard.overallHashControlNdcgAt10).toBeCloseTo(0.555, 5);
  });
});
