/**
 * Complementary multi-session / multi-event temporal coverage tests.
 *
 * Positive controls prove: structural need classification, multi-session
 * ALL@5 recovery instead of single-session redundancy, chronological date
 * diversity (including dates extracted from turn text when stored timestamps
 * collide), and timeline anchor extraction in explicit/relative/fallback
 * modes. Adversarial controls prove: single-fact rankings pass through
 * unmodified, rank 0 is never displaced, maxPerSession is enforced, novelty
 * cannot promote irrelevant candidates over relevant ones, ties are
 * deterministic by input index, and inputs/timestamps are never mutated.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_COMPLEMENTARY_TOP_K,
  DEFAULT_DIVERSITY_LAMBDA,
  DEFAULT_MAX_PER_SESSION,
  classifyConversationalCoverageNeed,
  eventDateBucketFromTimestamp,
  extractEventTimelineAnchors,
  extractQueryFacets,
  selectComplementarySessions,
  type ComplementarySessionOptions,
} from "../src/p66-multisession-coverage.ts";

const T = (year: number, monthZeroBased: number, day: number, hour = 0, minute = 0) =>
  Date.UTC(year, monthZeroBased, day, hour, minute, 0, 0);

interface TestCandidate {
  id: string;
  sessionId?: string;
  score?: number;
  content?: string;
  text?: string;
  timestampMs?: number;
  eventDate?: string;
  eventDateBucket?: string;
  metadata?: Record<string, unknown>;
}

function candidate(
  id: string,
  sessionId: string,
  score: number,
  date: string,
  content: string,
): TestCandidate {
  return {
    id,
    sessionId,
    score,
    eventDate: date,
    content,
    timestampMs: T(2025, 0, 1),
  };
}

describe("classifyConversationalCoverageNeed — label-free structural intent", () => {
  test("multi_event_aggregation counts, lists, compares or totals occurrences", () => {
    const queries = [
      "How many times did I visit the clinic?",
      "List all the trips I took this year.",
      "Compare both plumbing quotes.",
      "What is the total amount I spent on repairs?",
      "What did each contractor charge?",
      "Did I pay every invoice on time?",
      "What did I buy across all the bookshops?",
      "How often did I call the dentist?",
      "What is the difference between the two quotes?",
      "List both bank accounts I opened.",
    ];
    for (const query of queries) {
      expect(classifyConversationalCoverageNeed(query), query).toBe(
        "multi_event_aggregation",
      );
    }
  });

  test("temporal_sequence orders, times or tracks change across events", () => {
    const queries = [
      "Did I visit the dentist before or after the move?",
      "How long between the first and latest repair?",
      "What changed after I switched jobs?",
      "Which was earlier, the lease or the car loan?",
      "Since I moved, how has my commute changed?",
      "What did I say before the meeting?",
      "Order the events from earliest to latest.",
      "What happened after the second appointment?",
      "Compare the first vs latest quote.",
      "Has anything changed over time?",
      "What is the timeline of my visits?",
    ];
    for (const query of queries) {
      expect(classifyConversationalCoverageNeed(query), query).toBe(
        "temporal_sequence",
      );
    }
  });

  test("single_fact direct lookups are never widened", () => {
    const queries = [
      "What is my favorite color?",
      "Where did I put the car key?",
      "Who recommended the book?",
      "How much is my monthly rent?",
      "How long is my commute?",
      "What is the retention policy?",
      "When is my next appointment?",
      "What did you say my name was?",
      "",
      "   ",
    ];
    for (const query of queries) {
      expect(classifyConversationalCoverageNeed(query), JSON.stringify(query)).toBe(
        "single_fact",
      );
    }
    expect(
      classifyConversationalCoverageNeed(null as unknown as string),
    ).toBe("single_fact");
  });

  test("extractQueryFacets drops structural cues and keeps topical stems", () => {
    expect(
      extractQueryFacets("How many times did I visit the clinic for my knee?"),
    ).toEqual(["visit", "clinic", "knee"]);
    expect(extractQueryFacets("Compare both plumbing quotes")).toEqual([
      "plumb",
      "quot",
    ]);
    expect(extractQueryFacets("before after since between first latest")).toEqual([]);
  });
});

describe("extractEventTimelineAnchors — pure UTC extraction, no mutation", () => {
  test("extracts ISO dates and datetimes with offsets in chronological order", () => {
    const text =
      "User: I first went on 2024-01-15. Assistant: Then 2024-03-02T09:30:00Z and 2024-03-02T09:30:00+02:00.";
    const anchors = extractEventTimelineAnchors(text, T(2025, 5, 1));
    expect(anchors.map((anchor) => anchor.timestampMs)).toEqual([
      T(2024, 0, 15),
      T(2024, 2, 2, 7, 30),
      T(2024, 2, 2, 9, 30),
    ]);
    expect(anchors.map((anchor) => anchor.granularity)).toEqual([
      "day",
      "minute",
      "minute",
    ]);
    expect(anchors.every((anchor) => anchor.source === "explicit")).toBe(true);
    expect(anchors[0]?.expression).toBe("2024-01-15");
    expect(text.slice(anchors[0]!.start, anchors[0]!.end)).toBe("2024-01-15");
    expect(anchors.map((anchor) => anchor.order)).toEqual([0, 2, 1]);

    // A dated session prefix is itself an explicit chronological anchor.
    const prefixed = extractEventTimelineAnchors(
      "Session 2024-03-02. User: Hello.",
      T(2025, 5, 1),
    );
    expect(prefixed[0]?.timestampMs).toBe(T(2024, 2, 2));
    expect(prefixed[0]?.granularity).toBe("day");
  });

  test("extracts natural-language dates, numeric dates, German months and fallback-year dates", () => {
    const text =
      "On March 12, 2023 I moved; on 15 May 2023 I started work; in July 2023 I travelled; 03/14/2024 and 14/03/2024 were repairs; May 20 was a checkup.";
    const anchors = extractEventTimelineAnchors(text, T(2025, 0, 1));
    expect(anchors.map((anchor) => anchor.timestampMs)).toEqual([
      T(2023, 2, 12),
      T(2023, 4, 15),
      T(2023, 6, 1),
      T(2024, 2, 14),
      T(2024, 2, 14),
      T(2025, 4, 20),
    ]);
    expect(anchors[2]?.granularity).toBe("month");
    expect(anchors[5]?.granularity).toBe("day");
    expect(anchors[5]?.expression).toBe("May 20");

    const german = extractEventTimelineAnchors("Im Mai 2023 war ich in Berlin.", undefined);
    expect(german[0]?.timestampMs).toBe(T(2023, 4, 1));
  });

  test("rejects impossible dates and falls back without inventing a date", () => {
    const fallback = T(2025, 5, 15, 12, 30);
    const invalid = extractEventTimelineAnchors(
      "The invoice was dated 2023-02-30 and nothing else.",
      fallback,
    );
    expect(invalid).toEqual([
      {
        timestampMs: fallback,
        expression: "",
        granularity: "fallback",
        source: "fallback",
        start: 0,
        end: 0,
        order: 0,
      },
    ]);
    expect(extractEventTimelineAnchors("no dates here", undefined)).toEqual([]);
    expect(extractEventTimelineAnchors("no dates here", Number.NaN)).toEqual([]);
    expect(extractEventTimelineAnchors("", fallback)).toHaveLength(1);
  });

  test("resolves relative day/week/month phrases against the fallback instant", () => {
    const fallback = T(2025, 5, 15, 18, 0);
    const anchors = extractEventTimelineAnchors(
      "User: I called yesterday. Assistant: And 3 days ago I visited, last month too.",
      fallback,
    );
    expect(anchors.map((anchor) => anchor.timestampMs)).toEqual([
      T(2025, 4, 15),
      T(2025, 5, 12),
      T(2025, 5, 14),
    ]);
    expect(anchors.every((anchor) => anchor.source === "relative")).toBe(true);
    expect(anchors.every((anchor) => anchor.granularity === "day")).toBe(true);
  });

  test("extraction and bucket helpers do not mutate stored timestamps or text", () => {
    const candidateRecord: TestCandidate = {
      id: "turn-1",
      sessionId: "session-a",
      score: 0.9,
      timestampMs: T(2025, 0, 1),
      content: "User: The visit happened on 2024-03-12.",
    };
    const before = JSON.stringify(candidateRecord);
    const anchors = extractEventTimelineAnchors(
      candidateRecord.content ?? "",
      candidateRecord.timestampMs,
    );
    expect(anchors[0]?.timestampMs).toBe(T(2024, 2, 12));
    expect(JSON.stringify(candidateRecord)).toBe(before);
    expect(candidateRecord.timestampMs).toBe(T(2025, 0, 1));

    selectComplementarySessions(
      [candidateRecord],
      "How long between the first and latest visit?",
      { topK: 5 },
    );
    expect(JSON.stringify(candidateRecord)).toBe(before);
    expect(eventDateBucketFromTimestamp(T(2024, 2, 12, 23, 59))).toBe("2024-03-12");
    expect(eventDateBucketFromTimestamp(Number.NaN)).toBeUndefined();
  });
});

describe("selectComplementarySessions — single-fact pass-through", () => {
  const candidates: TestCandidate[] = [
    candidate("a1", "session-a", 0.99, "2024-01-01", "User: My key is in the blue drawer."),
    candidate("a2", "session-a", 0.98, "2024-01-02", "User: My key is in the blue drawer."),
    candidate("a3", "session-a", 0.97, "2024-01-03", "User: The blue drawer holds my key."),
    candidate("b1", "session-b", 0.80, "2024-02-01", "Assistant: The key is in the blue drawer."),
    candidate("c1", "session-c", 0.70, "2024-03-01", "Assistant: Maybe the key is elsewhere."),
    candidate("d1", "session-d", 0.60, "2024-04-01", "Assistant: Blue drawer."),
  ];

  test("single_fact queries return the exact topK slice with duplicate sessions intact", () => {
    const query = "Where did I put the car key?";
    expect(classifyConversationalCoverageNeed(query)).toBe("single_fact");
    const selected = selectComplementarySessions(candidates, query, {
      topK: 5,
      maxPerSession: 1,
      diversityLambda: 0.9,
    });
    expect(selected).toEqual(candidates.slice(0, 5));
    expect(selected.map((entry) => entry.id)).toEqual(["a1", "a2", "a3", "b1", "c1"]);
    expect(selected[0]).toBe(candidates[0]);
    expect(selected.filter((entry) => entry.sessionId === "session-a")).toHaveLength(3);

    // Options never touch single-fact ranking, including a smaller topK.
    expect(
      selectComplementarySessions(candidates, query, { topK: 3 }).map((entry) => entry.id),
    ).toEqual(["a1", "a2", "a3"]);
    expect(
      selectComplementarySessions(candidates, "How much is my rent?", {
        topK: DEFAULT_COMPLEMENTARY_TOP_K,
      }).map((entry) => entry.id),
    ).toEqual(["a1", "a2", "a3", "b1", "c1"]);
  });

  test("single_fact pass-through does not modify candidate fields", () => {
    const snapshot = JSON.stringify(candidates);
    selectComplementarySessions(candidates, "Who is my dentist?", {
      topK: 5,
      maxPerSession: 1,
      diversityLambda: DEFAULT_DIVERSITY_LAMBDA,
    });
    expect(JSON.stringify(candidates)).toBe(snapshot);
  });
});

describe("selectComplementarySessions — multi-session ALL@5 recovery", () => {
  test("replaces redundant single-session turns with distinct relevant sessions", () => {
    const query = "How many times did I visit the clinic for my knee?";
    expect(classifyConversationalCoverageNeed(query)).toBe("multi_event_aggregation");

    // Naive top-5 is entirely session-a.
    const candidates: TestCandidate[] = [
      candidate("a1", "session-a", 0.99, "2024-01-10", "User: I visited the clinic for my knee."),
      candidate("a2", "session-a", 0.98, "2024-01-10", "User: Another clinic visit for my knee."),
      candidate("a3", "session-a", 0.97, "2024-01-10", "Assistant: You visited the clinic for knee pain."),
      candidate("a4", "session-a", 0.96, "2024-01-10", "User: The clinic checked my knee again."),
      candidate("a5", "session-a", 0.95, "2024-01-10", "Assistant: Your knee clinic visit sounded fine."),
      candidate("b1", "session-b", 0.86, "2024-02-14", "User: I visited the clinic for my knee in February."),
      candidate("c1", "session-c", 0.84, "2024-03-18", "User: The clinic visit for my knee went well."),
      candidate("d1", "session-d", 0.82, "2024-04-22", "User: Another visit to the clinic about my knee."),
      candidate("e1", "session-e", 0.80, "2024-05-27", "User: I had a clinic visit for my knee in May."),
      candidate("f1", "session-f", 0.55, "2024-06-01", "Assistant: Unrelated note about the garden."),
    ];

    const naiveTop5 = candidates.slice(0, 5);
    expect(new Set(naiveTop5.map((entry) => entry.sessionId))).toEqual(
      new Set(["session-a"]),
    );

    const selected = selectComplementarySessions(candidates, query, {
      topK: 5,
      maxPerSession: 1,
      diversityLambda: 0.65,
    });
    expect(selected).toHaveLength(5);
    expect(selected[0]).toBe(candidates[0]);
    expect(selected[0]?.id).toBe("a1");
    expect(selected.map((entry) => entry.sessionId)).toEqual([
      "session-a",
      "session-b",
      "session-c",
      "session-d",
      "session-e",
    ]);
    expect(selected.map((entry) => entry.id)).not.toContain("a2");

    // With the default per-session cap of 2, distinct relevant sessions still
    // beat the higher-scored redundant turns from session-a.
    const defaultSelected = selectComplementarySessions(candidates, query, { topK: 5 });
    expect(defaultSelected[0]).toBe(candidates[0]);
    expect(new Set(defaultSelected.map((entry) => entry.sessionId)).size).toBe(5);
    expect(defaultSelected.map((entry) => entry.id)).toEqual([
      "a1",
      "b1",
      "c1",
      "d1",
      "e1",
    ]);
  });

  test("aggregation encourages complementary query-facet coverage across sessions", () => {
    const query = "Compare both plumbing quotes from Bob and Alice.";
    const candidates: TestCandidate[] = [
      candidate("a1", "session-a", 0.94, "2024-01-01", "User: Bob gave a plumbing quote."),
      candidate("a2", "session-a", 0.93, "2024-01-01", "User: Bob's plumbing quote was high."),
      candidate("a3", "session-a", 0.92, "2024-01-01", "Assistant: That plumbing quote from Bob."),
      candidate("b1", "session-b", 0.86, "2024-01-02", "User: Alice gave a plumbing quote too."),
      candidate("b2", "session-b", 0.84, "2024-01-02", "Assistant: Alice's plumbing quote arrived."),
    ];
    const selected = selectComplementarySessions(candidates, query, {
      topK: 3,
      maxPerSession: 2,
      diversityLambda: 0.65,
    });
    expect(selected[0]).toBe(candidates[0]);
    expect(selected.map((entry) => entry.id)).toContain("b1");
    expect(selected[1]?.id).toBe("b1");
  });

  test("maxPerSession caps a small session pool instead of overfilling it", () => {
    const query = "How many clinic visits did I have for my knee?";
    const candidates: TestCandidate[] = [
      candidate("a1", "session-a", 0.99, "2024-01-01", "Clinic visit for my knee."),
      candidate("a2", "session-a", 0.97, "2024-02-01", "Clinic visit for my knee."),
      candidate("a3", "session-a", 0.95, "2024-03-01", "Clinic visit for my knee."),
      candidate("b1", "session-b", 0.94, "2024-04-01", "Clinic visit for my knee."),
      candidate("b2", "session-b", 0.92, "2024-05-01", "Clinic visit for my knee."),
      candidate("b3", "session-b", 0.90, "2024-06-01", "Clinic visit for my knee."),
    ];
    const selected = selectComplementarySessions(candidates, query, {
      topK: 5,
      maxPerSession: 2,
      diversityLambda: 0.65,
    });
    expect(selected).toHaveLength(4);
    expect(selected.filter((entry) => entry.sessionId === "session-a")).toHaveLength(2);
    expect(selected.filter((entry) => entry.sessionId === "session-b")).toHaveLength(2);
    expect(selected[0]).toBe(candidates[0]);
  });
});

describe("selectComplementarySessions — temporal-sequence date diversity", () => {
  test("top-5 covers distinct chronological event-date buckets", () => {
    const query = "How long between my first clinic visit and my latest clinic visit?";
    expect(classifyConversationalCoverageNeed(query)).toBe("temporal_sequence");

    const candidates: TestCandidate[] = [
      candidate("jan-1", "session-a", 0.99, "2024-01-15", "First clinic visit for my knee."),
      candidate("jan-2", "session-b", 0.98, "2024-01-15", "Another clinic visit in January for my knee."),
      candidate("jan-3", "session-c", 0.97, "2024-01-15", "Assistant: January clinic visit for your knee."),
      candidate("mar-1", "session-d", 0.86, "2024-03-20", "Clinic visit for my knee in March."),
      candidate("jun-1", "session-e", 0.84, "2024-06-10", "Clinic visit for my knee in June."),
      candidate("sep-1", "session-f", 0.82, "2024-09-05", "Clinic visit for my knee in September."),
      candidate("dec-1", "session-g", 0.80, "2024-12-12", "Clinic visit for my knee in December."),
    ];

    const selected = selectComplementarySessions(candidates, query, {
      topK: 5,
      maxPerSession: 2,
      diversityLambda: 0.65,
    });
    expect(selected).toHaveLength(5);
    expect(selected[0]).toBe(candidates[0]);
    const dateBuckets = selected.map((entry) => entry.eventDate);
    expect(new Set(dateBuckets).size).toBe(5);
    expect(dateBuckets).toContain("2024-03-20");
    expect(dateBuckets).toContain("2024-12-12");
  });

  test("uses explicit anchors inside turn text even when stored timestamps collide", () => {
    const query = "How long between the first and latest clinic visit for my knee?";
    const sameStoredTimestamp = T(2025, 0, 1, 12, 0);
    const entries: TestCandidate[] = [
      {
        id: "feb-1",
        sessionId: "one-long-thread",
        score: 0.99,
        timestampMs: sameStoredTimestamp,
        content: "Session 2024-02-10. User: Clinic visit for my knee.",
      },
      {
        id: "feb-2",
        sessionId: "one-long-thread",
        score: 0.98,
        timestampMs: sameStoredTimestamp,
        content: "Session 2024-02-10. User: Another clinic visit for my knee.",
      },
      {
        id: "feb-3",
        sessionId: "one-long-thread",
        score: 0.97,
        timestampMs: sameStoredTimestamp,
        content: "Session 2024-02-10. Assistant: Clinic visit for knee pain.",
      },
      {
        id: "apr",
        sessionId: "one-long-thread",
        score: 0.86,
        timestampMs: sameStoredTimestamp,
        content: "Session 2024-04-18. User: Clinic visit for my knee.",
      },
      {
        id: "jun",
        sessionId: "one-long-thread",
        score: 0.84,
        timestampMs: sameStoredTimestamp,
        content: "Session 2024-06-22. User: Clinic visit for my knee.",
      },
      {
        id: "aug",
        sessionId: "one-long-thread",
        score: 0.82,
        timestampMs: sameStoredTimestamp,
        content: "Session 2024-08-30. User: Clinic visit for my knee.",
      },
      {
        id: "oct",
        sessionId: "one-long-thread",
        score: 0.80,
        timestampMs: sameStoredTimestamp,
        content: "Session 2024-10-04. User: Clinic visit for my knee.",
      },
    ];
    const snapshot = JSON.stringify(entries);
    const selected = selectComplementarySessions(entries, query, {
      topK: 5,
      maxPerSession: 5,
      diversityLambda: 0.65,
    });
    expect(selected[0]?.id).toBe("feb-1");
    expect(new Set(selected.map((entry) => entry.id))).toEqual(
      new Set(["feb-1", "apr", "jun", "aug", "oct"]),
    );
    expect(selected.map((entry) => entry.content)).not.toContain(
      "Session 2024-02-10. User: Another clinic visit for my knee.",
    );
    // Stored ingestion timestamps and all candidate fields remain untouched.
    expect(JSON.stringify(entries)).toBe(snapshot);
    expect(entries.every((entry) => entry.timestampMs === sameStoredTimestamp)).toBe(true);
  });

  test("honors an explicit eventDateBucket field directly", () => {
    const query = "Order my clinic visits for my knee from earliest to latest.";
    const candidates: TestCandidate[] = [
      {
        id: "early",
        sessionId: "s1",
        score: 0.9,
        eventDateBucket: "2024-01-01",
        content: "Clinic visit for my knee.",
      },
      {
        id: "dup",
        sessionId: "s2",
        score: 0.88,
        eventDateBucket: "2024-01-01",
        content: "Clinic visit for my knee.",
      },
      {
        id: "late",
        sessionId: "s3",
        score: 0.8,
        eventDateBucket: "2024-09-01",
        content: "Clinic visit for my knee.",
      },
    ];
    const selected = selectComplementarySessions(candidates, query, {
      topK: 2,
      maxPerSession: 1,
      diversityLambda: 0.65,
    });
    expect(selected.map((entry) => entry.id)).toEqual(["early", "late"]);
  });
});

describe("selectComplementarySessions — adversarial controls", () => {
  test("rank 0 is never displaced even when its score is lowest", () => {
    const query = "How many times did I visit the clinic for my knee?";
    const candidates: TestCandidate[] = [
      candidate("rank0", "session-a", 0.01, "2024-01-01", "Clinic visit for my knee."),
      candidate("rank1", "session-b", 0.99, "2024-02-01", "Clinic visit for my knee."),
      candidate("rank2", "session-c", 0.98, "2024-03-01", "Clinic visit for my knee."),
    ];
    const selected = selectComplementarySessions(candidates, query, {
      topK: 3,
      maxPerSession: 1,
      diversityLambda: 0.9,
    });
    expect(selected[0]).toBe(candidates[0]);
    expect(selected[0]?.id).toBe("rank0");
    expect(selected).toHaveLength(3);
  });

  test("session novelty cannot promote an irrelevant candidate over a relevant one", () => {
    const query = "How many times did I visit the clinic for my knee?";
    const candidates: TestCandidate[] = [
      candidate("a1", "session-a", 1.0, "2024-01-10", "Clinic visit for my knee."),
      candidate("a2", "session-a", 0.95, "2024-01-10", "Clinic visit for my knee."),
      candidate("irrelevant", "session-z", 0.05, "2024-09-09", "Unrelated note about garden tomatoes."),
    ];
    const selected = selectComplementarySessions(candidates, query, {
      topK: 2,
      maxPerSession: 2,
      diversityLambda: 0.9,
    });
    expect(selected.map((entry) => entry.id)).toEqual(["a1", "a2"]);
    expect(selected.map((entry) => entry.id)).not.toContain("irrelevant");
  });

  test("deterministic tie-breaking follows input index for equal objective values", () => {
    const query = "How many times did I visit the clinic for my knee?";
    const candidates: TestCandidate[] = [
      candidate("first", "session-a", 0.9, "2024-01-01", "Clinic visit for my knee."),
      candidate("second", "session-b", 0.9, "2024-02-01", "Clinic visit for my knee."),
      candidate("third", "session-c", 0.9, "2024-03-01", "Clinic visit for my knee."),
      candidate("fourth", "session-d", 0.9, "2024-04-01", "Clinic visit for my knee."),
    ];
    const options: ComplementarySessionOptions = {
      topK: 3,
      maxPerSession: 1,
      diversityLambda: 0.65,
    };
    const firstRun = selectComplementarySessions(candidates, query, options);
    const secondRun = selectComplementarySessions(candidates, query, options);
    expect(firstRun.map((entry) => entry.id)).toEqual(["first", "second", "third"]);
    expect(secondRun.map((entry) => entry.id)).toEqual(firstRun.map((entry) => entry.id));
    expect(firstRun).toEqual(secondRun);
    // Input order is never mutated.
    expect(candidates.map((entry) => entry.id)).toEqual([
      "first",
      "second",
      "third",
      "fourth",
    ]);
  });

  test("supports container input shapes: missing fields, metadata, strings and empty lists", () => {
    const query = "Compare both clinic visits for my knee.";
    const candidates = [
      { content: "Clinic visit for my knee.", metadata: { sessionId: "meta-a" } },
      { text: "Clinic visit for my knee.", session_id: "meta-b", timestamp: T(2024, 3, 1) },
      { snippet: "Clinic visit for my knee.", id: "id-only", score: "0.8" },
    ];
    const selected = selectComplementarySessions(candidates, query, {
      topK: 3,
      maxPerSession: 1,
      diversityLambda: 0.65,
    });
    expect(selected).toHaveLength(3);
    expect(selected[0]).toBe(candidates[0]);
    expect(selected[1]).toBe(candidates[1]);
    expect(selected[2]).toBe(candidates[2]);

    expect(selectComplementarySessions([], query, { topK: 5 })).toEqual([]);
    expect(selectComplementarySessions(candidates, query, { topK: 0 })).toEqual([]);
    expect(selectComplementarySessions(candidates, query, { topK: -3 })).toEqual([]);
    expect(
      selectComplementarySessions(candidates, query, {
        topK: Number.NaN,
        maxPerSession: Number.NaN,
        diversityLambda: Number.NaN,
      }),
    ).toHaveLength(3);
  });
});
