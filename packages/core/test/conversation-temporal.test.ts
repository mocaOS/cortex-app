/**
 * Pure conversational-memory scoring and zero-LLM temporal intent parsing:
 * turn parsing, role salience, local turn-window scoring, filler suppression,
 * explicit calendar windows, relative cues and negative controls.
 */

import { describe, expect, test } from "bun:test";

import {
  conversationExpansionTokens,
  isConversationalMemoryQuery,
  isConversationalTranscript,
  parseConversationTurns,
  scoreConversationRecall,
} from "../src/conversation.ts";
import {
  isMultiSessionAggregationQuery,
  monthName,
  parseTemporalIntent,
  temporalIntentMatchesDate,
} from "../src/temporal.ts";

const NOW = Date.UTC(2025, 5, 15);

describe("conversation — turn parsing", () => {
  test("parses User / Assistant / Human / bracketed turns in order", () => {
    const turns = parseConversationTurns(
      "User: Where did I park the car?\nAssistant: That sounds good.\nUser: I parked the car near the station.",
    );
    expect(turns).toEqual([
      { role: "user", content: "Where did I park the car?" },
      { role: "assistant", content: "That sounds good." },
      { role: "user", content: "I parked the car near the station." },
    ]);

    const compact = parseConversationTurns(
      "[user] My favorite tea is mint.\n[assistant] Mint tea is soothing.",
    );
    expect(compact).toEqual([
      { role: "user", content: "My favorite tea is mint." },
      { role: "assistant", content: "Mint tea is soothing." },
    ]);

    // A dated/title prefix before the first marker and continuation lines.
    const prefixed = parseConversationTurns(
      "Session 2024-01-15. Human: I live in Lisbon.\nAssistant: That is\nlovely.\nBot: Anything else?",
    );
    expect(prefixed).toEqual([
      { role: "user", content: "I live in Lisbon." },
      {
        role: "assistant",
        content: "That is lovely.",
      },
      { role: "assistant", content: "Anything else?" },
    ]);
  });

  test("negative controls: plain prose, empty input and single-turn text", () => {
    expect(parseConversationTurns("The policy keeps records for seven years.")).toEqual([]);
    expect(parseConversationTurns("")).toEqual([]);
    expect(
      parseConversationTurns("User: Only one turn here with a fact."),
    ).toEqual([{ role: "user", content: "Only one turn here with a fact." }]);
    expect(isConversationalTranscript("The policy keeps records.")).toBe(false);
    expect(isConversationalTranscript("")).toBe(false);
    expect(isConversationalTranscript("User: only one turn")).toBe(false);
    expect(
      isConversationalTranscript(
        "User: Hello there.\nAssistant: Hello back.",
      ),
    ).toBe(true);
  });
});

describe("conversation — query cues and thesaurus expansion", () => {
  test("isConversationalMemoryQuery recognises personal/you questions only", () => {
    expect(isConversationalMemoryQuery("What did I eat for breakfast?")).toBe(true);
    expect(isConversationalMemoryQuery("Where did you put the file?")).toBe(true);
    expect(isConversationalMemoryQuery("Can you remind me of my appointment?")).toBe(true);
    expect(isConversationalMemoryQuery("What is the retention policy?")).toBe(false);
    expect(isConversationalMemoryQuery("Where did the meeting happen?")).toBe(false);
    expect(isConversationalMemoryQuery("")).toBe(false);
  });

  test("conversationExpansionTokens expands concepts and excludes primary tokens", () => {
    const recipe = conversationExpansionTokens("recipe");
    expect(recipe).toContain("meal");
    expect(recipe).toContain("cook");
    expect(recipe).not.toContain("recipe");
    expect(recipe.length).toBeLessThanOrEqual(48);
    expect(new Set(recipe).size).toBe(recipe.length);

    // Unknown words and pure stopwords produce no expansion.
    expect(conversationExpansionTokens("quasar")).toEqual([]);
    expect(conversationExpansionTokens("the and of")).toEqual([]);
    expect(conversationExpansionTokens("")).toEqual([]);
  });
});

