import { beforeAll, describe, expect, test } from "bun:test";

import { verifyBenchmarkManifest } from "../../credibility/src/manifest.ts";
import { clusterBootstrapCi95, wilsonCi95 } from "../../credibility/src/stats.ts";
import {
  LONG_MEM_EVAL_PINNED_DATASET,
  LONG_MEM_EVAL_QUESTION_TYPES,
  LONG_MEM_EVAL_VARIANTS,
  buildLongMemEvalManifest,
  computeOracleGap,
  assertNoMixedLongMemEvalSources,
  assertPinnedLongMemEvalSource,
  parseLongMemEvalDate,
  parseLongMemEvalDataset,
  prepareLongMemEvalDataset,
  runLongMemEval,
  type AnswerJudge,
  type AnswerReader,
  type LongMemEvalRunResult,
} from "../src/longmemeval.ts";
import {
  LOCOMO_CATEGORIES,
  LOCOMO_LICENSE,
  LOCOMO_NONCOMMERCIAL_NOTICE,
  LOCOMO_SPLIT_WARNING,
  buildLocomoManifest,
  normalizeLocomoCategory,
  parseLocomoDataset,
  prepareLocomoDataset,
  runLocomo,
  scoreLocomoAdversarial,
  stemToken,
  stemmedTokenF1,
  type LocomoReader,
  type LocomoRunResult,
} from "../src/locomo.ts";

/* ================================================================== LongMemEval fixtures */

interface FixtureSession {
  id: string;
  date: string;
  turns: Array<{ role: "user" | "assistant"; content: string; has_answer?: boolean }>;
}

interface FixtureItem {
  question_id: string;
  question_type: string;
  question: string;
  answer: string;
  question_date: string;
  sessions: FixtureSession[];
  answer_session_ids?: string[];
}

function fixtureItem(item: FixtureItem): Record<string, unknown> {
  return {
    question_id: item.question_id,
    question_type: item.question_type,
    question: item.question,
    answer: item.answer,
    question_date: item.question_date,
    haystack_dates: item.sessions.map((session) => session.date),
    haystack_session_ids: item.sessions.map((session) => session.id),
    haystack_sessions: item.sessions.map((session) => session.turns),
    answer_session_ids: item.answer_session_ids ?? [],
  };
}

