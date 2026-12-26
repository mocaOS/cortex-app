/**
 * Tests for Wave 63 p63-lme-qa: decomposed LongMemEval retrieval metrics,
 * ALL-vs-ANY gold support@5 math, multi-shard provenance merging, judge
 * calibration rejection on biased judges, fixed-reader abstention separation,
 * and packet-vs-raw ablation at identical serialized budgets.
 */

import { describe, expect, test } from "bun:test";

import {
  NormalizedMatchJudge,
  prepareLongMemEvalDataset,
  type AnswerJudge,
  type PreparedLongMemEvalDataset,
} from "../src/longmemeval.ts";
import {
  DEFAULT_LME_QA_MAX_TOKENS,
  JudgeCalibrationError,
  MAX_JUDGE_ORDER_SWAP_DELTA,
  MIN_JUDGE_CALIBRATION_FAIL_CASES,
  MIN_JUDGE_CALIBRATION_PASS_CASES,
  P63_LME_QA_ABLATION_SCHEMA,
  P63_LME_QA_SCHEMA,
  assertJudgeCalibration,
  calibrateJudge,
  computeLongMemEvalRetrievalMetrics,
  isJudgeCalibrationValid,
  mergeLongMemEvalShards,
  renderEvidencePacket,
  renderRawUnlabelledPassage,
  runFixedReaderQa,
  runPacketVsRawAblation,
  type JudgeCalibrationCase,
  type JudgeCalibrationResult,
  type P63FixedReader,
} from "../src/p63-lme-qa.ts";

/* ------------------------------------------------------------------ fixture */

interface FixtureSessionSpec {
  id: string;
  date: string;
  content: string;
}

interface FixtureItemSpec {
  id: string;
  type: string;
  question: string;
  answer: string;
  goldIds: string[];
  sessions: FixtureSessionSpec[];
}

function makeFixtureSession(id: string, date: string, content: string): FixtureSessionSpec {
  return { id, date, content };
}

function makeFixtureRow(spec: FixtureItemSpec): Record<string, unknown> {
  return {
    question_id: spec.id,
    question_type: spec.type,
    question: spec.question,
    answer: spec.answer,
    question_date: "2023/12/01 (Fri) 12:00",
    haystack_session_ids: spec.sessions.map((session) => session.id),
    haystack_dates: spec.sessions.map((session) => session.date),
    haystack_sessions: spec.sessions.map((session) => [
      { role: "user", content: session.content },
    ]),
    answer_session_ids: spec.goldIds,
  };
}

const GOLD_ANSWERS: Record<string, string> = {
  "q-single-user": "green tea",
  "q-single-assistant": "stretching",
  "q-single-preference": "window seat",
  "q-update": "Pixel 8",
  "q-temporal-hit": "two weeks",
  "q-temporal-miss": "three months",
  "q-multi-all": "Lisbon",
  "q-multi-partial": "Porto",
  "q-multi-none": "Sintra",
};

