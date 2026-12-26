/**
 * Tests for Wave 79 multilingual engine evaluation scorecard.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_MULTILINGUAL_EVAL_SCHEMA,
  evaluateMultilingualEngineScorecard,
  type MultilingualEngineScorecard,
  type MultilingualEvalRow,
  type MultilingualLanguageSummary,
} from "../src/p79-multilingual-engine-eval.ts";

function evalRow(input: {
  queryId: string;
  language: string;
  arm: MultilingualEvalRow["arm"];
  ndcgAt10: number;
  split?: MultilingualEvalRow["split"];
  engineBacked?: boolean;
  recallAt10?: number;
}): MultilingualEvalRow {
  return {
    queryId: input.queryId,
    language: input.language,
    split: input.split ?? "unseen_eval",
    arm: input.arm,
    engineBacked: input.engineBacked ?? true,
    ndcgAt10: input.ndcgAt10,
    recallAt10: input.recallAt10 ?? input.ndcgAt10,
  };
}

function pairedRows(
  language: string,
  values: readonly { queryId: string; candidate: number; control: number }[],
  options: { split?: MultilingualEvalRow["split"]; engineBacked?: boolean } = {},
): MultilingualEvalRow[] {
  const rows: MultilingualEvalRow[] = [];
  for (const value of values) {
    rows.push(
      evalRow({
        queryId: value.queryId,
        language,
        arm: "engine_candidate",
        ndcgAt10: value.candidate,
        split: options.split,
        engineBacked: options.engineBacked,
      }),
      evalRow({
        queryId: value.queryId,
        language,
        arm: "hash_control",
        ndcgAt10: value.control,
        split: options.split,
        engineBacked: options.engineBacked,
      }),
    );
  }
  return rows;
}

describe("evaluateMultilingualEngineScorecard", () => {
  test("schema constant matches contract", () => {
    expect(P79_MULTILINGUAL_EVAL_SCHEMA).toBe(
      "cortex/p79-multilingual-eval@1",
    );
  });

  test("groups unseen engine rows by language and arm with macro overall means", () => {
    const rows: MultilingualEvalRow[] = [
      ...pairedRows("zh", [
        { queryId: "zh-q1", candidate: 0.95, control: 0.55 },
      ]),
      ...pairedRows("en", [
        { queryId: "en-q1", candidate: 0.9, control: 0.5 },
        { queryId: "en-q2", candidate: 0.8, control: 0.4 },
      ]),
      ...pairedRows("es", [
        { queryId: "es-q1", candidate: 0.7, control: 0.6 },
      ]),
    ];

    const scorecard: MultilingualEngineScorecard =
      evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.schema).toBe(P79_MULTILINGUAL_EVAL_SCHEMA);
    expect(scorecard.valid).toBe(true);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues).toEqual([]);
    expect(Object.keys(scorecard.languages)).toEqual(["en", "es", "zh"]);

    const en: MultilingualLanguageSummary = scorecard.languages.en!;
    expect(en.language).toBe("en");
    expect(en.queryCount).toBe(2);
    expect(en.candidateNdcgAt10).toBeCloseTo(0.85, 6);
    expect(en.hashControlNdcgAt10).toBeCloseTo(0.45, 6);
    expect(en.deltaNdcgAt10).toBeCloseTo(0.4, 6);

    const es = scorecard.languages.es!;
    expect(es.queryCount).toBe(1);
    expect(es.candidateNdcgAt10).toBeCloseTo(0.7, 6);
    expect(es.hashControlNdcgAt10).toBeCloseTo(0.6, 6);
    expect(es.deltaNdcgAt10).toBeCloseTo(0.1, 6);

    const zh = scorecard.languages.zh!;
    expect(zh.queryCount).toBe(1);
    expect(zh.candidateNdcgAt10).toBeCloseTo(0.95, 6);
    expect(zh.hashControlNdcgAt10).toBeCloseTo(0.55, 6);
    expect(zh.deltaNdcgAt10).toBeCloseTo(0.4, 6);

    expect(scorecard.weakestLanguage).toBe("es");
    expect(scorecard.weakestLanguageNdcgAt10).toBeCloseTo(0.7, 6);
    expect(scorecard.overallCandidateNdcgAt10).toBeCloseTo(2.5 / 3, 5);
    expect(scorecard.overallHashControlNdcgAt10).toBeCloseTo(1.6 / 3, 5);
  });

  test("is deterministic regardless of row order", () => {
    const rows: MultilingualEvalRow[] = [
      ...pairedRows("en", [
        { queryId: "en-q1", candidate: 0.8, control: 0.4 },
      ]),
      ...pairedRows("de", [
        { queryId: "de-q1", candidate: 0.6, control: 0.5 },
      ]),
      ...pairedRows("ar", [
        { queryId: "ar-q1", candidate: 0.9, control: 0.7 },
      ]),
    ];
    const forward = evaluateMultilingualEngineScorecard(rows);
    const reversed = evaluateMultilingualEngineScorecard([...rows].reverse());
    expect(reversed).toEqual(forward);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
    expect(Object.keys(forward.languages)).toEqual(["ar", "de", "en"]);
    expect(forward.weakestLanguage).toBe("de");
  });

  test("weakest language tie-breaks by language code ASC on equal candidate nDCG", () => {
    const rows: MultilingualEvalRow[] = [
      ...pairedRows("zh", [
        { queryId: "zh-q1", candidate: 0.9, control: 0.5 },
      ]),
      ...pairedRows("fr", [
        { queryId: "fr-q1", candidate: 0.8, control: 0.6 },
      ]),
      ...pairedRows("de", [
        { queryId: "de-q1", candidate: 0.8, control: 0.4 },
      ]),
    ];
    const scorecard = evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.languages.de!.candidateNdcgAt10).toBeCloseTo(0.8, 6);
    expect(scorecard.languages.fr!.candidateNdcgAt10).toBeCloseTo(0.8, 6);
    expect(scorecard.weakestLanguage).toBe("de");
    expect(scorecard.weakestLanguageNdcgAt10).toBeCloseTo(0.8, 6);
  });

  test("flags tokenizer-only rows and excludes them from language means", () => {
    const rows: MultilingualEvalRow[] = [
      ...pairedRows("en", [
        { queryId: "en-q1", candidate: 0.9, control: 0.5 },
      ]),
      evalRow({
        queryId: "en-q2",
        language: "en",
        arm: "engine_candidate",
        ndcgAt10: 0.1,
        engineBacked: false,
      }),
    ];
    const scorecard = evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(true);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues).toEqual(["tokenizer_only_rejected"]);
    // The non-engine row is excluded: candidate mean stays 0.9, q1 only.
    expect(scorecard.languages.en!.candidateNdcgAt10).toBeCloseTo(0.9, 6);
    expect(scorecard.languages.en!.queryCount).toBe(1);

    const onlyTokenizer = evaluateMultilingualEngineScorecard([
      evalRow({
        queryId: "en-q1",
        language: "en",
        arm: "engine_candidate",
        ndcgAt10: 0.9,
        engineBacked: false,
      }),
    ]);
    expect(onlyTokenizer.valid).toBe(false);
    expect(onlyTokenizer.tokenizerOnlyRejected).toBe(true);
    expect(onlyTokenizer.languages).toEqual({});
    expect(onlyTokenizer.weakestLanguage).toBeNull();
    expect(onlyTokenizer.weakestLanguageNdcgAt10).toBe(0);
    expect(onlyTokenizer.overallCandidateNdcgAt10).toBe(0);
    expect(onlyTokenizer.overallHashControlNdcgAt10).toBe(0);
  });

  test("flags contaminated splits and excludes them from language means", () => {
    const rows: MultilingualEvalRow[] = [
      ...pairedRows("en", [
        { queryId: "en-q1", candidate: 0.9, control: 0.5 },
      ]),
      ...pairedRows(
        "en",
        [{ queryId: "en-contaminated", candidate: 0.1, control: 0.1 }],
        { split: "dev_contaminated" },
      ),
      ...pairedRows("de", [
        { queryId: "de-q1", candidate: 0.7, control: 0.4 },
      ]),
    ];
    const scorecard = evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(true);
    expect(scorecard.issues).toEqual(["contaminated_language_split"]);
    expect(Object.keys(scorecard.languages)).toEqual(["de", "en"]);
    expect(scorecard.languages.en!.candidateNdcgAt10).toBeCloseTo(0.9, 6);
    expect(scorecard.languages.en!.hashControlNdcgAt10).toBeCloseTo(0.5, 6);
    expect(scorecard.languages.en!.queryCount).toBe(1);

    const allContaminated = evaluateMultilingualEngineScorecard(
      pairedRows(
        "en",
        [{ queryId: "en-q1", candidate: 0.9, control: 0.5 }],
        { split: "dev_contaminated" },
      ),
    );
    expect(allContaminated.valid).toBe(false);
    expect(allContaminated.contaminatedSplitDetected).toBe(true);
    expect(allContaminated.languages).toEqual({});
    expect(allContaminated.weakestLanguage).toBeNull();
    expect(allContaminated.issues).toEqual(["contaminated_language_split"]);
  });

  test("reports both anti-cheat issues when both defects are present", () => {
    const rows: MultilingualEvalRow[] = [
      ...pairedRows("en", [
        { queryId: "en-q1", candidate: 0.9, control: 0.5 },
      ]),
      evalRow({
        queryId: "es-q1",
        language: "es",
        arm: "engine_candidate",
        ndcgAt10: 0.6,
        engineBacked: false,
      }),
      ...pairedRows(
        "fr",
        [{ queryId: "fr-q1", candidate: 0.4, control: 0.3 }],
        { split: "dev_contaminated" },
      ),
    ];
    const scorecard = evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(true);
    expect(scorecard.contaminatedSplitDetected).toBe(true);
    expect(scorecard.issues).toEqual([
      "tokenizer_only_rejected",
      "contaminated_language_split",
    ]);
    expect(Object.keys(scorecard.languages)).toEqual(["en"]);
  });

  test("handles a missing arm as zero and allows a negative delta", () => {
    const rows: MultilingualEvalRow[] = [
      evalRow({
        queryId: "en-q1",
        language: "en",
        arm: "engine_candidate",
        ndcgAt10: 0.8,
      }),
      evalRow({
        queryId: "de-q1",
        language: "de",
        arm: "hash_control",
        ndcgAt10: 0.6,
      }),
    ];
    const scorecard = evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.valid).toBe(true);
    expect(scorecard.languages.en).toEqual({
      language: "en",
      queryCount: 1,
      candidateNdcgAt10: 0.8,
      hashControlNdcgAt10: 0,
      deltaNdcgAt10: 0.8,
    });
    expect(scorecard.languages.de).toEqual({
      language: "de",
      queryCount: 1,
      candidateNdcgAt10: 0,
      hashControlNdcgAt10: 0.6,
      deltaNdcgAt10: -0.6,
    });
    expect(scorecard.weakestLanguage).toBe("de");
    expect(scorecard.weakestLanguageNdcgAt10).toBe(0);
    expect(scorecard.overallCandidateNdcgAt10).toBeCloseTo(0.4, 6);
    expect(scorecard.overallHashControlNdcgAt10).toBeCloseTo(0.3, 6);
  });

  test("returns an invalid empty scorecard for no rows", () => {
    const scorecard = evaluateMultilingualEngineScorecard([]);
    expect(scorecard.schema).toBe(P79_MULTILINGUAL_EVAL_SCHEMA);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.languages).toEqual({});
    expect(scorecard.weakestLanguage).toBeNull();
    expect(scorecard.weakestLanguageNdcgAt10).toBe(0);
    expect(scorecard.overallCandidateNdcgAt10).toBe(0);
    expect(scorecard.overallHashControlNdcgAt10).toBe(0);
    expect(scorecard.issues).toEqual([]);
  });

  test("skips malformed rows and ignores recallAt10 in nDCG aggregation", () => {
    const rows: MultilingualEvalRow[] = [
      evalRow({
        queryId: "en-q1",
        language: "en",
        arm: "engine_candidate",
        ndcgAt10: 0.8,
        recallAt10: 0.1,
      }),
      evalRow({
        queryId: "en-q1",
        language: "en",
        arm: "hash_control",
        ndcgAt10: 0.4,
        recallAt10: 0.99,
      }),
      evalRow({
        queryId: "en-q2",
        language: "en",
        arm: "engine_candidate",
        ndcgAt10: Number.NaN,
      }),
      evalRow({
        queryId: "",
        language: "en",
        arm: "engine_candidate",
        ndcgAt10: 1,
      }),
      evalRow({
        queryId: "xx-q1",
        language: "   ",
        arm: "engine_candidate",
        ndcgAt10: 1,
      }),
    ];
    const scorecard = evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.valid).toBe(true);
    expect(Object.keys(scorecard.languages)).toEqual(["en"]);
    expect(scorecard.languages.en!.queryCount).toBe(1);
    expect(scorecard.languages.en!.candidateNdcgAt10).toBeCloseTo(0.8, 6);
    expect(scorecard.languages.en!.hashControlNdcgAt10).toBeCloseTo(0.4, 6);
    expect(scorecard.languages.en!.deltaNdcgAt10).toBeCloseTo(0.4, 6);
  });

  test("rounds aggregate means to six decimals", () => {
    const rows = pairedRows("en", [
      { queryId: "en-q1", candidate: 0.1, control: 0.2 },
      { queryId: "en-q2", candidate: 0.2, control: 0.2 },
      { queryId: "en-q3", candidate: 0.2, control: 0.2 },
    ]);
    const scorecard = evaluateMultilingualEngineScorecard(rows);
    expect(scorecard.languages.en!.candidateNdcgAt10).toBe(0.166667);
    expect(scorecard.languages.en!.hashControlNdcgAt10).toBe(0.2);
    expect(scorecard.languages.en!.deltaNdcgAt10).toBe(-0.033333);
    expect(scorecard.overallCandidateNdcgAt10).toBe(0.166667);
    expect(scorecard.overallHashControlNdcgAt10).toBe(0.2);
  });
});