describe("conversation — local turn-window scoring and role salience", () => {
  test("non-transcripts and irrelevant transcripts score zero", () => {
    expect(
      scoreConversationRecall("Where did I park the car?", "A prose passage about parking."),
    ).toEqual({
      transcript: false,
      score: 0,
      primaryCoverage: 0,
      bestRole: "other",
    });

    const filler = scoreConversationRecall(
      "Where did I park the car?",
      "User: The weather is nice.\nAssistant: Unrelated filler about books and music.",
    );
    expect(filler.transcript).toBe(true);
    expect(filler.score).toBe(0);
    expect(filler.bestRole).toBe("other");

    const stopwordQuery = scoreConversationRecall(
      "the and of",
      "User: Hello there.\nAssistant: Hello back.",
    );
    expect(stopwordQuery.transcript).toBe(true);
    expect(stopwordQuery.score).toBe(0);
  });

  test("user-stated facts outrank identical assistant-stated facts for a first-person query", () => {
    const query = "Where did the meeting happen?";
    const assistantFact = scoreConversationRecall(
      query,
      "User: Hello there.\nAssistant: The meeting happened in Lisbon.",
    );
    const userFact = scoreConversationRecall(
      query,
      "Assistant: Hello there.\nUser: The meeting happened in Lisbon.",
    );
    expect(assistantFact.bestRole).toBe("assistant");
    expect(userFact.bestRole).toBe("user");
    expect(assistantFact.score).toBeGreaterThan(0.8);
    expect(userFact.score).toBeGreaterThan(assistantFact.score);
    expect(userFact.score).toBeLessThanOrEqual(1);
    expect(userFact.primaryCoverage).toBeGreaterThan(assistantFact.primaryCoverage - 0.001);
  });

  test("filler assistant turns are suppressed while a decisive user turn wins", () => {
    const query = "Where did I park the car?";
    const result = scoreConversationRecall(
      query,
      "User: Where did I park the car?\nAssistant: That sounds good.\nUser: I parked the car near the station.\nAssistant: The weather is nice today.",
    );
    expect(result.transcript).toBe(true);
    expect(result.bestRole).toBe("user");
    expect(result.score).toBeGreaterThan(0.95);
    expect(result.primaryCoverage).toBe(1);
  });

  test("local turn-window scoring is not diluted by long earlier filler", () => {
    const query = "Where did the meeting happen?";
    const longFiller = Array.from(
      { length: 40 },
      (_, index) => `filler sentence ${index} about ordinary things.`,
    ).join(" ");
    const result = scoreConversationRecall(
      query,
      `User: Hello.\nAssistant: ${longFiller} The meeting happened in Lisbon.`,
    );
    expect(result.transcript).toBe(true);
    expect(result.bestRole).toBe("assistant");
    expect(result.score).toBeGreaterThan(0.8);
    expect(result.primaryCoverage).toBe(1);
  });

  test("assistant-recall queries prioritize the assistant turn", () => {
    const result = scoreConversationRecall(
      "What did you recommend for dinner?",
      "User: Pizza night was great.\nAssistant: I recommend dinner at the bistro.",
    );
    expect(result.transcript).toBe(true);
    expect(result.bestRole).toBe("assistant");
    expect(result.score).toBe(1);
  });

  test("role-union coverage combines facts spread across several user turns", () => {
    const query = "What accessories did I buy for my phone?";
    const result = scoreConversationRecall(
      query,
      "User: I bought a phone case.\nUser: I also bought a charger for the phone.",
    );
    expect(result.transcript).toBe(true);
    expect(result.bestRole).toBe("user");
    expect(result.score).toBeGreaterThan(0.65);
    expect(result.primaryCoverage).toBeGreaterThan(0);
  });
});