function makeLongMemEvalRawFixture(): Record<string, unknown>[] {
  const specs: FixtureItemSpec[] = [
    {
      id: "q-single-user",
      type: "single-session-user",
      question: "What tea does Alice drink?",
      answer: GOLD_ANSWERS["q-single-user"] ?? "",
      goldIds: ["s-u1"],
      sessions: [
        makeFixtureSession("s-u1", "2023/01/01 (Sun) 09:00", "I drink green tea every morning."),
        makeFixtureSession("s-u1-d1", "2023/01/02 (Mon) 09:00", "Coffee makes me jittery."),
      ],
    },
    {
      id: "q-single-assistant",
      type: "single-session-assistant",
      question: "What did the assistant recommend after running?",
      answer: GOLD_ANSWERS["q-single-assistant"] ?? "",
      goldIds: ["s-a1"],
      sessions: [
        makeFixtureSession("s-a1", "2023/01/03 (Tue) 09:00", "Try stretching after each run."),
        makeFixtureSession("s-a1-d1", "2023/01/04 (Wed) 09:00", "Hydration also matters."),
      ],
    },
    {
      id: "q-single-preference",
      type: "single-session-preference",
      question: "Which seat does Alice prefer on flights?",
      answer: GOLD_ANSWERS["q-single-preference"] ?? "",
      goldIds: ["s-p1"],
      sessions: [
        makeFixtureSession("s-p1-d1", "2023/01/05 (Thu) 09:00", "Aisle seats make stretching easy."),
        makeFixtureSession("s-p1", "2023/01/06 (Fri) 09:00", "I prefer a window seat for the view."),
      ],
    },
    {
      id: "q-update",
      type: "knowledge-update",
      question: "What is Alice's current phone?",
      answer: GOLD_ANSWERS["q-update"] ?? "",
      goldIds: ["s-k1"],
      sessions: [
        makeFixtureSession("s-k1", "2023/01/07 (Sat) 09:00", "I upgraded to a Pixel 8."),
        makeFixtureSession("s-k1-d1", "2023/01/08 (Sun) 09:00", "My old phone was an iPhone 11."),
      ],
    },
    {
      id: "q-temporal-hit",
      type: "temporal-reasoning",
      question: "How long after pottery class did Alice finish a bowl?",
      answer: GOLD_ANSWERS["q-temporal-hit"] ?? "",
      goldIds: ["s-t1"],
      sessions: [
        makeFixtureSession("s-t1", "2023/01/09 (Mon) 09:00", "I finished my first bowl after two weeks."),
        makeFixtureSession("s-t1-d1", "2023/01/10 (Tue) 09:00", "Glaze dries in twenty minutes."),
      ],
    },
    {
      id: "q-temporal-miss",
      type: "temporal-reasoning",
      question: "How long did the trip to Kyoto last?",
      answer: GOLD_ANSWERS["q-temporal-miss"] ?? "",
      goldIds: ["s-t2"],
      sessions: [
        makeFixtureSession("s-t2", "2023/01/11 (Wed) 09:00", "The Kyoto trip lasted three months."),
        makeFixtureSession("s-t2-d1", "2023/01/12 (Thu) 09:00", "Trains in Japan are punctual."),
        makeFixtureSession("s-t2-d2", "2023/01/13 (Fri) 09:00", "Tea houses close at nine."),
      ],
    },
    {
      id: "q-multi-all",
      type: "multi-session",
      question: "Where did Alice and Bob travel first in Portugal?",
      answer: GOLD_ANSWERS["q-multi-all"] ?? "",
      goldIds: ["s-m1a", "s-m1b"],
      sessions: [
        makeFixtureSession("s-m1a", "2023/01/14 (Sat) 09:00", "Our first stop was Lisbon."),
        makeFixtureSession("s-m1-d1", "2023/01/15 (Sun) 09:00", "Trains to Sintra leave hourly."),
        makeFixtureSession("s-m1b", "2023/01/16 (Mon) 09:00", "We stayed in Lisbon for three days."),
        makeFixtureSession("s-m1-d2", "2023/01/17 (Tue) 09:00", "Port wine cellars are in Gaia."),
      ],
    },
    {
      id: "q-multi-partial",
      type: "multi-session",
      question: "Where did Alice and Bob go after Lisbon?",
      answer: GOLD_ANSWERS["q-multi-partial"] ?? "",
      goldIds: ["s-m2a", "s-m2b"],
      sessions: [
        makeFixtureSession("s-m2a", "2023/01/18 (Wed) 09:00", "From Lisbon we went to Porto."),
        makeFixtureSession("s-m2-d1", "2023/01/19 (Thu) 09:00", "The bridge was designed by Eiffel."),
        makeFixtureSession("s-m2-d2", "2023/01/20 (Fri) 09:00", "Sardines are popular in summer."),
        makeFixtureSession("s-m2b", "2023/01/21 (Sat) 09:00", "Porto was the second city."),
      ],
    },
    {
      id: "q-multi-none",
      type: "multi-session",
      question: "Which palace did Alice and Bob visit near Lisbon?",
      answer: GOLD_ANSWERS["q-multi-none"] ?? "",
      goldIds: ["s-m3a", "s-m3b"],
      sessions: [
        makeFixtureSession("s-m3a", "2023/01/22 (Sun) 09:00", "The palace in Sintra is colorful."),
        makeFixtureSession("s-m3b", "2023/01/23 (Mon) 09:00", "We bought tickets for Sintra."),
        makeFixtureSession("s-m3-d1", "2023/01/24 (Tue) 09:00", "Trams climb steep hills."),
        makeFixtureSession("s-m3-d2", "2023/01/25 (Wed) 09:00", "Pasteis are best warm."),
      ],
    },
    {
      id: "q-abs-empty_abs",
      type: "single-session-user",
      question: "What is Alice's iguana named?",
      answer: "Not mentioned",
      goldIds: [],
      sessions: [
        makeFixtureSession("s-abs1", "2023/01/26 (Thu) 09:00", "My cat sleeps by the radiator."),
      ],
    },
    {
      id: "q-abs-reader_abs",
      type: "multi-session",
      question: "Which country did Alice visit in 2019?",
      answer: "Not mentioned",
      goldIds: [],
      sessions: [
        makeFixtureSession("s-abs2", "2023/01/27 (Fri) 09:00", "The kitchen kettle broke yesterday."),
      ],
    },
  ];
  return specs.map(makeFixtureRow);
}

function makeRetrievalMap(): Record<string, string[]> {
  return {
    "q-single-user": ["s-u1", "s-u1-d1"],
    "q-single-assistant": ["s-a1", "s-a1-d1"],
    "q-single-preference": ["s-p1-d1", "s-p1"],
    "q-update": ["s-k1", "s-k1-d1"],
    "q-temporal-hit": ["s-t1", "s-t1-d1"],
    "q-temporal-miss": ["s-t2-d1", "s-t2-d2"],
    "q-multi-all": ["s-m1a", "s-m1-d1", "s-m1b", "s-m1-d2"],
    "q-multi-partial": ["s-m2a", "s-m2-d1", "s-m2-d2"],
    "q-multi-none": ["s-m3-d1", "s-m3-d2"],
    "q-abs-empty_abs": [],
    "q-abs-reader_abs": ["s-abs2"],
  };
}

function makeFixedReader(): P63FixedReader {
  return {
    id: "test-fixed-reader-v1",
    read(request) {
      if (request.questionId === "q-abs-empty_abs") {
        return { answer: "The iguana is named Iggy." };
      }
      if (request.questionId === "q-abs-reader_abs") {
        return { answer: "Not mentioned in the sessions.", abstain: false };
      }
      const first = request.retrievedSessions[0];
      return {
        answer: GOLD_ANSWERS[request.questionId] ?? "unknown",
        citedSessionIds: first === undefined ? [] : [first.sessionId],
      };
    },
  };
}

/* ------------------------------------------------------------------ calibration fixtures */

function makeCalibrationCases(): JudgeCalibrationCase[] {
  const cases: JudgeCalibrationCase[] = [];
  for (let index = 0; index < MIN_JUDGE_CALIBRATION_PASS_CASES; index += 1) {
    cases.push({
      id: `pass-${index}`,
      questionId: `q-pass-${index}`,
      question: `Pass question ${index}?`,
      goldAnswer: `alpha answer ${index}`,
      predictedAnswer: `alpha answer ${index}`,
      humanCorrect: true,
    });
  }
  for (let index = 0; index < MIN_JUDGE_CALIBRATION_FAIL_CASES; index += 1) {
    cases.push({
      id: `fail-${index}`,
      questionId: `q-fail-${index}`,
      question: `Fail question ${index}?`,
      goldAnswer: `beta answer ${index}`,
      predictedAnswer: `wrong reply ${index}`,
      humanCorrect: false,
    });
  }
  return cases;
}

