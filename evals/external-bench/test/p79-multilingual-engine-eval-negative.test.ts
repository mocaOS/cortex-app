/**
 * Independent negative/failure controls for Wave 79 multilingual engine
 * evaluation.
 *
 * Imports only the frozen contract from ../src/p79-multilingual-engine-eval.ts.
 * Proves evaluateMultilingualEngineScorecard closes the gate (valid: false) when:
 *   1. any row has engineBacked: false (tokenizerOnlyRejected: true), or
 *   2. any row has split: "dev_contaminated" (contaminatedSplitDetected: true).
 */

import { describe, expect, test } from "bun:test";

import {
  P79_MULTILINGUAL_EVAL_SCHEMA,
  evaluateMultilingualEngineScorecard,
  type MultilingualEngineScorecard,
  type MultilingualEvalRow,
} from "../src/p79-multilingual-engine-eval.ts";

const LANGUAGES = [
  "en",
  "de",
  "es",
  "fr",
  "pt",
  "zh",
  "ja",
  "ko",
  "ar",
  "hi",
  "ru",
  "code_switch",
] as const;

function makeRows(
  options: {
    engineBacked?: boolean;
    split?: MultilingualEvalRow["split"];
  } = {},
): MultilingualEvalRow[] {
  const engineBacked = options.engineBacked ?? true;
  const split = options.split ?? "unseen_eval";
  const rows: MultilingualEvalRow[] = [];

  for (const language of LANGUAGES) {
    for (let queryIndex = 0; queryIndex < 2; queryIndex += 1) {
      const queryId = `${language}:q${queryIndex + 1}`;
      rows.push(
        {
          queryId,
          language,
          split,
          arm: "hash_control",
          engineBacked,
          ndcgAt10: 0.5 + 0.02 * queryIndex,
          recallAt10: 0.7 + 0.01 * queryIndex,
        },
        {
          queryId,
          language,
          split,
          arm: "engine_candidate",
          engineBacked,
          ndcgAt10: 0.8 + 0.01 * queryIndex,
          recallAt10: 0.9 + 0.01 * queryIndex,
        },
      );
    }
  }

  return rows;
}

function patchSingleRow(
  rows: readonly MultilingualEvalRow[],
  target: {
    language: string;
    arm: MultilingualEvalRow["arm"];
    queryId: string;
  },
  patch: Partial<MultilingualEvalRow>,
): MultilingualEvalRow[] {
  let matched = 0;
  const patched = rows.map((row) => {
    if (
      row.language === target.language &&
      row.arm === target.arm &&
      row.queryId === target.queryId
    ) {
      matched += 1;
      return { ...row, ...patch };
    }
    return { ...row };
  });

  if (matched !== 1) {
    throw new Error(`expected exactly one target row, matched ${matched}`);
  }
  return patched;
}

function expectSchema(scorecard: MultilingualEngineScorecard): void {
  expect(scorecard.schema).toBe(P79_MULTILINGUAL_EVAL_SCHEMA);
  expect(scorecard.schema).toBe("cortex/p79-multilingual-eval@1");
}

describe("p79 multilingual engine-eval independent negative controls", () => {
  test("healthy unseen engine-backed control is valid and raises no negative flags", () => {
    const rows = makeRows();
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(true);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues).toEqual([]);
    expect(Object.keys(scorecard.languages).sort()).toEqual(
      [...LANGUAGES].sort(),
    );
  });

  test("rejects a single engine_candidate row with engineBacked: false", () => {
    const rows = patchSingleRow(
      makeRows(),
      { language: "ja", arm: "engine_candidate", queryId: "ja:q1" },
      { engineBacked: false },
    );
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(true);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("rejects a single hash_control row with engineBacked: false (any row)", () => {
    const rows = patchSingleRow(
      makeRows(),
      { language: "ar", arm: "hash_control", queryId: "ar:q2" },
      { engineBacked: false },
    );
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(true);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("rejects an entirely tokenizer-only suite", () => {
    const rows = makeRows({ engineBacked: false });
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(true);
    expect(scorecard.contaminatedSplitDetected).toBe(false);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("rejects a single dev_contaminated engine_candidate row", () => {
    const rows = patchSingleRow(
      makeRows(),
      { language: "code_switch", arm: "engine_candidate", queryId: "code_switch:q1" },
      { split: "dev_contaminated" },
    );
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(true);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("rejects a single dev_contaminated hash_control row (any row)", () => {
    const rows = patchSingleRow(
      makeRows(),
      { language: "fr", arm: "hash_control", queryId: "fr:q2" },
      { split: "dev_contaminated" },
    );
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(true);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("rejects an entirely dev_contaminated suite", () => {
    const rows = makeRows({ split: "dev_contaminated" });
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(false);
    expect(scorecard.contaminatedSplitDetected).toBe(true);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });

  test("both failure modes together set both flags and invalidate the scorecard", () => {
    let rows = patchSingleRow(
      makeRows(),
      { language: "en", arm: "engine_candidate", queryId: "en:q1" },
      { engineBacked: false },
    );
    rows = patchSingleRow(
      rows,
      { language: "zh", arm: "hash_control", queryId: "zh:q1" },
      { split: "dev_contaminated" },
    );
    const scorecard = evaluateMultilingualEngineScorecard(rows);

    expectSchema(scorecard);
    expect(scorecard.valid).toBe(false);
    expect(scorecard.tokenizerOnlyRejected).toBe(true);
    expect(scorecard.contaminatedSplitDetected).toBe(true);
    expect(scorecard.issues.length).toBeGreaterThan(0);
  });
});