function makeLongMemEvalFixture(): Record<string, unknown>[] {
  const items: FixtureItem[] = [
    {
      question_id: "q-single-user",
      question_type: "single-session-user",
      question: "What tea does Alice drink every morning?",
      answer: "green tea",
      question_date: "2023/05/21 (Sun) 09:00",
      sessions: [
        {
          id: "s-user-gold",
          date: "2023/05/20 (Sat) 02:21",
          turns: [
            { role: "user", content: "Alice drinks green tea every morning before work.", has_answer: true },
            { role: "assistant", content: "Noted that Alice prefers green tea." },
          ],
        },
        {
          id: "s-user-distractor",
          date: "2023/05/19 (Fri) 11:05",
          turns: [{ role: "user", content: "Bob drinks black coffee on the train.", has_answer: false }],
        },
      ],
      answer_session_ids: ["s-user-gold"],
    },
    {
      question_id: "q-single-assistant",
      question_type: "single-session-assistant",
      question: "What did the assistant recommend for back pain?",
      answer: "stretching",
      question_date: "2023/06/02 (Fri) 09:00",
      sessions: [
        {
          id: "s-assistant-gold",
          date: "2023/06/01 (Thu) 10:00",
          turns: [
            { role: "user", content: "My lower back hurts after cycling." },
            { role: "assistant", content: "Try gentle stretching every morning for back pain.", has_answer: true },
          ],
        },
        {
          id: "s-assistant-distractor",
          date: "2023/05/30 (Tue) 14:00",
          turns: [{ role: "assistant", content: "Drink more water and sleep early." }],
        },
      ],
      answer_session_ids: ["s-assistant-gold"],
    },
    {
      question_id: "q-single-preference",
      question_type: "single-session-preference",
      question: "Which seat does Alice prefer when flying?",
      answer: "window seat",
      question_date: "2023/07/05 (Wed) 09:00",
      sessions: [
        {
          id: "s-pref-gold",
          date: "2023/07/04 (Tue) 08:15",
          turns: [
            { role: "user", content: "I always book a window seat on flights because I like the view.", has_answer: true },
          ],
        },
        {
          id: "s-pref-distractor",
          date: "2023/07/03 (Mon) 16:00",
          turns: [{ role: "user", content: "Aisle seats make it easier to stretch my legs." }],
        },
      ],
      answer_session_ids: ["s-pref-gold"],
    },
    {
      question_id: "q-temporal",
      question_type: "temporal-reasoning",
      question: "How long after starting the pottery class did Alice finish her first bowl?",
      answer: "two weeks",
      question_date: "2023/08/20 (Sun) 12:00",
      sessions: [
        {
          id: "s-temporal-gold",
          date: "2023/08/10 (Thu) 18:30",
          turns: [
            { role: "user", content: "I started pottery last Monday and finished my first bowl after two weeks.", has_answer: true },
          ],
        },
        {
          id: "s-temporal-distractor",
          date: "2023/08/12 (Sat) 09:00",
          turns: [{ role: "user", content: "Pottery glaze takes twenty minutes to dry." }],
        },
      ],
      answer_session_ids: ["s-temporal-gold"],
    },
    {
      question_id: "q-knowledge-update",
      question_type: "knowledge-update",
      question: "What is Alice's current phone?",
      answer: "Pixel 8",
      question_date: "2023/09/10 (Sun) 12:00",
      sessions: [
        {
          id: "s-update-old",
          date: "2023/03/01 (Wed) 09:00",
          turns: [{ role: "user", content: "My old phone is an iPhone 11." }],
        },
        {
          id: "s-update-gold",
          date: "2023/09/01 (Fri) 09:00",
          turns: [{ role: "user", content: "I upgraded to a Pixel 8 last night, my current phone.", has_answer: true }],
        },
      ],
      answer_session_ids: ["s-update-gold"],
    },
    {
      question_id: "q-multi-1",
      question_type: "multi-session",
      question: "Where did Alice and Bob travel first in Portugal?",
      answer: "Lisbon",
      question_date: "2023/10/10 (Tue) 12:00",
      sessions: [
        {
          id: "s-multi1-gold",
          date: "2023/10/01 (Sun) 08:00",
          turns: [{ role: "user", content: "Our first stop in Portugal was Lisbon.", has_answer: true }],
        },
        {
          id: "s-multi1-distractor",
          date: "2023/10/02 (Mon) 08:00",
          turns: [{ role: "assistant", content: "Trains to Sintra leave every hour." }],
        },
      ],
      answer_session_ids: ["s-multi1-gold"],
    },
    {
      question_id: "q-multi-2",
      question_type: "multi-session",
      question: "Where did Alice and Bob go after Lisbon?",
      answer: "Porto",
      question_date: "2023/10/11 (Wed) 12:00",
      sessions: [
        {
          id: "s-multi2-gold",
          date: "2023/10/05 (Thu) 08:00",
          turns: [{ role: "user", content: "From Lisbon we took the train to Porto.", has_answer: true }],
        },
        {
          id: "s-multi2-distractor",
          date: "2023/10/06 (Fri) 08:00",
          turns: [{ role: "assistant", content: "Port wine cellars are popular in Gaia." }],
        },
      ],
      answer_session_ids: ["s-multi2-gold"],
    },
    {
      question_id: "q-abs-1_abs",
      question_type: "single-session-user",
      question: "What is the name of Alice's pet iguana?",
      answer: "Not mentioned",
      question_date: "2023/11/01 (Wed) 12:00",
      sessions: [
        {
          id: "s-abs-1",
          date: "2023/11/01 (Wed) 08:00",
          turns: [{ role: "user", content: "My cat sleeps near the radiator all afternoon." }],
        },
      ],
      answer_session_ids: [],
    },
    {
      question_id: "q-abs-2_abs",
      question_type: "multi-session",
      question: "Which country did Alice visit in 2019?",
      answer: "Not mentioned",
      question_date: "2023/11/02 (Thu) 12:00",
      sessions: [
        {
          id: "s-abs-2",
          date: "2023/11/02 (Thu) 08:00",
          turns: [{ role: "user", content: "The kitchen kettle broke yesterday." }],
        },
      ],
      answer_session_ids: [],
    },
  ];
  return items.map(fixtureItem);
}

const GOLD_ANSWERS: Record<string, string> = {
  "q-single-user": "green tea",
  "q-single-assistant": "stretching",
  "q-single-preference": "window seat",
  "q-temporal": "two weeks",
  "q-knowledge-update": "Pixel 8",
  "q-multi-1": "Lisbon",
  "q-multi-2": "Porto",
};

function makeMockReader(): AnswerReader {
  return {
    id: "mock-fixed-reader-v1",
    read(request) {
      if (request.isAbstention) {
        return { answer: "Not mentioned in the sessions.", abstain: true };
      }
      if (request.questionId === "q-multi-1") {
        return { answer: "wrong city" };
      }
      return { answer: GOLD_ANSWERS[request.questionId] ?? "unknown" };
    },
  };
}

function makeMockJudge(): AnswerJudge {
  return {
    id: "mock-pinned-judge-v1",
    judge(request) {
      if (request.isAbstention) {
        return { correct: request.readerAbstained === true };
      }
      return { correct: request.predictedAnswer === (GOLD_ANSWERS[request.questionId] ?? "") };
    },
  };
}

/* ================================================================== LongMemEval tests */

let lmeFixture: Record<string, unknown>[];
let lmeSResult: LongMemEvalRunResult;
let lmeRetrievalOnly: LongMemEvalRunResult;
let lmeOracleResult: LongMemEvalRunResult;