async function goodJudgeCalibration(): Promise<{
  judge: NormalizedMatchJudge;
  calibration: JudgeCalibrationResult;
}> {
  const judge = new NormalizedMatchJudge();
  const calibration = await calibrateJudge(judge, makeCalibrationCases());
  expect(calibration.passed).toBe(true);
  expect(calibration.calibrated).toBe(true);
  return { judge, calibration };
}

function makeQuestionIdJudge(
  id: string,
  decide: (questionId: string, request: { goldAnswer: string; predictedAnswer: string }) => boolean,
): AnswerJudge {
  return {
    id,
    judge(request) {
      return {
        correct: decide(request.questionId, {
          goldAnswer: request.goldAnswer,
          predictedAnswer: request.predictedAnswer,
        }),
      };
    },
  };
}

/* ------------------------------------------------------------------ tests */

describe("LongMemEval decomposed retrieval metrics", () => {
  test("computes macro sessionRecall@5, micro gold-slot recallAt5, ALL-gold and ANY-gold support, and per-type breakdown", () => {
    const raw = makeLongMemEvalRawFixture();
    const prepared = prepareLongMemEvalDataset(raw, { variant: "S" });
    const metrics = computeLongMemEvalRetrievalMetrics(prepared, makeRetrievalMap(), {
      seed: 42,
      resamples: 200,
    });

    expect(metrics.k).toBe(5);
    expect(metrics.n).toBe(9);
    expect(metrics.answerableCount).toBe(9);
    expect(metrics.abstentionCount).toBe(2);
    expect(metrics.totalQuestions).toBe(11);
    expect(metrics.answerableMissingGold).toBe(0);

    // Macro over the 6 active question types, not micro over 9 questions.
    expect(metrics.macro.categoryCount).toBe(6);
    expect(metrics.macro.sessionRecallAt5).toBeCloseTo(5 / 6, 6);
    expect(metrics.macro.allGoldSupportAt5).toBeCloseTo((4 + 0.5 + 1 / 3) / 6, 5);
    expect(metrics.macro.anyGoldSupportAt5).toBeCloseTo((4 + 0.5 + 2 / 3) / 6, 5);
    expect(metrics.macro.sessionRecallAt5).not.toBeCloseTo(6.5 / 9, 4);

    // Micro per-question mean differs from micro gold-slot recall.
    expect(metrics.micro.sessionRecallAt5).toBeCloseTo(6.5 / 9, 6);
    expect(metrics.micro.recallAt5).toBeCloseTo(8 / 12, 6);
    expect(metrics.micro.goldSlotRecallAt5).toBeCloseTo(8 / 12, 6);
    expect(metrics.recallAt5).toBeCloseTo(8 / 12, 6);
    expect(metrics.goldSlotRecallAt5).toBeCloseTo(8 / 12, 6);
    expect(metrics.micro.goldSlots).toBe(12);
    expect(metrics.micro.goldSlotsHitAt5).toBe(8);
    expect(metrics.micro.allGoldSupportAt5).toBeCloseTo(6 / 9, 6);
    expect(metrics.micro.anyGoldSupportAt5).toBeCloseTo(7 / 9, 6);
    expect(metrics.allGoldSupportAt5.mean).toBeCloseTo(6 / 9, 6);
    expect(metrics.anyGoldSupportAt5.mean).toBeCloseTo(7 / 9, 6);
    expect(metrics.allGoldSupportAt5.ci95[0]).toBeLessThanOrEqual(metrics.allGoldSupportAt5.ci95[1]);

    const multi = metrics.perQuestionType["multi-session"];
    expect(multi.n).toBe(3);
    expect(multi.goldSlots).toBe(6);
    expect(multi.goldSlotsHitAt5).toBe(3);
    expect(multi.recallAt5).toBeCloseTo(3 / 6, 6);
    expect(multi.sessionRecallAt5.mean).toBeCloseTo(0.5, 6);
    expect(multi.allGoldSupportAt5.mean).toBeCloseTo(1 / 3, 6);
    expect(multi.anyGoldSupportAt5.mean).toBeCloseTo(2 / 3, 6);

    const temporal = metrics.perQuestionType["temporal-reasoning"];
    expect(temporal.n).toBe(2);
    expect(temporal.sessionRecallAt5.mean).toBeCloseTo(0.5, 6);
    expect(temporal.allGoldSupportAt5.mean).toBeCloseTo(0.5, 6);
    expect(temporal.anyGoldSupportAt5.mean).toBeCloseTo(0.5, 6);

    const allRow = metrics.perItem.find((row) => row.questionId === "q-multi-all");
    expect(allRow?.goldSlots).toBe(2);
    expect(allRow?.goldSlotsHitAt5).toBe(2);
    expect(allRow?.sessionRecallAt5).toBeCloseTo(1, 6);
    expect(allRow?.recallAt5).toBeCloseTo(1, 6);
    expect(allRow?.allGoldSupportAt5).toBe(1);
    expect(allRow?.anyGoldSupportAt5).toBe(1);

    const partialRow = metrics.perItem.find((row) => row.questionId === "q-multi-partial");
    expect(partialRow?.goldSlotsHitAt5).toBe(1);
    expect(partialRow?.sessionRecallAt5).toBeCloseTo(0.5, 6);
    expect(partialRow?.allGoldSupportAt5).toBe(0);
    expect(partialRow?.anyGoldSupportAt5).toBe(1);

    const noneRow = metrics.perItem.find((row) => row.questionId === "q-multi-none");
    expect(noneRow?.sessionRecallAt5).toBe(0);
    expect(noneRow?.allGoldSupportAt5).toBe(0);
    expect(noneRow?.anyGoldSupportAt5).toBe(0);

    const abstentionRows = metrics.perItem.filter((row) => row.split === "abstention");
    expect(abstentionRows).toHaveLength(2);
    for (const row of abstentionRows) {
      expect(row.sessionRecallAt5).toBeUndefined();
      expect(row.allGoldSupportAt5).toBeUndefined();
      expect(row.anyGoldSupportAt5).toBeUndefined();
    }
  });

  test("top-5 cutoff excludes gold at rank 6 and strict _abs abstention is separate from reader abstention", () => {
    const raw = [
      {
        question_id: "q-cutoff",
        question_type: "knowledge-update",
        question: "What is the cutoff answer?",
        answer: "gold cutoff",
        question_date: "2023/10/02 (Mon) 12:00",
        haystack_session_ids: ["s-gold"],
        haystack_dates: ["2023/10/01 (Sun) 09:00"],
        haystack_sessions: [[{ role: "user", content: "The cutoff answer is gold cutoff." }]],
        answer_session_ids: ["s-gold"],
      },
    ];
    const prepared = prepareLongMemEvalDataset(raw, { variant: "S" });
    const metrics = computeLongMemEvalRetrievalMetrics(
      prepared,
      { "q-cutoff": ["d1", "d2", "d3", "d4", "d5", "s-gold"] },
      { seed: 42, resamples: 100 },
    );
    expect(metrics.sessionRecallAt5.mean).toBe(0);
    expect(metrics.allGoldSupportAt5.mean).toBe(0);
    expect(metrics.anyGoldSupportAt5.mean).toBe(0);
    expect(metrics.perItem[0]?.recallAt5).toBe(0);

    const fixturePrepared = prepareLongMemEvalDataset(makeLongMemEvalRawFixture(), { variant: "S" });
    const withReader = computeLongMemEvalRetrievalMetrics(fixturePrepared, makeRetrievalMap(), {
      seed: 42,
      resamples: 100,
      readerAbstentionByQuestionId: {
        "q-abs-empty_abs": false,
        "q-abs-reader_abs": true,
      },
    });
    expect(withReader.abstention.n).toBe(2);
    expect(withReader.abstention.strictEmptyRetrieval.n).toBe(2);
    expect(withReader.abstention.strictEmptyRetrieval.count).toBe(1);
    expect(withReader.abstention.strictEmptyRetrieval.rate).toBeCloseTo(0.5, 6);
    expect(withReader.abstention.readerAbstention.n).toBe(2);
    expect(withReader.abstention.readerAbstention.count).toBe(1);
    expect(withReader.abstention.readerAbstention.rate).toBeCloseTo(0.5, 6);
    expect(withReader.abstention.matrix).toEqual({
      knownN: 2,
      both: 0,
      strictEmptyOnly: 1,
      readerAbstentionOnly: 1,
      neither: 0,
    });
    expect(withReader.abstention.answerable.n).toBe(9);
    expect(withReader.abstention.answerable.strictEmptyRetrieval.count).toBe(0);
    expect(withReader.abstention.answerable.readerAbstention.count).toBe(0);
  });
});

