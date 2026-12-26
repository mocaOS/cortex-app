/**
 * Independent negative/failure controls for long-query token pooling.
 *
 * Imports only the frozen contract symbols from
 * "../src/p79-long-query-pooling.ts".
 *
 * Focus:
 *   1. A short query padded with 30 repeated filler words must be flagged as
 *      a padding artifact with stratification.repetitionRatio >= 0.35 while
 *      the original unique query terms survive pooling.
 *   2. A tight maxTokens budget on the padded query must report truncation
 *      while preserving the padded-query stratification/detection signal.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_LONG_QUERY_POOLING_SCHEMA,
  poolBoundedQueryTokens,
  stratifyQueryProfile,
  type PooledQueryTokens,
  type QueryStratification,
} from "../src/p79-long-query-pooling.ts";

const SHORT_QUERY = "alpha beta gamma";
const ORIGINAL_UNIQUE_TERMS = ["alpha", "beta", "gamma"] as const;
const FILLER_WORD = "filler";
const FILLER_REPEATS = 30;
const PADDED_QUERY = [
  SHORT_QUERY,
  ...Array.from({ length: FILLER_REPEATS }, () => FILLER_WORD),
].join(" ");

function expectLongQuerySchema(value: {
  schema: string;
}): void {
  expect(value.schema).toBe(P79_LONG_QUERY_POOLING_SCHEMA);
  expect(value.schema).toBe("cortex/p79-long-query-pooling@1");
}

function expectPooledSchema(pooled: PooledQueryTokens): void {
  expectLongQuerySchema(pooled);
  expectLongQuerySchema(pooled.stratification);
}

function expectProfileSchema(profile: QueryStratification): void {
  expectLongQuerySchema(profile);
  expect(["short", "medium", "long"]).toContain(profile.lengthBucket);
  expect(profile.tokenCount).toBeGreaterThanOrEqual(0);
  expect(profile.uniqueTokenCount).toBeGreaterThanOrEqual(0);
  expect(profile.uniqueTokenCount).toBeLessThanOrEqual(profile.tokenCount);
  expect(profile.repetitionRatio).toBeGreaterThanOrEqual(0);
  expect(profile.repetitionRatio).toBeLessThanOrEqual(1);
  expect(Number.isFinite(profile.informationDensity)).toBe(true);
  expect(profile.informationDensity).toBeGreaterThanOrEqual(0);
}

function tokenSet(tokens: readonly string[]): Set<string> {
  return new Set(tokens.map((token) => token.toLowerCase()));
}

function expectOriginalTermsIntact(tokens: readonly string[]): void {
  const present = tokenSet(tokens);
  for (const term of ORIGINAL_UNIQUE_TERMS) {
    expect(present.has(term)).toBe(true);
  }
}

describe("p79-long-query-pooling independent negative controls", () => {
  test("unpadded short query is not flagged as a padding artifact", () => {
    const profile = stratifyQueryProfile(SHORT_QUERY);
    expectProfileSchema(profile);
    expect(profile.tokenCount).toBe(3);
    expect(profile.uniqueTokenCount).toBe(3);
    expect(profile.repetitionRatio).toBeLessThan(0.35);
    expect(profile.lengthBucket).toBe("short");

    const pooled = poolBoundedQueryTokens(SHORT_QUERY);
    expectPooledSchema(pooled);
    expect(pooled.maxTokens).toBeGreaterThan(0);
    expect(pooled.paddingArtifactDetected).toBe(false);
    expect(pooled.stratification.repetitionRatio).toBeLessThan(0.35);
    expect(pooled.truncatedCount).toBe(0);
    expect([...pooled.tokens].sort()).toEqual([...ORIGINAL_UNIQUE_TERMS].sort());
  });

  test("30 repeated filler words trigger padding artifact and keep original unique terms", () => {
    const paddedProfile = stratifyQueryProfile(PADDED_QUERY);
    expectProfileSchema(paddedProfile);
    expect(paddedProfile.tokenCount).toBe(
      ORIGINAL_UNIQUE_TERMS.length + FILLER_REPEATS,
    );
    expect(paddedProfile.uniqueTokenCount).toBeLessThanOrEqual(
      ORIGINAL_UNIQUE_TERMS.length + 1,
    );
    expect(paddedProfile.repetitionRatio).toBeGreaterThanOrEqual(0.35);
    expect(paddedProfile.lengthBucket).not.toBe("short");

    const shortProfile = stratifyQueryProfile(SHORT_QUERY);
    expect(paddedProfile.informationDensity).toBeLessThan(
      shortProfile.informationDensity,
    );

    const defaultPooled = poolBoundedQueryTokens(PADDED_QUERY);
    expectPooledSchema(defaultPooled);
    expect(defaultPooled.paddingArtifactDetected).toBe(true);
    expect(defaultPooled.stratification.repetitionRatio).toBeGreaterThanOrEqual(
      0.35,
    );
    expect(defaultPooled.stratification.tokenCount).toBe(
      paddedProfile.tokenCount,
    );
    expectOriginalTermsIntact(defaultPooled.tokens);

    const boundedPooled = poolBoundedQueryTokens(PADDED_QUERY, {
      maxTokens: 8,
      idfMap: {
        alpha: 4.5,
        beta: 4.0,
        gamma: 3.5,
        [FILLER_WORD]: 0.25,
      },
    });
    expectPooledSchema(boundedPooled);
    expect(boundedPooled.maxTokens).toBe(8);
    expect(boundedPooled.tokens.length).toBeLessThanOrEqual(8);
    expect(boundedPooled.paddingArtifactDetected).toBe(true);
    expect(boundedPooled.stratification.repetitionRatio).toBeGreaterThanOrEqual(
      0.35,
    );
    expect(typeof boundedPooled.endTermPreserved).toBe("boolean");
    expectOriginalTermsIntact(boundedPooled.tokens);
  });

  test("tight maxTokens budget on padded query reports truncation and keeps padding signal", () => {
    const pooled = poolBoundedQueryTokens(PADDED_QUERY, { maxTokens: 2 });

    expectPooledSchema(pooled);
    expect(pooled.maxTokens).toBe(2);
    expect(pooled.tokens.length).toBeLessThanOrEqual(2);
    expect(pooled.truncatedCount).toBeGreaterThan(0);
    expect(pooled.paddingArtifactDetected).toBe(true);
    expect(pooled.stratification.repetitionRatio).toBeGreaterThanOrEqual(0.35);
    expect(typeof pooled.endTermPreserved).toBe("boolean");
  });
});