describe("temporal — explicit calendar anchors", () => {
  test("year, month-year, day-month-year, ISO day and numeric month windows", () => {
    const year = parseTemporalIntent("What changed in 2019?", NOW);
    expect(year.hasCue).toBe(true);
    expect(year.targetStartMs).toBe(Date.UTC(2019, 0, 1));
    expect(year.targetEndMs).toBe(Date.UTC(2019, 11, 31, 23, 59, 59, 999));
    expect(year.preferRecent).toBe(false);
    expect(year.preferOlder).toBe(false);

    const monthYear = parseTemporalIntent("What happened in May 2023?", NOW);
    expect(monthYear.hasCue).toBe(true);
    expect(monthYear.targetStartMs).toBe(Date.UTC(2023, 4, 1));
    expect(monthYear.targetEndMs).toBe(Date.UTC(2023, 4, 31, 23, 59, 59, 999));

    for (const query of ["May 12, 2023", "12 May 2023", "2023-05-12", "2023/05/12"]) {
      const day = parseTemporalIntent(query, NOW);
      expect(day.targetStartMs, query).toBe(Date.UTC(2023, 4, 12));
      expect(day.targetEndMs, query).toBe(Date.UTC(2023, 4, 12, 23, 59, 59, 999));
    }

    const numericMonth = parseTemporalIntent("2023-05 report", NOW);
    expect(numericMonth.targetStartMs).toBe(Date.UTC(2023, 4, 1));

    const germanMonth = parseTemporalIntent("Was passierte im Mai 2023?", NOW);
    expect(germanMonth.targetStartMs).toBe(Date.UTC(2023, 4, 1));
  });

  test("bare month, month-day and weekday anchors populate target fields", () => {
    const bareMonth = parseTemporalIntent("What happened in March?", NOW);
    expect(bareMonth.targetMonth).toBe(2);
    expect(bareMonth.targetStartMs).toBeUndefined();
    expect(bareMonth.hasCue).toBe(true);

    const monthDay = parseTemporalIntent("March 15th events", NOW);
    expect(monthDay.targetMonth).toBe(2);
    expect(monthDay.targetDay).toBe(15);
    expect(monthDay.hasCue).toBe(true);

    const weekday = parseTemporalIntent("What did we do on Tuesday?", NOW);
    expect(weekday.targetWeekday).toBe(2);
    expect(weekday.hasCue).toBe(true);

    const lastFriday = parseTemporalIntent("last Friday", NOW);
    expect(lastFriday.targetWeekday).toBe(5);
    expect(lastFriday.hasCue).toBe(true);
  });

  test("relative recency and historical cues parse bilingually", () => {
    for (const query of [
      "What is the current rent?",
      "the latest policy",
      "as of today",
      "these days",
      "Was ist aktuell?",
    ]) {
      const intent = parseTemporalIntent(query, NOW);
      expect(intent.preferRecent, query).toBe(true);
      expect(intent.hasCue, query).toBe(true);
    }
    for (const query of [
      "the original address",
      "previously known name",
      "used to live there",
      "ursprünglich geplant",
    ]) {
      const intent = parseTemporalIntent(query, NOW);
      expect(intent.preferOlder, query).toBe(true);
      expect(intent.hasCue, query).toBe(true);
    }
  });

  test("explicit period coexists with recency wording and wins for dates", () => {
    const intent = parseTemporalIntent("What is the latest policy from May 2023?", NOW);
    expect(intent.preferRecent).toBe(true);
    expect(intent.targetStartMs).toBe(Date.UTC(2023, 4, 1));
    expect(intent.targetEndMs).toBe(Date.UTC(2023, 4, 31, 23, 59, 59, 999));
  });

  test("negative controls: non-temporal prose, durations, implausible years and word fragments", () => {
    for (const query of [
      "What is the retention policy?",
      "How many records were archived?",
      "version v2.1.5 release",
      "room 404",
      "nowhere in particular",
      "knowledge management",
      "What is the budget for the Harborlight Bridge inspection?",
    ]) {
      const intent = parseTemporalIntent(query, NOW);
      expect(intent.hasCue, query).toBe(false);
      expect(intent.preferRecent, query).toBe(false);
      expect(intent.preferOlder, query).toBe(false);
      expect(intent.targetStartMs, query).toBeUndefined();
      expect(intent.targetMonth, query).toBeUndefined();
      expect(intent.targetWeekday, query).toBeUndefined();
    }

    // "first" followed by a quantity is a duration, not an ordering cue.
    const durationFirst = parseTemporalIntent("in the first three months", NOW);
    expect(durationFirst.preferOlder).toBe(false);
    expect(durationFirst.hasCue).toBe(false);

    // A year beyond now+2 is rejected as an anchor.
    const future = parseTemporalIntent("in 2099", NOW);
    expect(future.hasCue).toBe(false);
    expect(future.targetStartMs).toBeUndefined();
  });
});

