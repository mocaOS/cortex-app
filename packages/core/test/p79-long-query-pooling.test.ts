import { describe, expect, test } from "bun:test";

import {
  P79_LONG_QUERY_POOLING_SCHEMA,
  poolBoundedQueryTokens,
  stratifyQueryProfile,
} from "../src/p79-long-query-pooling.ts";

describe("stratifyQueryProfile", () => {
  test("exposes the long-query pooling schema constant", () => {
    expect(P79_LONG_QUERY_POOLING_SCHEMA).toBe(
      "cortex/p79-long-query-pooling@1",
    );
  });

  test("stratifies short, medium and long token counts", () => {
    expect(stratifyQueryProfile("alpha beta gamma").lengthBucket).toBe("short");
    expect(
      stratifyQueryProfile(
        "one two three four five six seven eight",
      ).lengthBucket,
    ).toBe("short");
    expect(
      stratifyQueryProfile(
        "one two three four five six seven eight nine",
      ).lengthBucket,
    ).toBe("medium");
    expect(
      stratifyQueryProfile(Array.from({ length: 24 }, (_, i) => `t${i}`).join(" "))
        .lengthBucket,
    ).toBe("medium");
    expect(
      stratifyQueryProfile(Array.from({ length: 25 }, (_, i) => `t${i}`).join(" "))
        .lengthBucket,
    ).toBe("long");
  });

  test("tokenizes lowercased Unicode alphanumeric words", () => {
    const profile = stratifyQueryProfile("Café CAFÉ 数据 über-über 42");
    expect(profile.schema).toBe(P79_LONG_QUERY_POOLING_SCHEMA);
    expect(profile.tokenCount).toBe(6);
    expect(profile.uniqueTokenCount).toBe(4);
  });

  test("computes repetition ratio and information density", () => {
    const profile = stratifyQueryProfile("alpha alpha alpha beta beta gamma");
    expect(profile.tokenCount).toBe(6);
    expect(profile.uniqueTokenCount).toBe(3);
    expect(profile.repetitionRatio).toBeCloseTo(0.5, 10);
    expect(profile.informationDensity).toBeCloseTo(0.5, 10);
  });

  test("returns zero ratios for an empty or punctuation-only query", () => {
    const profile = stratifyQueryProfile(" -- ... !! ");
    expect(profile.tokenCount).toBe(0);
    expect(profile.uniqueTokenCount).toBe(0);
    expect(profile.repetitionRatio).toBe(0);
    expect(profile.informationDensity).toBe(0);
    expect(profile.lengthBucket).toBe("short");
  });
});

describe("poolBoundedQueryTokens", () => {
  test("returns all unique tokens in order when within the default budget", () => {
    const result = poolBoundedQueryTokens("Alpha beta alpha gamma delta");
    expect(result.schema).toBe(P79_LONG_QUERY_POOLING_SCHEMA);
    expect(result.maxTokens).toBe(32);
    expect(result.tokens).toEqual(["alpha", "beta", "gamma", "delta"]);
    expect(result.truncatedCount).toBe(0);
    expect(result.endTermPreserved).toBe(true);
    expect(result.paddingArtifactDetected).toBe(false);
    expect(result.stratification.tokenCount).toBe(5);
    expect(result.stratification.uniqueTokenCount).toBe(4);
  });

  test("handles empty queries safely", () => {
    const result = poolBoundedQueryTokens("");
    expect(result.tokens).toEqual([]);
    expect(result.truncatedCount).toBe(0);
    expect(result.endTermPreserved).toBe(false);
    expect(result.paddingArtifactDetected).toBe(false);
  });

  test("always reserves the first two and last four unique tokens when truncating", () => {
    const query = Array.from({ length: 15 }, (_, i) => `term${i}`).join(" ");
    const result = poolBoundedQueryTokens(query, { maxTokens: 8 });

    expect(result.tokens).toHaveLength(8);
    expect(result.truncatedCount).toBe(7);
    expect(result.endTermPreserved).toBe(true);
    expect(result.tokens).toContain("term0");
    expect(result.tokens).toContain("term1");
    expect(result.tokens).toContain("term11");
    expect(result.tokens).toContain("term12");
    expect(result.tokens).toContain("term13");
    expect(result.tokens).toContain("term14");
    // Output preserves original order.
    expect(result.tokens).toEqual([...result.tokens].sort(
      (a, b) => Number(a.slice(4)) - Number(b.slice(4)),
    ));
  });

  test("fills remaining slots with highest-IDF interior tokens", () => {
    const query = Array.from({ length: 12 }, (_, i) => `t${i}`).join(" ");
    const idfMap: Record<string, number> = {
      t0: 0.1,
      t1: 0.1,
      t2: 1.0,
      t3: 5.0,
      t4: 2.0,
      t5: 4.0,
      t8: 0.1,
      t9: 0.1,
      t10: 0.1,
      t11: 0.1,
    };
    const result = poolBoundedQueryTokens(query, { maxTokens: 8, idfMap });
    expect(result.tokens).toEqual(["t0", "t1", "t3", "t5", "t8", "t9", "t10", "t11"]);
    expect(result.endTermPreserved).toBe(true);
    expect(result.truncatedCount).toBe(4);
  });

  test("falls back to longest informative interior tokens without an IDF map", () => {
    const query =
      "a b pp qqzzzzzzzz qqqqq rrrrrrrrrr sssssssss t u v w";
    const result = poolBoundedQueryTokens(query, { maxTokens: 8 });
    expect(result.tokens).toEqual([
      "a",
      "b",
      "qqzzzzzzzz",
      "rrrrrrrrrr",
      "t",
      "u",
      "v",
      "w",
    ]);
  });

  test("defaults to a 32-token bound for long queries", () => {
    const query = Array.from({ length: 50 }, (_, i) => `w${i}`).join(" ");
    const result = poolBoundedQueryTokens(query);
    expect(result.maxTokens).toBe(32);
    expect(result.tokens).toHaveLength(32);
    expect(result.truncatedCount).toBe(18);
    expect(result.endTermPreserved).toBe(true);
    expect(result.tokens).toContain("w0");
    expect(result.tokens).toContain("w1");
    expect(result.tokens.slice(-4)).toEqual(["w46", "w47", "w48", "w49"]);
  });

  test("flags padded short queries as repetition artifacts", () => {
    const padded = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? "alpha" : "beta",
    ).join(" ");
    const result = poolBoundedQueryTokens(padded);
    expect(result.stratification.tokenCount).toBe(20);
    expect(result.stratification.repetitionRatio).toBeGreaterThanOrEqual(0.35);
    expect(result.paddingArtifactDetected).toBe(true);
    expect(result.tokens).toEqual(["alpha", "beta"]);
  });

  test("does not flag repetitive short queries below the padding threshold", () => {
    const result = poolBoundedQueryTokens("alpha alpha alpha beta beta beta");
    expect(result.stratification.repetitionRatio).toBeCloseTo(0.6667, 3);
    expect(result.paddingArtifactDetected).toBe(false);
  });

  test("keeps the decisive end term even under very small budgets", () => {
    const query = "a b c d e decisive";
    const result = poolBoundedQueryTokens(query, { maxTokens: 4 });
    expect(result.tokens).toHaveLength(4);
    expect(result.endTermPreserved).toBe(true);
    expect(result.tokens).toContain("decisive");
  });
});