describe("mergeLongMemEvalShards provenance", () => {
  test("recomputes exact total sessions, full sorted query IDs and full-dataset splitHash from all shards", () => {
    const raw = makeLongMemEvalRawFixture();
    const full = prepareLongMemEvalDataset(raw, { variant: "S" });
    const shardRaw = [raw.slice(0, 4), raw.slice(4, 8), raw.slice(8)];
    const shards: PreparedLongMemEvalDataset[] = shardRaw.map((rows) =>
      prepareLongMemEvalDataset(rows, { variant: "S" }),
    );
    const shard0 = shards[0];
    if (shard0 === undefined) throw new Error("missing shard0");

    const merged = mergeLongMemEvalShards(shards);
    const expectedSortedIds = raw
      .map((row) => String(row.question_id))
      .sort();
    const expectedSessions = shards.reduce(
      (sum, shard) => sum + shard.items.reduce((inner, item) => inner + item.sessions.length, 0),
      0,
    );

    expect(merged.shardCount).toBe(3);
    expect(merged.totalQuestions).toBe(full.totalQuestions);
    expect(merged.answerableCount).toBe(full.answerableCount);
    expect(merged.abstentionCount).toBe(full.abstentionCount);
    expect(merged.totalSessions).toBe(full.totalSessions);
    expect(merged.totalSessions).toBe(expectedSessions);
    expect(merged.queryIds).toEqual(expectedSortedIds);
    expect(merged.sortedQueryIds).toEqual(expectedSortedIds);
    expect(merged.splitHash).toBe(full.splitHash);
    expect(merged.splitHash).not.toBe(shard0.splitHash);
    expect(merged.contentSha256).not.toBe(shard0.contentSha256);
    expect(merged.splitHashRecomputed).toBe(true);
    expect(merged.totalSessionsRecomputed).toBe(true);
    expect(merged.shards).toHaveLength(3);
    expect(merged.shards.every((receipt) => receipt.sessionCount > 0)).toBe(true);
  });

  test("ignores stale shard-0 metadata and rejects duplicate IDs or mixed variants/sources", () => {
    const raw = makeLongMemEvalRawFixture();
    const full = prepareLongMemEvalDataset(raw, { variant: "S" });
    const shards = [
      prepareLongMemEvalDataset(raw.slice(0, 5), { variant: "S" }),
      prepareLongMemEvalDataset(raw.slice(5, 9), { variant: "S" }),
      prepareLongMemEvalDataset(raw.slice(9), { variant: "S" }),
    ];
    const firstShard = shards[0];
    const secondShard = shards[1];
    if (firstShard === undefined || secondShard === undefined) throw new Error("missing shards");

    const staleShards = [
      {
        ...firstShard,
        totalSessions: 999,
        totalQuestions: 999,
        splitHash: "0".repeat(64),
      },
      secondShard,
      ...shards.slice(2),
    ];
    const mergedStale = mergeLongMemEvalShards(staleShards);
    expect(mergedStale.totalSessions).toBe(full.totalSessions);
    expect(mergedStale.totalQuestions).toBe(full.totalQuestions);
    expect(mergedStale.splitHash).toBe(full.splitHash);
    expect(mergedStale.warnings.length).toBeGreaterThan(0);
    expect(mergedStale.warnings.join(" ")).toMatch(/reported totalSessions=999/u);

    const duplicateShard = {
      ...firstShard,
      items: [...firstShard.items, firstShard.items[0]!],
    };
    expect(() => mergeLongMemEvalShards([firstShard, duplicateShard])).toThrow(/duplicate question ID/iu);
    expect(() =>
      mergeLongMemEvalShards([firstShard, { ...secondShard, variant: "M" }]),
    ).toThrow(/mixed variants/iu);
    expect(() =>
      mergeLongMemEvalShards([
        firstShard,
        { ...secondShard, sourceFile: "longmemeval_m_cleaned.json" },
      ]),
    ).toThrow(/mixed source files/iu);
    expect(() => mergeLongMemEvalShards([])).toThrow(/at least one shard/iu);
  });
});