describe("temporal — temporalIntentMatchesDate and aggregation queries", () => {
  test("matches explicit windows, recurring month/day and weekday anchors", () => {
    const inMay2023 = parseTemporalIntent("May 2023", NOW);
    expect(temporalIntentMatchesDate(Date.UTC(2023, 4, 15), inMay2023)).toBe(true);
    expect(temporalIntentMatchesDate(Date.UTC(2023, 4, 1), inMay2023)).toBe(true);
    expect(temporalIntentMatchesDate(Date.UTC(2023, 4, 31, 23, 59, 59, 999), inMay2023)).toBe(
      true,
    );
    expect(temporalIntentMatchesDate(Date.UTC(2023, 5, 1), inMay2023)).toBe(false);
    expect(temporalIntentMatchesDate(Date.UTC(2022, 4, 15), inMay2023)).toBe(false);

    const march15 = parseTemporalIntent("March 15", NOW);
    expect(temporalIntentMatchesDate(Date.UTC(2024, 2, 15), march15)).toBe(true);
    expect(temporalIntentMatchesDate(Date.UTC(2024, 2, 16), march15)).toBe(false);
    expect(temporalIntentMatchesDate(Date.UTC(2024, 3, 15), march15)).toBe(false);

    const sunday = parseTemporalIntent("on Sunday", NOW);
    expect(temporalIntentMatchesDate(Date.UTC(2024, 0, 7), sunday)).toBe(true); // Sunday
    expect(temporalIntentMatchesDate(Date.UTC(2024, 0, 8), sunday)).toBe(false); // Monday
  });

  test("negative controls: no explicit anchor, non-finite timestamps", () => {
    const recentOnly = parseTemporalIntent("What is the current policy?", NOW);
    expect(recentOnly.hasCue).toBe(true);
    expect(temporalIntentMatchesDate(Date.UTC(2024, 0, 1), recentOnly)).toBe(false);
    expect(temporalIntentMatchesDate(Number.NaN, recentOnly)).toBe(false);
    expect(
      temporalIntentMatchesDate(Number.POSITIVE_INFINITY, parseTemporalIntent("2023", NOW)),
    ).toBe(false);
    expect(temporalIntentMatchesDate(Date.UTC(2023, 0, 1), parseTemporalIntent("2023", NOW))).toBe(
      true,
    );
  });

  test("isMultiSessionAggregationQuery flags totals/comparisons/order and not single facts", () => {
    for (const query of [
      "How many times did I visit the clinic?",
      "How much did the trip cost in total?",
      "What is the difference between the two quotes?",
      "Which one is older?",
      "Order the events from earliest to latest.",
      "combined spend across both accounts",
    ]) {
      expect(isMultiSessionAggregationQuery(query), query).toBe(true);
    }
    for (const query of [
      "What is my favorite color?",
      "Where did I put the key?",
      "Who recommended the book?",
      "What is the retention policy?",
      "",
    ]) {
      expect(isMultiSessionAggregationQuery(query), query).toBe(false);
    }
  });

  test("monthName is bounded and deterministic", () => {
    expect(monthName(0)).toBe("january");
    expect(monthName(4)).toBe("may");
    expect(monthName(11)).toBe("december");
    expect(monthName(-1)).toBe("");
    expect(monthName(12)).toBe("");
  });
});