beforeAll(async () => {
  lmeFixture = makeLongMemEvalFixture();
  lmeSResult = await runLongMemEval(lmeFixture, {
    variant: "S",
    seed: 42,
    resamples: 2000,
    reader: makeMockReader(),
    judge: makeMockJudge(),
    executedAt: "2026-12-17T12:00:00.000Z",
  });
  lmeRetrievalOnly = await runLongMemEval(lmeFixture, {
    variant: "S",
    seed: 42,
    resamples: 2000,
    executedAt: "2026-12-17T12:00:00.000Z",
  });
  lmeOracleResult = await runLongMemEval(lmeFixture, {
    variant: "ORACLE",
    seed: 42,
    resamples: 2000,
    reader: makeMockReader(),
    judge: makeMockJudge(),
    executedAt: "2026-12-17T12:00:00.000Z",
  });
}, 120_000);

describe("LongMemEval dataset pinning and treating", () => {
  test("pins cleaned 2025 release and refuses original / mixed / wrong-variant files", () => {
    expect(LONG_MEM_EVAL_PINNED_DATASET).toBe("xiaowu0162/longmemeval-cleaned");
    expect(LONG_MEM_EVAL_VARIANTS.S.diagnosticUpperBoundOnly).toBe(false);
    expect(LONG_MEM_EVAL_VARIANTS.M.diagnosticUpperBoundOnly).toBe(false);
    expect(LONG_MEM_EVAL_VARIANTS.ORACLE.diagnosticUpperBoundOnly).toBe(true);
    expect(LONG_MEM_EVAL_VARIANTS.S.officialTotal).toBe(500);
    expect(LONG_MEM_EVAL_VARIANTS.S.officialAnswerable).toBe(470);
    expect(LONG_MEM_EVAL_VARIANTS.S.officialAbstention).toBe(30);

    expect(() => assertPinnedLongMemEvalSource("S", "longmemeval_s.json")).toThrow(/original|cleaned/iu);
    expect(() => assertPinnedLongMemEvalSource("M", "longmemeval_m.json")).toThrow(/original|cleaned/iu);
    expect(() => assertPinnedLongMemEvalSource("S", "longmemeval_m_cleaned.json")).toThrow(/requires/iu);
    expect(() => assertNoMixedLongMemEvalSources(["longmemeval_s_cleaned.json", "longmemeval_s.json"])).toThrow(/mix/iu);
    expect(() => assertPinnedLongMemEvalSource("S", "longmemeval_s_cleaned.json")).not.toThrow();
    expect(() => assertPinnedLongMemEvalSource("M", "longmemeval_m_cleaned.json")).not.toThrow();
    expect(() => assertPinnedLongMemEvalSource("ORACLE", "longmemeval_oracle.json")).not.toThrow();
    expect(() => parseLongMemEvalDataset(lmeFixture, { variant: "ORACLE", sourceFile: "longmemeval_s_cleaned.json" })).toThrow(/requires/iu);
    expect(() => prepareLongMemEvalDataset({ dataset: "longmemeval_original", items: lmeFixture }, { variant: "S" })).toThrow(/original|cleaned/iu);
  });

  test("strips has_answer and answer_session_ids, preserves validAt from haystack_dates", () => {
    const prepared = prepareLongMemEvalDataset(lmeFixture, { variant: "S" });
    expect(prepared.answerableCount).toBe(7);
    expect(prepared.abstentionCount).toBe(2);
    expect(prepared.totalQuestions).toBe(9);
    expect(prepared.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(prepared.splitHash).toMatch(/^[0-9a-f]{64}$/u);

    const first = prepared.items.find((item) => item.questionId === "q-single-user");
    expect(first).toBeDefined();
    const firstSession = first?.sessions.find((session) => session.sessionId === "s-user-gold");
    expect(firstSession).toBeDefined();
    expect(parseLongMemEvalDate("2023/05/20 (Sat) 02:21")).toBe(Date.UTC(2023, 4, 20, 2, 21));
    expect(firstSession?.validAt).toBe(Date.UTC(2023, 4, 20, 2, 21));
    expect(Object.keys(firstSession?.metadata ?? {}).sort()).toEqual([
      "dateStr",
      "itemId",
      "sessionId",
      "sessionIndex",
    ]);
    for (const session of first?.sessions ?? []) {
      const serializedMetadata = JSON.stringify(session.metadata);
      expect(serializedMetadata.includes("has_answer")).toBe(false);
      expect(serializedMetadata.includes("answer_session_ids")).toBe(false);
      expect(session.content.includes("has_answer")).toBe(false);
      expect(session.content.includes("answer_session_ids")).toBe(false);
    }
    const absItem = prepared.items.find((item) => item.questionId === "q-abs-1_abs");
    expect(absItem?.isAbstention).toBe(true);
    expect(absItem?.goldSessionIds).toEqual([]);
    expect(absItem?.questionType).toBe("abstention");
  });
});

describe("LongMemEval protocol separation and metrics", () => {
  test("excludes _abs from retrieval denominators and reports per-category + macro/micro with CIs", () => {
    const res = lmeSResult;
    expect(res.variant).toBe("S");
    expect(res.diagnosticUpperBoundOnly).toBe(false);
    expect(res.dataset.totalQuestions).toBe(9);
    expect(res.dataset.answerableQuestions).toBe(7);
    expect(res.dataset.abstentionQuestions).toBe(2);
    expect(res.retrieval.n).toBe(7);
    expect(res.retrieval.sessionRecallAt5.n).toBe(7);
    expect(res.retrieval.sessionRecallAt10.n).toBe(7);
    expect(res.retrieval.ndcgAt10.n).toBe(7);
    expect(res.retrieval.turnHitAt5.n).toBe(7);
    expect(res.retrieval.sessionRecallAt5.seed).toBe(42);
    expect(res.retrieval.sessionRecallAt5.resamples).toBe(2000);
    expect(res.retrieval.sessionRecallAt5.ci95[0]).toBeLessThanOrEqual(res.retrieval.sessionRecallAt5.ci95[1]);

    expect(Object.keys(res.retrieval.perCategory).sort()).toEqual([...LONG_MEM_EVAL_QUESTION_TYPES].sort());
    for (const type of LONG_MEM_EVAL_QUESTION_TYPES) {
      const category = res.retrieval.perCategory[type];
      expect(category).toBeDefined();
      expect(category?.n).toBe(type === "multi-session" ? 2 : 1);
      expect(category?.sessionRecallAt5.n).toBe(type === "multi-session" ? 2 : 1);
    }
    const multi = res.retrieval.perCategory["multi-session"];
    expect(multi?.n).toBe(2);
    const expectedMacro =
      LONG_MEM_EVAL_QUESTION_TYPES.reduce(
        (sum, type) => sum + (res.retrieval.perCategory[type]?.sessionRecallAt5.mean ?? 0),
        0,
      ) / LONG_MEM_EVAL_QUESTION_TYPES.length;
    expect(res.retrieval.macro.sessionRecallAt5).toBeCloseTo(expectedMacro, 5);
    expect(res.retrieval.macro.categoryCount).toBe(6);
    expect(res.retrieval.micro.sessionRecallAt5).toBeCloseTo(res.retrieval.sessionRecallAt5.mean, 6);

    for (const item of res.items.filter((entry) => entry.isAbstention)) {
      expect(item.split).toBe("abstention");
      expect(item.sessionRecallAt5).toBeUndefined();
      expect(item.sessionRecallAt10).toBeUndefined();
      expect(item.ndcgAt10).toBeUndefined();
      expect(item.turnHitAt5).toBeUndefined();
    }
    const answerableItems = res.items.filter((entry) => entry.split === "answerable");
    expect(answerableItems).toHaveLength(7);
    expect(answerableItems.every((entry) => typeof entry.sessionRecallAt5 === "number")).toBe(true);
  });

  test("reports fixed-reader QA micro/macro and Wilson abstention CIs", () => {
    const res = lmeSResult;
    expect(res.readerModel).toBe("mock-fixed-reader-v1");
    expect(res.judgeModel).toBe("mock-pinned-judge-v1");
    expect(res.qa).not.toBeNull();
    const qa = res.qa;
    if (qa === null) throw new Error("missing qa");
    expect(qa.n).toBe(7);
    expect(qa.accuracy.seed).toBe(42);
    expect(qa.accuracy.resamples).toBe(2000);
    // Six answerable questions answered correctly; q-multi-1 is wrong.
    expect(qa.accuracy.mean).toBeCloseTo(6 / 7, 5);
    expect(qa.perCategory["multi-session"]?.n).toBe(2);
    expect(qa.perCategory["multi-session"]?.accuracy.mean).toBeCloseTo(0.5, 5);
    expect(qa.perCategory["temporal-reasoning"]?.accuracy.mean).toBeCloseTo(1, 5);
    expect(qa.macroCategoryCount).toBe(6);
    const expectedMacro = (5 * 1 + 0.5) / 6;
    expect(qa.macroAccuracy).toBeCloseTo(expectedMacro, 5);
    expect(qa.macroAccuracy).not.toBeCloseTo(qa.accuracy.mean, 4);

    expect(res.abstention.n).toBe(2);
    expect(res.abstention.strictRate).toBeCloseTo(res.abstention.strictCorrect / 2, 6);
    expect(res.abstention.strictCi95).toEqual(wilsonCi95(res.abstention.strictCorrect, 2));
    expect(res.abstention.judgedN).toBe(2);
    expect(res.abstention.judgedCorrect).toBe(2);
    expect(res.abstention.judgedAccuracy).toBe(1);
    expect(res.abstention.judgedCi95).toEqual(wilsonCi95(2, 2));
    expect(res.abstention.lowSampleWarning).toBe(true);

    expect(res.diagnostics.goldLabelLeakFree).toBe(true);
    expect(res.diagnostics.validAtPreserved).toBe(true);
    expect(res.diagnostics.ingestedEvidence).toBe(
      prepareLongMemEvalDataset(lmeFixture, { variant: "S" }).totalSessions,
    );
  });

  test("retrieval-only mode omits QA accuracy and still measures retrieval + strict abstention", () => {
    const res = lmeRetrievalOnly;
    expect(res.retrievalOnly).toBe(true);
    expect(res.readerModel).toBe("retrieval-only");
    expect(res.judgeModel).toBe("retrieval-only");
    expect(res.qa).toBeNull();
    expect(res.retrieval.n).toBe(7);
    expect(res.abstention.n).toBe(2);
    expect(res.abstention.judgedN).toBe(0);
    expect(res.abstention.judgedAccuracy).toBeNull();
    expect(res.abstention.strictCi95).toEqual(wilsonCi95(res.abstention.strictCorrect, 2));
    expect(res.diagnostics.goldLabelLeakFree).toBe(true);
    expect(res.diagnostics.validAtPreserved).toBe(true);
  });

  test("tracks oracle-vs-S gap as diagnostic only, never conflating oracle with S/M", () => {
    expect(lmeOracleResult.variant).toBe("ORACLE");
    expect(lmeOracleResult.diagnosticUpperBoundOnly).toBe(true);
    expect(lmeOracleResult.caveats.join(" ")).toMatch(/diagnostic upper bound ONLY/iu);
    const gap = computeOracleGap(lmeOracleResult, lmeSResult);
    expect(gap.diagnosticOnly).toBe(true);
    expect(gap.oracleVariant).toBe("ORACLE");
    expect(gap.baselineVariant).toBe("S");
    expect(gap.answerableN).toBe(7);
    for (const value of [
      gap.metrics.sessionRecallAt5,
      gap.metrics.sessionRecallAt10,
      gap.metrics.ndcgAt10,
      gap.metrics.turnHitAt5,
    ]) {
      expect(Number.isFinite(value.oracle)).toBe(true);
      expect(Number.isFinite(value.baseline)).toBe(true);
      expect(value.gap).toBeCloseTo(value.oracle - value.baseline, 5);
    }
    expect(gap.metrics.qaAccuracy).not.toBeNull();
    expect(() => computeOracleGap(lmeSResult, lmeOracleResult)).toThrow(/ORACLE/iu);
  });

  test("emits a verified cortex/benchmark-manifest@1", () => {
    const { manifest, verification } = buildLongMemEvalManifest(lmeSResult, {
      gitCommit: "a".repeat(40),
      gitDirty: false,
      cortexVersion: "2.1.3",
      executedAt: "2026-12-17T12:00:00.000Z",
      environment: { runtime: "bun test", os: "linux", arch: "x64", cpuCount: 4, totalMemoryMb: 8192 },
    });
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(verification.canonicalEligible).toBe(true);
    expect(manifest.schema).toBe("cortex/benchmark-manifest@1");
    expect(manifest.datasets).toHaveLength(1);
    expect(manifest.datasets[0]?.id).toBe("longmemeval_s_full");
    expect(manifest.datasets[0]?.license).toBe("MIT");
    expect(manifest.flags.datasetPinned).toBe(LONG_MEM_EVAL_PINNED_DATASET);
    expect(manifest.flags.abstentionSeparated).toBe(true);
    expect(manifest.flags.retrievalDenominatorExcludesAbs).toBe(true);
    expect(manifest.flags.diagnosticUpperBoundOnly).toBe(false);
    expect(manifest.flags.goldLabelsStripped).toBe(true);
    expect(manifest.flags.validAtFromHaystackDates).toBe(true);
    expect(manifest.suites.some((suite) => suite.id.endsWith("session_recall@5"))).toBe(true);
    expect(manifest.suites.some((suite) => suite.id.endsWith("abstention_strict_rate"))).toBe(true);
    expect(manifest.suites.some((suite) => suite.id.endsWith("abstention_accuracy"))).toBe(true);
    expect(manifest.suites.some((suite) => suite.id.endsWith("qa_accuracy"))).toBe(true);
    expect(verifyBenchmarkManifest(manifest).ok).toBe(true);

    const oracleManifest = buildLongMemEvalManifest(lmeOracleResult, {
      gitCommit: "a".repeat(40),
      executedAt: "2026-12-17T12:00:00.000Z",
      environment: { runtime: "bun test", os: "linux", arch: "x64", cpuCount: 4, totalMemoryMb: 8192 },
    });
    expect(oracleManifest.verification.ok).toBe(true);
    expect(oracleManifest.manifest.datasets[0]?.id).toBe("longmemeval_oracle_diagnostic");
    expect(oracleManifest.manifest.flags.diagnosticUpperBoundOnly).toBe(true);
    expect(oracleManifest.manifest.suites.map((suite) => suite.id).join(" ")).toMatch(/longmemeval_oracle\./u);
  });
});

/* ================================================================== LoCoMo fixtures */

const LOCOMO_GOLD_BY_QUESTION: Record<string, string> = {
  "What does Alice like to drink every afternoon?": "tea with lemon",
  "Where did Bob meet Alice?": "tea shop near the station",
  "When did Carol move to Berlin?": "2021",
  "What hobby does Dave enjoy on Sundays?": "chess",
  "Which museum did Eve visit on Monday?": "Not mentioned",
  "What did Eve paint last week?": "blue vase",
};

function makeLocomoFixture(): Record<string, unknown>[] {
  return [
    {
      sample_id: "conv-alpha",
      conversation: {
        speaker_a: "Alice",
        speaker_b: "Bob",
        session_1_date_time: "1:56 pm on 8 May, 2023",
        session_1: [
          { speaker: "Alice", dia_id: "D1:1", text: "Alice likes tea with lemon every afternoon." },
          { speaker: "Bob", dia_id: "D1:2", text: "Bob met Alice at the tea shop near the station." },
        ],
        session_2_date_time: "9:10 am on 9 May, 2023",
        session_2: [
          { speaker: "Alice", dia_id: "D2:1", text: "Yesterday Bob went to the museum with his sister." },
        ],
      },
      qa: [
        {
          question: "What does Alice like to drink every afternoon?",
          answer: "tea with lemon",
          evidence: ["D1:1"],
          category: 4,
        },
        {
          question: "Where did Bob meet Alice?",
          answer: "tea shop near the station",
          evidence: ["D1:2", "D1:1"],
          category: 1,
        },
      ],
    },
    {
      sample_id: "conv-beta",
      conversation: {
        speaker_a: "Carol",
        speaker_b: "Dave",
        session_1_date_time: "10:00 am on 10 May, 2023",
        session_1: [
          { speaker: "Carol", dia_id: "D1:1", text: "Carol moved to Berlin in 2021." },
          { speaker: "Dave", dia_id: "D1:2", text: "Dave plays chess every Sunday and enjoys classical music." },
        ],
      },
      qa: [
        {
          question: "When did Carol move to Berlin?",
          answer: "2021",
          evidence: ["D1:1"],
          category: 2,
        },
        {
          question: "What hobby does Dave enjoy on Sundays?",
          answer: "chess",
          evidence: ["D1:2"],
          category: 3,
        },
      ],
    },
    {
      sample_id: "conv-gamma",
      conversation: {
        speaker_a: "Eve",
        speaker_b: "Frank",
        session_1_date_time: "3:30 pm on 11 May, 2023",
        session_1: [
          { speaker: "Eve", dia_id: "D1:1", text: "Eve painted a blue vase last week." },
          { speaker: "Frank", dia_id: "D1:2", text: "Frank cooked pasta for dinner." },
        ],
      },
      qa: [
        {
          question: "Which museum did Eve visit on Monday?",
          answer: "Not mentioned",
          adversarial_answer: "the Louvre",
          evidence: ["D1:1"],
          category: 5,
        },
        {
          // Deliberately no `evidence` key: must stay unannotated, never inferred.
          question: "What did Eve paint last week?",
          answer: "blue vase",
          category: 4,
        },
      ],
    },
  ];
}

function makeMockLocomoReader(): LocomoReader {
  return {
    id: "mock-locomo-reader-v1",
    read(request) {
      if (request.question === "What does Alice like to drink every afternoon?") {
        return "tea with lemon and honey";
      }
      if (request.category === "adversarial") {
        return "Not mentioned in the conversation.";
      }
      return LOCOMO_GOLD_BY_QUESTION[request.question] ?? "unknown";
    },
  };
}

let locomoFixture: Record<string, unknown>[];
let locomoResult: LocomoRunResult;

beforeAll(async () => {
  locomoFixture = makeLocomoFixture();
  locomoResult = await runLocomo(locomoFixture, {
    seed: 42,
    resamples: 2000,
    reader: makeMockLocomoReader(),
    executedAt: "2026-12-17T12:00:00.000Z",
  });
}, 120_000);

describe("LoCoMo stemmed F1, adversarial scoring and parsing", () => {
  test("deterministic stemmer and stemmed-token F1 behave as specified", () => {
    expect(stemToken("running")).toBe("run");
    expect(stemToken("runs")).toBe("run");
    expect(stemToken("cats")).toBe("cat");
    expect(stemmedTokenF1("The cats running", "cat runs")).toBe(1);
    expect(stemmedTokenF1("alice drinks tea", "alice likes tea")).toBeCloseTo(2 / 3, 5);
    expect(stemmedTokenF1("", "something")).toBe(0);
    expect(stemmedTokenF1("  ", "  ")).toBe(1);
  });

  test("keyword-based adversarial scoring rewards abstention and rejects the distractor", () => {
    const abstain = scoreLocomoAdversarial("Not mentioned in the conversation.", {
      answer: "Not mentioned",
      adversarialAnswer: "the Louvre",
    });
    expect(abstain.score).toBe(1);
    expect(abstain.abstained).toBe(true);
    expect(abstain.fellForAdversarial).toBe(false);

    const fell = scoreLocomoAdversarial("The Louvre", {
      answer: "Not mentioned",
      adversarialAnswer: "the Louvre",
    });
    expect(fell.score).toBe(0);
    expect(fell.abstained).toBe(false);
    expect(fell.fellForAdversarial).toBe(true);
  });

  test("parses numeric/string categories, turns and preserves missing evidence as unannotated", () => {
    expect(normalizeLocomoCategory(1)).toBe("multi-hop");
    expect(normalizeLocomoCategory(2)).toBe("temporal");
    expect(normalizeLocomoCategory(3)).toBe("open-domain");
    expect(normalizeLocomoCategory(4)).toBe("single-hop");
    expect(normalizeLocomoCategory(5)).toBe("adversarial");
    expect(normalizeLocomoCategory("single_hop")).toBe("single-hop");
    expect(() => normalizeLocomoCategory("unsupported-category")).toThrow(/unsupported/iu);

    const conversations = parseLocomoDataset(locomoFixture);
    expect(conversations).toHaveLength(3);
    expect(conversations.map((conversation) => conversation.conversationId)).toEqual([
      "conv-alpha",
      "conv-beta",
      "conv-gamma",
    ]);
    const alpha = conversations[0];
    expect(alpha?.turns).toHaveLength(3);
    expect(alpha?.turns[0]?.diaId).toBe("D1:1");
    expect(alpha?.turns[0]?.validAt).toBe(Date.UTC(2023, 4, 8, 13, 56));
    const gammaUnannotated = conversations[2]?.qa.find((qa) => qa.question === "What did Eve paint last week?");
    expect(gammaUnannotated?.evidence).toEqual([]);

    const prepared = prepareLocomoDataset(locomoFixture);
    expect(prepared.nConversations).toBe(3);
    expect(prepared.nTurns).toBe(7);
    expect(prepared.nQa).toBe(6);
    expect(prepared.nAnnotatedEvidence).toBe(5);
    expect(prepared.nUnannotatedEvidence).toBe(1);
    expect(prepared.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(prepared.splitHash).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("LoCoMo metrics, cluster bootstrap and caveats", () => {
  test("evaluates all five categories with micro overall + macro per-category and low-sample flags", () => {
    const res = locomoResult;
    expect(res.readerModel).toBe("mock-locomo-reader-v1");
    expect(res.qa.n).toBe(6);
    expect(Object.keys(res.qa.perCategory).sort()).toEqual([...LOCOMO_CATEGORIES].sort());
    expect(res.qa.perCategory["single-hop"].n).toBe(2);
    expect(res.qa.perCategory["multi-hop"].n).toBe(1);
    expect(res.qa.perCategory["temporal"].n).toBe(1);
    expect(res.qa.perCategory["open-domain"].n).toBe(1);
    expect(res.qa.perCategory["adversarial"].n).toBe(1);

    // alpha single-hop = 0.75 ("tea with lemon and honey" vs "tea with lemon"), everything else perfect.
    const expectedMicro = (0.75 + 5) / 6;
    const expectedSingleHop = (0.75 + 1) / 2;
    const expectedMacro = (expectedSingleHop + 1 + 1 + 1 + 1) / 5;
    expect(res.qa.micro).toBeCloseTo(expectedMicro, 5);
    expect(res.qa.perCategory["single-hop"].mean).toBeCloseTo(expectedSingleHop, 5);
    expect(res.qa.macro).toBeCloseTo(expectedMacro, 5);
    expect(res.qa.micro).not.toBeCloseTo(res.qa.macro, 4);
    for (const category of LOCOMO_CATEGORIES) {
      expect(res.qa.perCategory[category].lowSampleWarning).toBe(true);
      expect(res.qa.perCategory[category].lowClusterWarning).toBe(true);
    }
    expect(res.qa.adversarial.n).toBe(1);
    expect(res.qa.adversarial.correct).toBe(1);
    expect(res.qa.adversarial.fellForAdversarial).toBe(0);
    expect(res.qa.adversarial.ci95).toEqual(wilsonCi95(1, 1));
  });

  test("computes cluster-aware bootstrap CIs resampling by conversation_id", () => {
    const res = locomoResult;
    expect(res.qa.clusterUnit).toBe("conversation_id");
    expect(res.qa.cluster).not.toBeNull();
    expect(res.qa.nClusters).toBe(3);
    expect(res.qa.ci95[0]).toBeLessThanOrEqual(res.qa.ci95[1]);
    expect(res.qa.ci95[0]).toBeGreaterThanOrEqual(0);
    expect(res.qa.ci95[1]).toBeLessThanOrEqual(1);
    expect(res.qa.lowClusterWarning).toBe(true);

    const expected = clusterBootstrapCi95(
      res.items.map((item) => ({ cluster: item.conversationId, value: item.score })),
      { seed: 42, resamples: 2000 },
    );
    expect(res.qa.cluster?.ci95).toEqual(expected.ci95);
    expect(res.qa.cluster?.nClusters).toBe(expected.nClusters);
    expect(res.qa.cluster?.mean).toBeCloseTo(res.qa.micro, 6);
    expect(res.qa.perCategory["single-hop"].nClusters).toBe(2);
    expect(res.qa.perCategory["multi-hop"].nClusters).toBe(1);
  });

  test("evidence-ID recall is computed ONLY on annotated evidence rows", () => {
    const res = locomoResult;
    const ev = res.qa.evidenceRecall;
    expect(ev.annotatedCount).toBe(5);
    expect(ev.unannotatedCount).toBe(1);
    expect(ev.note).toMatch(/ONLY on rows with non-empty annotated/iu);
    const annotatedItems = res.items.filter((item) => item.evidenceAnnotated);
    const unannotatedItems = res.items.filter((item) => !item.evidenceAnnotated);
    expect(annotatedItems).toHaveLength(5);
    expect(unannotatedItems).toHaveLength(1);
    expect(unannotatedItems[0]?.evidenceRecallAt5).toBeNull();
    expect(unannotatedItems[0]?.evidenceRecallAt10).toBeNull();
    expect(annotatedItems.every((item) => typeof item.evidenceRecallAt5 === "number")).toBe(true);

    const expectedAt5 =
      annotatedItems.reduce((sum, item) => sum + (item.evidenceRecallAt5 ?? 0), 0) / annotatedItems.length;
    expect(ev.recallAt5).toBeCloseTo(expectedAt5, 5);
    expect(ev.ci95At5?.[0]).toBeLessThanOrEqual(ev.ci95At5?.[1] ?? 0);
    const categoryAnnotatedCounts = LOCOMO_CATEGORIES.map((category) => ev.perCategory[category].n);
    expect(categoryAnnotatedCounts.reduce((sum, count) => sum + count, 0)).toBe(5);
    expect(ev.perCategory["single-hop"].n).toBe(1);
    expect(ev.perCategory["multi-hop"].n).toBe(1);
    expect(ev.lowSampleWarning).toBe(true);
    expect(ev.lowClusterWarning).toBe(true);
  });

  test("carries CC BY-NC 4.0 non-commercial notice and no-split contamination warning", () => {
    const res = locomoResult;
    expect(LOCOMO_LICENSE).toBe("CC BY-NC 4.0");
    expect(LOCOMO_NONCOMMERCIAL_NOTICE).toMatch(/CC BY-NC 4\.0/u);
    expect(LOCOMO_NONCOMMERCIAL_NOTICE).toMatch(/non-commercial/iu);
    expect(LOCOMO_SPLIT_WARNING).toMatch(/no official train\/dev\/test split/iu);
    expect(res.license).toBe("CC BY-NC 4.0");
    expect(res.nonCommercial).toBe(true);
    const caveats = res.caveats.join("\n");
    expect(caveats).toMatch(/CC BY-NC 4\.0/u);
    expect(caveats).toMatch(/non-commercial/iu);
    expect(caveats).toMatch(/no official train\/dev\/test split/iu);
    expect(caveats).toMatch(/cluster-aware bootstrap/iu);
  });

  test("emits a verified cortex/benchmark-manifest@1 with non-commercial flags and cluster bootstrap metadata", () => {
    const { manifest, verification } = buildLocomoManifest(locomoResult, {
      gitCommit: "b".repeat(40),
      gitDirty: false,
      cortexVersion: "2.1.3",
      executedAt: "2026-12-17T12:00:00.000Z",
      environment: { runtime: "bun test", os: "linux", arch: "x64", cpuCount: 4, totalMemoryMb: 8192 },
    });
    expect(verification.ok).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(verification.canonicalEligible).toBe(true);
    expect(manifest.schema).toBe("cortex/benchmark-manifest@1");
    expect(manifest.datasets).toHaveLength(1);
    expect(manifest.datasets[0]?.id).toBe("locomo_public");
    expect(manifest.datasets[0]?.license).toContain("CC BY-NC 4.0");
    expect(manifest.datasets[0]?.nDocuments).toBe(3);
    expect(manifest.datasets[0]?.nQueries).toBe(6);
    expect(manifest.datasets[0]?.splitRule).toMatch(/train\/dev\/test/iu);
    expect(manifest.flags.license).toBe("CC BY-NC 4.0");
    expect(manifest.flags.nonCommercial).toBe(true);
    expect(manifest.flags.noTrainDevTestSplit).toBe(true);
    expect(manifest.flags.clusterBootstrap).toBe(true);
    expect(manifest.flags.clusterUnit).toBe("conversation_id");
    expect(manifest.flags.annotatedEvidenceOnly).toBe(true);
    expect(manifest.flags.splitContaminationWarning).toBe(LOCOMO_SPLIT_WARNING);
    const ids = manifest.suites.map((suite) => suite.id);
    expect(ids).toContain("locomo_public.qa_f1_micro");
    expect(ids).toContain("locomo_public.qa_f1_macro");
    for (const category of LOCOMO_CATEGORIES) {
      expect(ids).toContain(`locomo_public.f1.${category}`);
    }
    expect(ids).toContain("locomo_public.adversarial_abstention");
    expect(ids).toContain("locomo_public.evidence_recall@5");
    expect(ids).toContain("locomo_public.evidence_recall@10");
    expect(verifyBenchmarkManifest(manifest).ok).toBe(true);
  });
});