describe("judge calibration enforcement", () => {
  test("accepts a well-calibrated judge and exact threshold boundaries", async () => {
    const cases = makeCalibrationCases();
    const judge = new NormalizedMatchJudge();
    const calibration = await calibrateJudge(judge, cases);
    expect(calibration.schema).toBe("cortex/judge-calibration@1");
    expect(calibration.passed).toBe(true);
    expect(calibration.totalN).toBe(60);
    expect(calibration.passN).toBe(30);
    expect(calibration.failN).toBe(30);
    expect(calibration.tpr).toBeCloseTo(1, 6);
    expect(calibration.tnr).toBeCloseTo(1, 6);
    expect(calibration.orderSwapDelta).toBe(0);
    expect(calibration.orderSwapDeltaPp).toBe(0);
    expect(calibration.orderSwapFlips).toBe(0);
    expect(isJudgeCalibrationValid(calibration)).toBe(true);
    expect(assertJudgeCalibration(judge, calibration)).toBe(calibration);

    // Exact boundary: TPR 27/30 = .90, TNR 26/30 = .8667, no order swaps.
    const weakPass = new Set(["q-pass-0", "q-pass-1", "q-pass-2"]);
    const weakFail = new Set(["q-fail-0", "q-fail-1", "q-fail-2", "q-fail-3"]);
    const boundaryJudge = makeQuestionIdJudge("boundary-judge", (questionId) => {
      if (questionId.startsWith("q-pass-")) return !weakPass.has(questionId);
      return weakFail.has(questionId);
    });
    const boundary = await calibrateJudge(boundaryJudge, cases);
    expect(boundary.tpr).toBeCloseTo(0.9, 6);
    expect(boundary.tnr).toBeCloseTo(26 / 30, 6);
    expect(boundary.orderSwapDelta).toBe(0);
    expect(boundary.passed).toBe(true);
  });

  test("rejects always-true, always-false and low-TPR/low-TNR judges", async () => {
    const cases = makeCalibrationCases();

    const alwaysTrue: AnswerJudge = { id: "always-true", judge: () => ({ correct: true }) };
    const trueResult = await calibrateJudge(alwaysTrue, cases);
    expect(trueResult.passed).toBe(false);
    expect(trueResult.tpr).toBe(1);
    expect(trueResult.tnr).toBe(0);
    expect(trueResult.failures.join(" ")).toMatch(/tnr_below_floor/u);
    expect(isJudgeCalibrationValid(trueResult)).toBe(false);
    expect(() => assertJudgeCalibration(alwaysTrue, trueResult)).toThrow(JudgeCalibrationError);

    const alwaysFalse: AnswerJudge = { id: "always-false", judge: () => ({ correct: false }) };
    const falseResult = await calibrateJudge(alwaysFalse, cases);
    expect(falseResult.passed).toBe(false);
    expect(falseResult.tpr).toBe(0);
    expect(falseResult.tnr).toBe(1);
    expect(falseResult.failures.join(" ")).toMatch(/tpr_below_floor/u);

    const weakTprIds = new Set(["q-pass-0", "q-pass-1", "q-pass-2", "q-pass-3"]);
    const weakTprJudge = makeQuestionIdJudge("weak-tpr-judge", (questionId) => {
      if (questionId.startsWith("q-pass-")) return !weakTprIds.has(questionId);
      return false;
    });
    const weakTpr = await calibrateJudge(weakTprJudge, cases);
    expect(weakTpr.tpr).toBeCloseTo(26 / 30, 6);
    expect(weakTpr.tnr).toBe(1);
    expect(weakTpr.passed).toBe(false);
    expect(weakTpr.failures.join(" ")).toMatch(/tpr_below_floor/u);

    const weakTnrIds = new Set(["q-fail-0", "q-fail-1", "q-fail-2", "q-fail-3", "q-fail-4"]);
    const weakTnrJudge = makeQuestionIdJudge("weak-tnr-judge", (questionId) => {
      if (questionId.startsWith("q-pass-")) return true;
      return weakTnrIds.has(questionId);
    });
    const weakTnr = await calibrateJudge(weakTnrJudge, cases);
    expect(weakTnr.tpr).toBe(1);
    expect(weakTnr.tnr).toBeCloseTo(25 / 30, 6);
    expect(weakTnr.passed).toBe(false);
    expect(weakTnr.failures.join(" ")).toMatch(/tnr_below_floor/u);
  });

  test("rejects insufficient class counts and order-swap-biased judges with a strict < 3 pp floor", async () => {
    const cases = makeCalibrationCases();
    const judge = new NormalizedMatchJudge();

    const tooFewPass = cases.filter((entry) => entry.id !== "pass-0");
    const insufficientPass = await calibrateJudge(judge, tooFewPass);
    expect(insufficientPass.passed).toBe(false);
    expect(insufficientPass.passN).toBe(29);
    expect(insufficientPass.failures.join(" ")).toMatch(/insufficient_pass_cases/u);
    expect(() => assertJudgeCalibration(judge, insufficientPass)).toThrow(JudgeCalibrationError);

    const tooFewFail = cases.filter((entry) => entry.id !== "fail-0");
    const insufficientFail = await calibrateJudge(judge, tooFewFail);
    expect(insufficientFail.passed).toBe(false);
    expect(insufficientFail.failN).toBe(29);
    expect(insufficientFail.failures.join(" ")).toMatch(/insufficient_fail_cases/u);

    // Correct in original order, but flips every failed answer when swapped.
    const orderBiased: AnswerJudge = {
      id: "order-biased-judge",
      judge(request) {
        return {
          correct:
            request.predictedAnswer.startsWith("alpha") ||
            request.predictedAnswer.startsWith("beta"),
        };
      },
    };
    const biased = await calibrateJudge(orderBiased, cases);
    expect(biased.tpr).toBe(1);
    expect(biased.tnr).toBe(1);
    expect(biased.orderSwapDelta).toBeCloseTo(0.5, 6);
    expect(biased.orderSwapDeltaPp).toBeGreaterThan(3);
    expect(biased.orderSwapFlips).toBe(30);
    expect(biased.passed).toBe(false);
    expect(biased.failures.join(" ")).toMatch(/order_swap_delta_above_floor/u);
    expect(MAX_JUDGE_ORDER_SWAP_DELTA).toBe(0.03);

    const makeOrderFlipJudge = (flipIds: ReadonlySet<string>): AnswerJudge => ({
      id: `order-flip-${flipIds.size}`,
      judge(request) {
        if (
          flipIds.has(request.questionId) &&
          request.predictedAnswer.startsWith("beta") &&
          request.goldAnswer.startsWith("wrong")
        ) {
          return { correct: true };
        }
        if (request.questionId.startsWith("q-pass-")) return { correct: true };
        return { correct: false };
      },
    });

    const oneFlip = await calibrateJudge(
      makeOrderFlipJudge(new Set(["q-fail-0"])),
      cases,
    );
    expect(oneFlip.orderSwapFlips).toBe(1);
    expect(oneFlip.orderSwapDeltaPp).toBeCloseTo((1 / 60) * 100, 5);
    expect(oneFlip.passed).toBe(true);

    const twoFlips = await calibrateJudge(
      makeOrderFlipJudge(new Set(["q-fail-0", "q-fail-1"])),
      cases,
    );
    expect(twoFlips.orderSwapFlips).toBe(2);
    expect(twoFlips.orderSwapDeltaPp).toBeGreaterThan(3);
    expect(twoFlips.passed).toBe(false);
    expect(twoFlips.failures.join(" ")).toMatch(/order_swap_delta_above_floor/u);
  });

  test("runFixedReaderQa refuses an uncalibrated or identity-mismatched judge", async () => {
    const prepared = prepareLongMemEvalDataset(makeLongMemEvalRawFixture(), { variant: "S" });
    const retrieval = makeRetrievalMap();
    const reader = makeFixedReader();
    const cases = makeCalibrationCases();

    const biasedJudge: AnswerJudge = { id: "always-true", judge: () => ({ correct: true }) };
    const biasedCalibration = await calibrateJudge(biasedJudge, cases);
    expect(biasedCalibration.passed).toBe(false);
    await expect(
      runFixedReaderQa(prepared, {
        retrieval,
        reader,
        judge: biasedJudge,
        judgeCalibration: biasedCalibration,
        seed: 42,
        resamples: 100,
      }),
    ).rejects.toThrow(/calibration rejected/iu);

    const { judge, calibration } = await goodJudgeCalibration();
    const renamedJudge: AnswerJudge = {
      id: "different-judge",
      judge: (request) => judge.judge(request),
    };
    await expect(
      runFixedReaderQa(prepared, {
        retrieval,
        reader,
        judge: renamedJudge,
        judgeCalibration: calibration,
        seed: 42,
        resamples: 100,
      }),
    ).rejects.toThrow(/judge_identity_mismatch/iu);
  });
});

