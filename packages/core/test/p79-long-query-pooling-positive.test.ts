/**
 * Wave 79 — long-query token pooling independent positive control.
 *
 * Frozen-contract assertions:
 *  - a 60-token query stratifies as a long query;
 *  - pooling it to maxTokens 20 keeps the decisive rare term at the very end
 *    of the query (endTermPreserved === true, token present, length <= 20);
 *  - pooling is deterministic for identical inputs.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_LONG_QUERY_POOLING_SCHEMA,
  poolBoundedQueryTokens,
  stratifyQueryProfile,
  type PooledQueryTokens,
  type QueryStratification,
} from "../src/p79-long-query-pooling.ts";

// 59 distinct non-stopword filler tokens followed by one rare end term.
const FILLER_TOKENS: readonly string[] = [
  "orchard",
  "meadow",
  "lantern",
  "harbor",
  "compass",
  "granite",
  "willow",
  "canyon",
  "beacon",
  "timber",
  "copper",
  "silver",
  "marble",
  "pebble",
  "stream",
  "glacier",
  "prairie",
  "tundra",
  "cinder",
  "ember",
  "canopy",
  "thicket",
  "bramble",
  "lichen",
  "moss",
  "fern",
  "cedar",
  "birch",
  "aspen",
  "spruce",
  "falcon",
  "osprey",
  "heron",
  "sparrow",
  "finch",
  "warbler",
  "salmon",
  "otter",
  "badger",
  "marten",
  "vessel",
  "anchor",
  "rudder",
  "sailcloth",
  "buoy",
  "wharf",
  "jetty",
  "quarry",
  "foundry",
  "kiln",
  "loom",
  "spindle",
  "anvil",
  "trowel",
  "mallet",
  "chisel",
  "plow",
  "sickle",
  "harvest",
];

const END_TERM = "cryofibrinogen";
const LONG_QUERY = [...FILLER_TOKENS, END_TERM].join(" ");
const MAX_TOKENS = 20;

// The rare end term is far more informative than any filler token.
const RARE_END_IDF_MAP: Readonly<Record<string, number>> = Object.fromEntries([
  ...FILLER_TOKENS.map((token): [string, number] => [token, 0.8]),
  [END_TERM, 25] as [string, number],
]);

describe("p79-long-query-pooling positive control", () => {
  test("schema constant identifies the long-query pooling contract", () => {
    expect(P79_LONG_QUERY_POOLING_SCHEMA).toBe(
      "cortex/p79-long-query-pooling@1",
    );
  });

  test("stratifies the 60-token query as a long unique query", () => {
    expect(LONG_QUERY.split(/\s+/)).toHaveLength(60);
    expect(FILLER_TOKENS).toHaveLength(59);
    expect(new Set([...FILLER_TOKENS, END_TERM]).size).toBe(60);

    const stratification: QueryStratification =
      stratifyQueryProfile(LONG_QUERY);

    expect(stratification.schema).toBe(P79_LONG_QUERY_POOLING_SCHEMA);
    expect(stratification.lengthBucket).toBe("long");
    expect(stratification.tokenCount).toBe(60);
    expect(stratification.uniqueTokenCount).toBe(60);
    expect(stratification.repetitionRatio).toBeGreaterThanOrEqual(0);
    expect(stratification.repetitionRatio).toBeLessThanOrEqual(1);
    expect(Number.isFinite(stratification.informationDensity)).toBe(true);
    expect(stratification.informationDensity).toBeGreaterThanOrEqual(0);
    expect(stratification.informationDensity).toBeLessThanOrEqual(
      stratification.uniqueTokenCount,
    );
  });

  test("pools a 60-token query to maxTokens 20 while preserving the rare end term", () => {
    const pooled: PooledQueryTokens = poolBoundedQueryTokens(LONG_QUERY, {
      maxTokens: MAX_TOKENS,
      idfMap: RARE_END_IDF_MAP,
    });

    expect(pooled.schema).toBe(P79_LONG_QUERY_POOLING_SCHEMA);
    expect(pooled.maxTokens).toBe(MAX_TOKENS);
    expect(pooled.tokens.length).toBeGreaterThan(0);
    expect(pooled.tokens.length).toBeLessThanOrEqual(MAX_TOKENS);
    expect(pooled.endTermPreserved).toBe(true);
    expect(pooled.tokens).toContain(END_TERM);
    expect(pooled.paddingArtifactDetected).toBe(false);
    expect(pooled.truncatedCount).toBeGreaterThanOrEqual(40);
    expect(pooled.truncatedCount).toBeLessThanOrEqual(60);
    expect(pooled.stratification.schema).toBe(P79_LONG_QUERY_POOLING_SCHEMA);
    expect(pooled.stratification.lengthBucket).toBe("long");
    expect(pooled.stratification.tokenCount).toBe(60);
  });

  test("pooling is deterministic for identical inputs", () => {
    const options = { maxTokens: MAX_TOKENS, idfMap: RARE_END_IDF_MAP };
    const first = poolBoundedQueryTokens(LONG_QUERY, options);
    const second = poolBoundedQueryTokens(LONG_QUERY, options);

    expect(second.maxTokens).toBe(first.maxTokens);
    expect(second.tokens).toEqual(first.tokens);
    expect(second.truncatedCount).toBe(first.truncatedCount);
    expect(second.endTermPreserved).toBe(first.endTermPreserved);
    expect(second.paddingArtifactDetected).toBe(first.paddingArtifactDetected);
    expect(second.stratification).toEqual(first.stratification);
  });
});
