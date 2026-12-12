/**
 * SDK typing parity for delta-enrichment progress counters.
 *
 * The remote API may report how many community summaries were reused from the
 * previous run and how many were generated again. Both counters are optional:
 * older servers (and whole-scope runs) omit them, so every existing
 * `EnrichProgress` consumer must keep compiling unchanged.
 */

import { describe, expect, test } from "bun:test";

import type { EnrichProgress } from "../src/index.ts";

function baseProgress(): EnrichProgress {
  return {
    phase: "summarize",
    concurrency: 4,
    totalChunks: 12,
    processedChunks: 12,
    skippedChunks: 10,
    failedChunks: 0,
    entitiesUpserted: 3,
    relationsUpserted: 2,
    beliefsAsserted: 0,
    aliasesMerged: 0,
    communitiesSummarized: 4,
    inputTokens: 1_200,
    outputTokens: 300,
    elapsedMs: 900,
  };
}

describe("EnrichProgress — delta community summary counters", () => {
  test("still accepts progress without the optional counters", () => {
    const progress = baseProgress();
    expect(progress.communitySummariesReused).toBeUndefined();
    expect(progress.communitySummariesGenerated).toBeUndefined();
  });

  test("accepts the reused/generated split reported by delta enrichment", () => {
    const progress: EnrichProgress = {
      ...baseProgress(),
      communitySummariesReused: 3,
      communitySummariesGenerated: 1,
    };
    expect(progress.communitySummariesReused).toBe(3);
    expect(progress.communitySummariesGenerated).toBe(1);
    expect(progress.communitiesSummarized).toBe(4);
  });
});