describe("fixed-reader QA harness and abstention separation", () => {
  test("scores macro/micro QA, citations, strict-empty vs reader abstention separately under a 4096 budget", async () => {
    const prepared = prepareLongMemEvalDataset(makeLongMemEvalRawFixture(), { variant: "S" });
    const { judge, calibration } = await goodJudgeCalibration();
    const result = await runFixedReaderQa(prepared, {
      retrieval: makeRetrievalMap(),
      reader: makeFixedReader(),
      judge,
      judgeCalibration: calibration,
      seed: 42,
      resamples: 200,
      executedAt: "2026-12-25T00:00:00.000Z",
    });

    expect(result.schema).toBe(P63_LME_QA_SCHEMA);
    expect(result.contextMode).toBe("packet");
    expect(result.maxTokens).toBe(DEFAULT_LME_QA_MAX_TOKENS);
    expect(result.maxTokens).toBe(4096);
    expect(result.dataset.totalQuestions).toBe(11);
    expect(result.dataset.answerableQuestions).toBe(9);
    expect(result.dataset.abstentionQuestions).toBe(2);
    expect(result.dataset.totalSessions).toBe(prepared.totalSessions);
    expect(result.retrieval.macro.sessionRecallAt5).toBeCloseTo(5 / 6, 6);
    expect(result.retrieval.micro.recallAt5).toBeCloseTo(8 / 12, 6);
    expect(result.retrieval.allGoldSupportAt5.mean).toBeCloseTo(6 / 9, 6);
    expect(result.retrieval.anyGoldSupportAt5.mean).toBeCloseTo(7 / 9, 6);

    expect(result.qa.n).toBe(9);
    expect(result.qa.accuracy.mean).toBeCloseTo(1, 6);
    expect(result.qa.macroAccuracy).toBeCloseTo(1, 6);
    expect(result.qa.macroCategoryCount).toBe(6);
    expect(result.qa.readerAbstention.count).toBe(0);
    expect(result.qa.citation.nAnswerable).toBe(9);
    expect(result.qa.citation.providedN).toBe(9);
    expect(result.qa.citation.missingN).toBe(0);
    expect(result.qa.citation.completeness).toBe(1);
    expect(result.qa.citation.totalCitations).toBe(9);
    expect(result.qa.citation.validCitations).toBe(9);
    expect(result.qa.citation.precision).toBe(1);
    expect(result.qa.citation.anyGoldCitedCount).toBe(6);
    expect(result.qa.citation.allGoldCitedCount).toBe(4);

    // Strict empty retrieval on _abs and reader abstention are kept apart.
    expect(result.abstention.n).toBe(2);
    expect(result.abstention.strictEmptyRetrieval.count).toBe(1);
    expect(result.abstention.strictEmptyRetrieval.rate).toBeCloseTo(0.5, 6);
    expect(result.abstention.readerAbstention.count).toBe(1);
    expect(result.abstention.readerAbstention.rate).toBeCloseTo(0.5, 6);
    expect(result.abstention.judged.count).toBe(1);
    expect(result.abstention.judged.rate).toBeCloseTo(0.5, 6);
    expect(result.abstention.matrix).toEqual({
      knownN: 2,
      both: 0,
      strictEmptyOnly: 1,
      readerAbstentionOnly: 1,
      neither: 0,
    });

    expect(result.budget.maxTokens).toBe(4096);
    expect(result.budget.allWithinBudget).toBe(true);
    expect(result.budget.maxObservedSerializedPromptTokens).toBeLessThanOrEqual(4096);
    expect(result.budget.maxObservedContextTokens).toBeLessThanOrEqual(4096);
    expect(result.budget.truncatedItems).toBe(0);
    expect(result.accounting.items).toBe(11);
    expect(result.accounting.readerCalls).toBe(11);
    expect(result.accounting.judgeCalls).toBe(11);
    expect(result.accounting.providerErrors).toBe(0);
    expect(result.judgeCalibration.passed).toBe(true);

    const absEmpty = result.items.find((item) => item.questionId === "q-abs-empty_abs");
    expect(absEmpty?.strictEmptyRetrieval).toBe(true);
    expect(absEmpty?.readerAbstained).toBe(false);
    expect(absEmpty?.judgedCorrect).toBe(false);
    const absReader = result.items.find((item) => item.questionId === "q-abs-reader_abs");
    expect(absReader?.strictEmptyRetrieval).toBe(false);
    expect(absReader?.readerAbstained).toBe(true);
    expect(absReader?.judgedCorrect).toBe(true);
  });

  test("passes only label-free blind query projections to resolvers and readers", async () => {
    const prepared = prepareLongMemEvalDataset(makeLongMemEvalRawFixture(), { variant: "S" });
    const { judge, calibration } = await goodJudgeCalibration();
    const resolverInputs: Array<Record<string, unknown>> = [];
    const readerInputs: Array<Record<string, unknown>> = [];
    const firstItem = prepared.items[0];
    if (firstItem?.sessions[0] === undefined) throw new Error("missing fixture session");
    (firstItem.sessions[0] as unknown as Record<string, unknown>).has_answer = true;

    const result = await runFixedReaderQa(prepared, {
      retrieval: async (query) => {
        resolverInputs.push(query as unknown as Record<string, unknown>);
        return query.sessions.slice(0, 1).map((session) => session.sessionId);
      },
      reader: {
        id: "blind-probe-reader",
        read(request) {
          readerInputs.push(request as unknown as Record<string, unknown>);
          return { answer: GOLD_ANSWERS[request.questionId] ?? "unknown" };
        },
      },
      judge,
      judgeCalibration: calibration,
      seed: 42,
      resamples: 100,
      executedAt: "2026-12-25T00:00:00.000Z",
    });

    expect(result.items).toHaveLength(11);
    expect(resolverInputs).toHaveLength(11);
    expect(readerInputs).toHaveLength(11);
    for (const resolverInput of resolverInputs) {
      expect("goldSessionIds" in resolverInput).toBe(false);
      expect("answer" in resolverInput).toBe(false);
      expect("questionType" in resolverInput).toBe(false);
      expect("isAbstention" in resolverInput).toBe(false);
      expect(Object.keys(resolverInput).sort()).toEqual([
        "question",
        "questionDate",
        "questionId",
        "sessions",
      ]);
      expect(JSON.stringify(resolverInput.sessions)).not.toContain("has_answer");
    }
    for (const readerInput of readerInputs) {
      expect("goldSessionIds" in readerInput).toBe(false);
      expect("answer" in readerInput).toBe(false);
      expect("questionType" in readerInput).toBe(false);
      expect("isAbstention" in readerInput).toBe(false);
      expect(JSON.stringify(readerInput.sessions)).not.toContain("has_answer");
    }
  });

  test("packet and raw renderers differ as specified", () => {
    const entry = {
      sessionId: "s-1",
      dateStr: "2023/05/20 (Sat) 02:21",
      score: 0.5,
      content: "Session 2023/05/20 (Sat) 02:21 (s-1):\nuser: The answer is green tea.",
    };
    const packet = renderEvidencePacket(entry);
    const raw = renderRawUnlabelledPassage(entry);
    expect(packet).toContain("[EVIDENCE id=\"s-1\"");
    expect(packet).toContain("score=0.500000");
    expect(packet).toContain("The answer is green tea.");
    expect(raw).toBe("user: The answer is green tea.");
    expect(raw).not.toContain("s-1");
    expect(raw).not.toContain("2023/05/20");
  });
});

describe("packet-vs-raw ablation", () => {
  test("uses identical 4,096-token budgets and reports paired accuracy gain", async () => {
    const prepared = prepareLongMemEvalDataset(makeLongMemEvalRawFixture(), { variant: "S" });
    const { judge, calibration } = await goodJudgeCalibration();
    const packetAwareReader: P63FixedReader = {
      id: "packet-aware-reader-v1",
      read(request) {
        if (request.questionId.endsWith("_abs")) {
          return { answer: "Not mentioned in the sessions.", abstain: true };
        }
        const gold = GOLD_ANSWERS[request.questionId] ?? "never";
        const isPacket = request.context.includes("[EVIDENCE id=");
        if (isPacket && request.context.includes(gold)) {
          const idMatch = /id="([^"]+)"/u.exec(request.context);
          return {
            answer: gold,
            citedSessionIds: idMatch?.[1] !== undefined ? [idMatch[1]] : [],
          };
        }
        return { answer: "unknown", citedSessionIds: [] };
      },
    };

    const ablation = await runPacketVsRawAblation(prepared, {
      retrieval: makeRetrievalMap(),
      reader: packetAwareReader,
      judge,
      judgeCalibration: calibration,
      seed: 42,
      resamples: 200,
      executedAt: "2026-12-25T00:00:00.000Z",
    });

    expect(ablation.schema).toBe(P63_LME_QA_ABLATION_SCHEMA);
    expect(ablation.arms.packet.contextMode).toBe("packet");
    expect(ablation.arms.raw.contextMode).toBe("raw");
    expect(ablation.fairness.readerId).toBe(packetAwareReader.id);
    expect(ablation.fairness.judgeId).toBe(judge.id);
    expect(ablation.fairness.sameReader).toBe(true);
    expect(ablation.fairness.sameJudge).toBe(true);
    expect(ablation.fairness.sameRetrieval).toBe(true);
    expect(ablation.fairness.samePromptTemplate).toBe(true);
    expect(ablation.fairness.promptHash).toBe(ablation.arms.packet.promptHash);
    expect(ablation.fairness.promptHash).toBe(ablation.arms.raw.promptHash);

    expect(ablation.fairness.budgetTokens).toBe(4096);
    expect(ablation.fairness.identicalBudget).toBe(true);
    expect(ablation.fairness.bothWithinBudget).toBe(true);
    expect(ablation.fairness.packetMaxObservedSerializedPromptTokens).toBeLessThanOrEqual(4096);
    expect(ablation.fairness.rawMaxObservedSerializedPromptTokens).toBeLessThanOrEqual(4096);
    expect(ablation.arms.packet.budget.maxTokens).toBe(4096);
    expect(ablation.arms.raw.budget.maxTokens).toBe(4096);

    expect(ablation.fairness.contextsCompared).toBe(10);
    expect(ablation.fairness.contextsDifferent).toBe(10);
    expect(ablation.arms.packet.qa.accuracy.mean).toBeCloseTo(7 / 9, 6);
    expect(ablation.arms.raw.qa.accuracy.mean).toBe(0);
    expect(ablation.accuracy.n).toBe(9);
    expect(ablation.accuracy.packet).toBeCloseTo(7 / 9, 6);
    expect(ablation.accuracy.raw).toBe(0);
    expect(ablation.accuracy.deltaPacketMinusRaw).toBeCloseTo(7 / 9, 6);
    expect(ablation.paired.n).toBe(9);
    expect(ablation.paired.wins).toBe(7);
    expect(ablation.paired.losses).toBe(0);
    expect(ablation.paired.ties).toBe(2);
    expect(ablation.paired.verdict).toBe("improved");
    expect(ablation.paired.ci95Delta[0]).toBeGreaterThan(0);

    // Packet metadata consumes some budget: both use the same budget, not the same token count.
    expect(ablation.arms.packet.items).toHaveLength(11);
    expect(ablation.arms.raw.items).toHaveLength(11);
  });

  test("truncates both arms inside a 4,096-token serialized budget when passages are oversized", async () => {
    const longContent = `The secret word is amber-lantern. ${"padding ".repeat(6000)}`;
    const raw = [
      {
        question_id: "q-long",
        question_type: "single-session-user",
        question: "What is the secret word?",
        answer: "amber-lantern",
        question_date: "2023/10/02 (Mon) 12:00",
        haystack_session_ids: ["s-long", "s-long-d1"],
        haystack_dates: ["2023/10/01 (Sun) 09:00", "2023/10/01 (Sun) 10:00"],
        haystack_sessions: [
          [{ role: "user", content: longContent }],
          [{ role: "user", content: "Another session." }],
        ],
        answer_session_ids: ["s-long"],
      },
    ];
    const prepared = prepareLongMemEvalDataset(raw, { variant: "S" });
    const { judge, calibration } = await goodJudgeCalibration();
    const reader: P63FixedReader = {
      id: "truncation-probe-reader",
      read(request) {
        return {
          answer: request.context.includes("amber-lantern") ? "amber-lantern" : "unknown",
        };
      },
    };
    const ablation = await runPacketVsRawAblation(prepared, {
      retrieval: { "q-long": ["s-long", "s-long-d1"] },
      reader,
      judge,
      judgeCalibration: calibration,
      seed: 42,
      resamples: 100,
      executedAt: "2026-12-25T00:00:00.000Z",
    });

    expect(ablation.fairness.budgetTokens).toBe(4096);
    expect(ablation.fairness.identicalBudget).toBe(true);
    expect(ablation.fairness.bothWithinBudget).toBe(true);
    expect(ablation.fairness.packetMaxObservedSerializedPromptTokens).toBeLessThanOrEqual(4096);
    expect(ablation.fairness.rawMaxObservedSerializedPromptTokens).toBeLessThanOrEqual(4096);
    expect(ablation.fairness.packetMaxObservedSerializedPromptTokens).toBeGreaterThan(3500);
    expect(ablation.fairness.rawMaxObservedSerializedPromptTokens).toBeGreaterThan(3500);
    expect(ablation.arms.packet.budget.truncatedItems).toBe(1);
    expect(ablation.arms.raw.budget.truncatedItems).toBe(1);
    expect(ablation.arms.packet.items[0]?.truncated).toBe(true);
    expect(ablation.arms.raw.items[0]?.truncated).toBe(true);
    expect(ablation.arms.packet.items[0]?.omittedSessionIds).toEqual(["s-long-d1"]);
    expect(ablation.arms.raw.items[0]?.omittedSessionIds).toEqual(["s-long-d1"]);
    expect(ablation.fairness.contextsDifferent).toBe(1);
    expect(ablation.paired.n).toBe(1);
    expect(ablation.paired.ties).toBe(1);
  });
});
